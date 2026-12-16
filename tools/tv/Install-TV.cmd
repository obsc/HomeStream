@echo off
rem Builds, signs and installs the Home Stream app on the Samsung TV (see install-tv.ps1 for what it does).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-tv.ps1" %*
pause
