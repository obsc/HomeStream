@echo off
cd /d "%~dp0"
tasklist /FI "IMAGENAME eq HomeStreamTray.exe" 2>nul | find /I "HomeStreamTray.exe" >nul && (
  start "" "%LOCALAPPDATA%\HomeStream\HomeStreamTray.exe" --quit
  echo Home Stream stopped. Start it again from the Start menu ^(Home Stream^) or with Install-HomeStream.cmd.
  timeout /t 5 >nul
  exit /b 0
)
if not exist data\server.pid (echo Home Stream does not seem to be running. & timeout /t 3 >nul & exit /b 0)
for /f %%p in (data\server.pid) do (
  tasklist /FI "PID eq %%p" /FI "IMAGENAME eq node.exe" | find "node.exe" >nul && taskkill /PID %%p /T /F
)
del data\server.pid >nul 2>nul
echo Home Stream stopped.
timeout /t 3 >nul
