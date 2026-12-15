@echo off
REM Double-click to start the Meeting Notes Extractor on http://localhost:8787
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install --no-fund --no-audit || exit /b 1
)
start "" http://localhost:8787
node server.js
