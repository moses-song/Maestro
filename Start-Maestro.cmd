@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
call scripts\windows.cmd start
if errorlevel 1 (
  echo Maestro could not complete this action. See README.md for troubleshooting.
  if not defined MAESTRO_NO_PAUSE pause
  exit /b 1
)
exit /b 0
