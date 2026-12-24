param(
  [ValidateSet('x64','arm64')][string]$Arch = 'x64',
  [string]$CacheDir = (Join-Path $env:TEMP 'maestro-desktop-build'),
  [string]$OutDir = (Join-Path $PSScriptRoot '..\release'),
  [switch]$Smoke
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Get-MaestroRuntime([string]$Name, [string]$Url, [string]$Sha) {
  $file = Join-Path $CacheDir $Name
  if (!(Test-Path -LiteralPath $file)) {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $file
  }
  if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $Sha) {
    throw "Checksum mismatch: $Name"
  }
  return [IO.Compression.ZipFile]::OpenRead($file)
}
function Copy-MaestroEntry($Zip, [string]$Entry, [string]$Destination) {
  [IO.Compression.ZipFileExtensions]::ExtractToFile($Zip.GetEntry($Entry), (Join-Path $app $Destination))
}

# TEMP can be a Windows 8.3 path while Get-ChildItem returns the long form.
# Build entry names from each path component, independent of the parent path.
function Add-MaestroEntries($Zip, [string]$Folder, [string]$Prefix) {
  foreach ($item in (Get-ChildItem -LiteralPath $Folder)) {
    $entry = $Prefix + $item.Name
    if ($item.PSIsContainer) {
      Add-MaestroEntries $Zip $item.FullName ($entry + '/')
    } else {
      $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($Zip, $item.FullName, $entry)
    }
  }
}

$stage = Join-Path $CacheDir ([guid]::NewGuid().ToString('N'))
$app = Join-Path $stage 'app'
$null = [IO.Directory]::CreateDirectory($app)
$null = [IO.Directory]::CreateDirectory($OutDir)
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
Write-Host "Staging $stage"
node desktop/bundle.mjs $app
if ($LASTEXITCODE) { throw 'Application build failed' }
Copy-Item -LiteralPath LICENSE -Destination $stage

$nodeVersion = '24.24.0'
$node = "node-v$nodeVersion-win-$Arch"
$hashes = @{
  x64   = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
  arm64 = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f'
}
$runtime = Get-MaestroRuntime "$node.zip" "https://nodejs.org/dist/v$nodeVersion/$node.zip" $hashes[$Arch]
try {
  Copy-MaestroEntry $runtime "$node/node.exe" 'node.exe'
  Copy-MaestroEntry $runtime "$node/LICENSE" 'licenses/node.txt'
} finally { $runtime.Dispose() }

$sdk = '1.0.3537.50'
$web = Get-MaestroRuntime 'webview2.nupkg' "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$sdk/microsoft.web.webview2.$sdk.nupkg" '5ea526bbd728adda0da4d31219267e96460494a427e4894c4e09d9f320f4b9aa'
try {
  foreach ($name in 'Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll') {
    Copy-MaestroEntry $web "lib/net462/$name" $name
  }
  Copy-MaestroEntry $web "runtimes/win-$Arch/native/WebView2Loader.dll" 'WebView2Loader.dll'
  Copy-MaestroEntry $web 'LICENSE.txt' 'licenses/WebView2.txt'
  Copy-MaestroEntry $web 'NOTICE.txt' 'licenses/WebView2-NOTICE.txt'
} finally { $web.Dispose() }

$platform = if ($Arch -eq 'arm64') { 'anycpu' } else { 'x64' }
$csc = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$flags = @('/nologo','/target:winexe','/optimize+','/codepage:65001',"/platform:$platform",
  '/win32icon:desktop\maestro.ico','/win32manifest:desktop\app.manifest',
  '/reference:System.dll','/reference:System.Core.dll','/reference:System.Windows.Forms.dll',
  '/reference:System.Drawing.dll',"/reference:$app\Microsoft.Web.WebView2.Core.dll",
  "/reference:$app\Microsoft.Web.WebView2.WinForms.dll")
$diagnostic = & $csc @flags "/out:$stage\Maestro.exe" desktop\Maestro.cs
if ($LASTEXITCODE) { throw "Windows launcher build failed: $diagnostic" }

$archive = "Maestro-Windows-$Arch.zip"
$artifact = Join-Path $OutDir $archive
$zip = [IO.Compression.ZipFile]::Open("$stage.zip", [IO.Compression.ZipArchiveMode]::Create)
try {
  Add-MaestroEntries $zip $stage ''
} finally { $zip.Dispose() }
Copy-Item -LiteralPath "$stage.zip" -Destination $artifact -Force
$checksum = (Get-FileHash -LiteralPath $artifact -Algorithm SHA256).Hash.ToLowerInvariant()
"$checksum  $archive" | Set-Content -LiteralPath "$artifact.sha256" -Encoding Ascii
Write-Host "Packaged $artifact"

if ($Smoke) {
  $qa = Join-Path $CacheDir ("qa-" + [guid]::NewGuid().ToString('N'))
  [IO.Compression.ZipFile]::ExtractToDirectory($artifact, $qa)
  Write-Host "Testing extracted archive in $qa"
  & $csc @flags /define:SMOKE "/out:$qa\Maestro.Test.exe" desktop\Maestro.cs desktop\Smoke.cs
  if ($LASTEXITCODE) { throw 'Smoke test build failed' }
  $previous = $env:MAESTRO_SMOKE_DIR
  try {
    $env:MAESTRO_SMOKE_DIR = $qa
    $test = Start-Process -FilePath "$qa\Maestro.Test.exe" -WindowStyle Hidden -WorkingDirectory $qa -PassThru
  } finally { $env:MAESTRO_SMOKE_DIR = $previous }
  if (!$test.WaitForExit(60000)) { throw 'Desktop smoke test timed out' }
  Get-Content -LiteralPath "$qa\result.txt" -Encoding UTF8
  if ($test.ExitCode -ne 0) { throw 'Desktop smoke test failed' }
}
