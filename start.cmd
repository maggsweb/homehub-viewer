@echo off
title Router dashboard
cd /d "%~dp0"
for /f %%p in ('node -p "require('./config.json').port"') do set PORT=%%p
if /i not "%~1"=="quiet" start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:%PORT%/"
node server.js
pause
