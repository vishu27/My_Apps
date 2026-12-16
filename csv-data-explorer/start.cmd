@echo off
REM Double-click to start the CSV Data Explorer on http://localhost:8788
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install --no-fund --no-audit || exit /b 1
)
start "" http://localhost:8788
node server.js
