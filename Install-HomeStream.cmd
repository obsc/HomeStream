@echo off
rem Home Stream: runs it in the background with an icon by the clock, and starts it when you sign in to Windows.
rem Double-click it again any time to restart Home Stream, for example after an update.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\tray\install.ps1"
if errorlevel 1 (
  echo.
  echo Something went wrong: see the message above.
  pause
)
