@echo off
rem Asks for administrator rights, which the print service demo needs.
powershell -NoProfile -Command "Start-Process -FilePath '%~dp0zerowait.exe' -ArgumentList '--demo' -Verb RunAs"
