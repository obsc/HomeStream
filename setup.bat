@echo off
setlocal EnableExtensions
title Home Stream setup
cd /d "%~dp0"
echo.
echo  ===== Home Stream setup =====
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo Installing Node.js LTS ...
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  set "PATH=%PATH%;%ProgramFiles%\nodejs"
)
where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo Installing FFmpeg ...
  winget install -e --id Gyan.FFmpeg --accept-source-agreements --accept-package-agreements
  set "PATH=%PATH%;%LOCALAPPDATA%\Microsoft\WinGet\Links"
)
where node >nul 2>nul || (echo. & echo Node.js is still missing. Install it from https://nodejs.org and run setup.bat again. & pause & exit /b 1)
where ffmpeg >nul 2>nul || (echo. & echo FFmpeg was installed, but this window can't see it yet. Close this window and run setup.bat again. & pause & exit /b 1)
if not exist config.json copy /y config.example.json config.json >nul

echo.
set "MEDIA="
set /p "MEDIA=Media folder to watch [%~dp0Media]: "
if not defined MEDIA set "MEDIA=%~dp0Media"
echo.
echo For posters and descriptions, get a free key at https://www.themoviedb.org/settings/api
set "TMDB="
set /p "TMDB=Paste your TMDB API key (or press Enter to skip): "
powershell -NoProfile -ExecutionPolicy Bypass -Command "$c = Get-Content -Raw 'config.json' | ConvertFrom-Json; $c.mediaDirs = @($env:MEDIA); if ($env:TMDB) { $c.tmdbApiKey = $env:TMDB.Trim() }; [IO.File]::WriteAllText((Resolve-Path 'config.json').Path, ($c | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding $false))"

echo.
echo Allowing Home Stream through Windows Firewall. Click Yes if Windows asks.
powershell -NoProfile -Command "Start-Process powershell -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile -Command Remove-NetFirewallRule -DisplayName HomeStream -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName HomeStream -Direction Inbound -Protocol TCP -LocalPort 8420 -Action Allow -Profile Private'"
powershell -NoProfile -Command "if ((Get-NetConnectionProfile).NetworkCategory -contains 'Public') { Write-Host ''; Write-Host 'NOTE: Windows treats your network as Public, so your iPhone may not be able to reach this PC.' -ForegroundColor Yellow; Write-Host 'Fix: Settings > Network & internet > your Wi-Fi or Ethernet > Network profile type > Private.' -ForegroundColor Yellow }"

echo.

echo.
echo Setup done. Starting Home Stream in the background ...
call "%~dp0Install-HomeStream.cmd"
