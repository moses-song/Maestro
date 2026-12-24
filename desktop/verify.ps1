param([Parameter(Mandatory=$true)][string]$Zip)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$destination = Join-Path $env:TEMP ("maestro-verify-" + [guid]::NewGuid().ToString('N'))
$zipPath = (Resolve-Path -LiteralPath $Zip).Path
$expected = ((Get-Content -LiteralPath "$zipPath.sha256" -Raw).Trim() -split ' ')[0]
if ((Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash -ne $expected) { throw 'Checksum mismatch' }
$archive = [IO.Compression.ZipFile]::OpenRead($zipPath)
try {
  $files = $archive.Entries.FullName
  foreach ($file in 'Maestro.exe','LICENSE','app/node.exe','app/WebView2Loader.dll','app/welcome.html',
    'app/Microsoft.Web.WebView2.WinForms.dll','app/Microsoft.Web.WebView2.Core.dll','app/dist/index.html',
    'app/server/windows-shell.ps1','app/server/preview.mjs','app/server/index.mjs','app/licenses/node.txt',
    'app/licenses/WebView2.txt','app/licenses/dependencies.txt','app/skills/maestro-orchestrator/SKILL.md') {
    if ($files -cnotcontains $file) { throw "Missing $file" }
  }
  if ($files -match '(^|/)(\.\.?|node_modules|npm|\.local|\.git|\.env)(/|$)|\.cmd$|\.log$|Maestro.Test.exe') {
    throw 'Unexpected files in archive'
  }
  $arm = $zipPath -match 'arm64\.zip$'
  foreach ($file in 'app/node.exe','app/WebView2Loader.dll') {
    $memory = [IO.MemoryStream]::new()
    $stream = $archive.GetEntry($file).Open()
    try {
      $stream.CopyTo($memory)
      $bin = $memory.GetBuffer()
      $machine = [BitConverter]::ToUInt16($bin, [BitConverter]::ToInt32($bin,60)+4)
      $expectedMachine = if ($arm) { 0xaa64 } else { 0x8664 }
      if ($machine -ne $expectedMachine) { throw "Wrong architecture: $file" }
    } finally { $stream.Dispose(); $memory.Dispose() }
  }
} finally { $archive.Dispose() }
Write-Host "Verified $zipPath"
if (!$arm -and $env:PROCESSOR_ARCHITECTURE -eq 'AMD64') {
  [IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $destination)
  $env:MAESTRO_PACKAGE_TEST = $destination
  try {
    $report = node --test test/desktop.test.ts
    if ($LASTEXITCODE) { throw "Packaged preview test failed: $report" }
    $report | Write-Output
  } finally { Remove-Item Env:MAESTRO_PACKAGE_TEST }
}
