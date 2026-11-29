@echo off
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-console.ps1" -Desktop antigravity
set "console_exit=%errorlevel%"
if not "%console_exit%"=="0" pause
exit /b %console_exit%
