@echo off
title Home Stream
cd /d "%~dp0"
tasklist /FI "IMAGENAME eq HomeStreamTray.exe" 2>nul | find /I "HomeStreamTray.exe" >nul && (
  echo Home Stream already runs in the background: right-click its icon by the clock.
  timeout /t 6 >nul
  exit /b 0
)
node server.js
echo.
echo Home Stream stopped.
pause
