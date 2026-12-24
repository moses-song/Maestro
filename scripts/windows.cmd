@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0.." || exit /b 1
if /i "%~1"=="stop" goto findnode
if /i "%~1"=="start" goto findnode
if /i "%~1"=="demo" goto findnode
if /i "%~1"=="setup" goto findnode
exit /b 1

:findnode
where.exe node.exe >nul 2>nul || goto portable
where.exe npm.cmd >nul 2>nul || goto portable
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>nul
if not errorlevel 1 goto ready

:portable
set "MAESTRO_ARCH=%PROCESSOR_ARCHITECTURE%"
if defined PROCESSOR_ARCHITEW6432 set "MAESTRO_ARCH=%PROCESSOR_ARCHITEW6432%"
if /i "%MAESTRO_ARCH%"=="AMD64" goto x64
if /i "%MAESTRO_ARCH%"=="ARM64" goto arm64
echo This PC needs a supported 64-bit Node.js installation.
exit /b 1

:x64
set "MAESTRO_NODE=node-v24.24.0-win-x64"
set "MAESTRO_SHA256=97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc"
goto runtime

:arm64
set "MAESTRO_NODE=node-v24.24.0-win-arm64"
set "MAESTRO_SHA256=e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f"

:runtime
set "NODE_DIR=%CD%\.local\runtime\%MAESTRO_NODE%"
if exist "%NODE_DIR%\node.exe" if exist "%NODE_DIR%\npm.cmd" goto localnode
if /i "%~1"=="stop" exit /b 1
echo Downloading portable Node.js 24 from nodejs.org for Maestro only...
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';" ^
  "$dir=[IO.Directory]::CreateDirectory((Join-Path (Get-Location) '.local\runtime')).FullName;" ^
  "$name=$env:MAESTRO_NODE; $stage=Join-Path $dir ([guid]::NewGuid().ToString('N'));" ^
  "$null=[IO.Directory]::CreateDirectory($stage); $zip=Join-Path $stage 'node.zip';" ^
  "try { [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;" ^
  "Invoke-WebRequest -UseBasicParsing -Uri ('https://nodejs.org/dist/v24.24.0/'+$name+'.zip') -OutFile $zip;" ^
  "$stream=[IO.File]::OpenRead($zip); $sha=[Security.Cryptography.SHA256]::Create();" ^
  "try { $hash=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','') } finally { $stream.Dispose(); $sha.Dispose() };" ^
  "if ($hash -ne $env:MAESTRO_SHA256) { throw 'Node.js checksum mismatch' };" ^
  "$tar=Join-Path $env:SystemRoot 'System32\tar.exe'; if (Test-Path -LiteralPath $tar) {" ^
  "& $tar -xf $zip -C $stage; if ($LASTEXITCODE) { throw 'Cannot extract Node.js' }" ^
  "} else { Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($zip,$stage) };" ^
  "[IO.Directory]::Move((Join-Path $stage $name),(Join-Path $dir $name))" ^
  "} finally { if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip }; if (!(Get-ChildItem -LiteralPath $stage -Force)) { [IO.Directory]::Delete($stage) } }"
if errorlevel 1 (
  echo Could not prepare Node.js. Install Node.js 24 or later from https://nodejs.org/en/download
  exit /b 1
)
:localnode
set "PATH=%NODE_DIR%;%PATH%"

:ready
if not defined MAESTRO_PORT set "MAESTRO_PORT=4317"
if /i "%~1"=="stop" goto stop
call npm.cmd run setup
if errorlevel 1 exit /b 1
if /i "%~1"=="setup" exit /b 0
if /i "%~1"=="demo" goto demo
node.exe scripts\service.ts start
if errorlevel 1 exit /b 1
if not defined MAESTRO_NO_BROWSER start "" "http://127.0.0.1:%MAESTRO_PORT%/"
exit /b 0

:stop
node.exe scripts\service.ts stop
exit /b %errorlevel%

:demo
if not defined MAESTRO_NO_BROWSER set "MAESTRO_DEMO_BROWSER=1"
node.exe test\preview.ts
exit /b %errorlevel%
