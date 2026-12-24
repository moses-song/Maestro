$ErrorActionPreference = 'Stop'
# This program is fixed. Neither filenames nor verbs are interpolated into PowerShell source.
$target = $env:MAESTRO_FILE_TARGET
$action = $env:MAESTRO_FILE_ACTION
if (![Environment]::UserInteractive -or !$target) { throw 'NO_DESKTOP' }
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class MaestroShell {
    [DllImport("shell32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int SHParseDisplayName(string name, IntPtr context, out IntPtr pidl, uint flags, IntPtr attributes);
    [DllImport("shell32.dll", ExactSpelling=true)]
    static extern int SHOpenFolderAndSelectItems(IntPtr item, uint count, IntPtr children, uint flags);
    [DllImport("shell32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern IntPtr ShellExecuteW(IntPtr owner,string verb,string file,string args,string cwd,int show);
    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
    struct OpenAs { public string file; public string fileClass; public uint flags; }
    [DllImport("shell32.dll",ExactSpelling=true)]
    static extern int SHOpenWithDialog(IntPtr owner, ref OpenAs info);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr processId);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint first, uint second, bool attach);

    public static bool InFront(IntPtr window) {
        return window != IntPtr.Zero && GetForegroundWindow() == window &&
               IsWindowVisible(window) && !IsIconic(window);
    }
    static bool WaitForActivation(IntPtr window) {
        for (int i = 0; i < 8; i++) {
            if (InFront(window)) return true;
            System.Threading.Thread.Sleep(25);
        }
        return InFront(window);
    }
    public static bool Activate(IntPtr window) {
        if (InFront(window)) return true;
        IntPtr previous = GetForegroundWindow();
        SetForegroundWindow(window);
        if (WaitForActivation(window)) return true;

        // A background server's request can flash the taskbar instead of activating Explorer.
        // Retry once, only if the user has not switched to another window in the meantime.
        if (GetForegroundWindow() != previous) return InFront(window);
        uint current = GetCurrentThreadId();
        uint foreground = previous == IntPtr.Zero ? 0 : GetWindowThreadProcessId(previous, IntPtr.Zero);
        bool joined = foreground != 0 && foreground != current && AttachThreadInput(current, foreground, true);
        try {
            if (GetForegroundWindow() == previous) {
                BringWindowToTop(window);
                SetForegroundWindow(window);
                // Let the target thread finish the activation before detaching.
                WaitForActivation(window);
            }
        } finally {
            if (joined) AttachThreadInput(current, foreground, false);
        }
        return WaitForActivation(window);
    }
    public static void Select(string target) {
        IntPtr item;
        Marshal.ThrowExceptionForHR(SHParseDisplayName(target,IntPtr.Zero,out item,0,IntPtr.Zero));
        try {
            // With cidl=0 the absolute item identifies the file to select in its parent.
            Marshal.ThrowExceptionForHR(SHOpenFolderAndSelectItems(item,0,IntPtr.Zero,0));
        } finally { Marshal.FreeCoTaskMem(item); }
    }
    public static int Choose(string path) {
        var info = new OpenAs { file=path, flags=4 }; // OAIF_EXEC, no association registration
        return SHOpenWithDialog(IntPtr.Zero, ref info);
    }
    public static void Open(string target) {
        long code = ShellExecuteW(IntPtr.Zero,"open",target,null,null,1).ToInt64();
        if (code <= 32) throw new Exception("OPEN_ERROR_"+code);
    }
}
"@
if ($action -eq 'choose') {
    $result = [MaestroShell]::Choose($target)
    if ($result -eq -2147023673) { Write-Output 'cancelled'; exit 0 }
    if ($result -ne 0) { throw 'CHOOSER_FAILED' }
    Write-Output 'chosen'
    exit 0
}
if ($action -eq 'open') {
    [MaestroShell]::Open($target)
    Write-Output 'opened'
    exit 0
}
if ($action -eq 'text') {
    $editor = Join-Path ([Environment]::SystemDirectory) 'notepad.exe'
    $start = [Diagnostics.ProcessStartInfo]::new($editor, ('"' + $target + '"'))
    $start.UseShellExecute = $false
    $editorProcess = [Diagnostics.Process]::Start($start)
    if (!$editorProcess) { throw 'EDITOR_FAILED' }
    $editorProcess.Dispose()
    Write-Output 'opened'
    exit 0
}
if ($action -ne 'reveal') { throw 'INVALID_ACTION' }
$directory = [IO.Directory]::Exists($target)
$folder = if ($directory) { $target } else { [IO.Path]::GetDirectoryName($target) }
$shellApp = New-Object -ComObject Shell.Application
function Get-MaestroFolderViews {
    foreach ($view in $shellApp.Windows()) {
        try {
            if ($view.Document.Folder.Self.Path.TrimEnd('\') -eq $folder.TrimEnd('\')) {
                [PSCustomObject]@{ View = $view; Handle = [IntPtr]([long]$view.HWND) }
            }
        } catch { continue }
    }
}
function Test-MaestroSelection($view) {
    if ($directory) { return $true }
    $selection = $view.Document.SelectedItems()
    return $selection.Count -eq 1 -and $selection.Item(0).Path -eq $target
}

# If the folder is already open, give the shell time to create a new window or reuse one.
$existing = @(Get-MaestroFolderViews | ForEach-Object { $_.Handle })
if ($directory) { [MaestroShell]::Open($folder) } else { [MaestroShell]::Select($target) }
$timer = [Diagnostics.Stopwatch]::StartNew()
$retried = $false
while ($timer.ElapsedMilliseconds -lt 8500) {
    $views = @(Get-MaestroFolderViews)
    $newViews = @($views | Where-Object { $existing -notcontains $_.Handle })
    if ($newViews.Count) { $views = $newViews }
    elseif ($timer.ElapsedMilliseconds -lt 400) { $views = @() }
    foreach ($entry in $views) {
        $view = $entry.View
        $handle = $entry.Handle
        try {
            if (![MaestroShell]::IsWindowVisible($handle)) {
                [void][MaestroShell]::ShowWindowAsync($handle,5)
                continue
            }
            if ([MaestroShell]::IsIconic($handle)) {
                [void][MaestroShell]::ShowWindowAsync($handle,9)
                continue
            }
            if (!(Test-MaestroSelection $view)) {
                if ($timer.ElapsedMilliseconds -gt 600 -and $handle -eq $views[0].Handle) {
                    $file = $view.Document.Folder.ParseName([IO.Path]::GetFileName($target))
                    if ($file) { $view.Document.SelectItem($file,29) }
                }
                continue
            }
        } catch { continue }
        # Never open another copy of a folder just because focus was denied.
        if (![MaestroShell]::Activate($handle)) { throw 'EXPLORER_NOT_CONFIRMED_FOREGROUND' }
        Start-Sleep -Milliseconds 110
        if (![MaestroShell]::InFront($handle)) { throw 'EXPLORER_NOT_CONFIRMED_FOREGROUND' }
        if ($view.Document.Folder.Self.Path.TrimEnd('\') -ne $folder.TrimEnd('\') -or
            !(Test-MaestroSelection $view)) { throw 'EXPLORER_NOT_CONFIRMED' }
        if ($directory) { Write-Output 'folder' } else { Write-Output 'selected' }
        exit 0
    }
    if (!$retried -and !$views.Count -and $timer.ElapsedMilliseconds -gt 2800) {
        $retried = $true
        $shellApp.Explore($folder)
    }
    Start-Sleep -Milliseconds 100
}
throw 'EXPLORER_NOT_CONFIRMED'
