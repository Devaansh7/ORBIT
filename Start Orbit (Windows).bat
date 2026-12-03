@echo off
cd /d "%~dp0"
title Orbit
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Opening nodejs.org - install the LTS version, then double-click this file again.
  start https://nodejs.org
  pause
  exit /b
)
if not exist node_modules (
  echo First time: installing Orbit... (about 30 seconds)
  call npm install --no-fund --no-audit
)
echo.
echo  Orbit is starting. Your browser will open in a few seconds.
echo  Keep this window open while you use Orbit. Close it to stop.
echo.
start "" cmd /c "timeout /t 4 >nul & start http://localhost:3000"
node server.js
pause
