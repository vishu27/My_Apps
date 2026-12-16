@echo off
REM Double-click to start the PR Summary & Release Notes Generator on http://localhost:8790
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install --no-fund --no-audit || exit /b 1
)
start "" http://localhost:8790
node server.js
