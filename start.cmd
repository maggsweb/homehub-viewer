@echo off
title Router dashboard
cd /d "%~dp0"
if /i not "%~1"=="quiet" start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:4180/"
node server.js
pause
