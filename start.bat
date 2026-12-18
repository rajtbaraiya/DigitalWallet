@echo off
REM Double-click to start the Digital Wallet (backend + frontend) and open it in the browser.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Download it from https://nodejs.org ^(version 22.13 or newer^).
  pause
  exit /b 1
)
node start.js %*
pause
