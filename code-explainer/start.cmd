@echo off
REM Double-click to start the Code Explainer on http://localhost:8789
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install --no-fund --no-audit || exit /b 1
)
start "" http://localhost:8789
node server.js
