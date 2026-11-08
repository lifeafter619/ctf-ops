@echo off
cd /d %~dp0
echo CTF OPS - zcode 调度台
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-console.ps1"
pause
