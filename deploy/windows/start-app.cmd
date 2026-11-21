@echo off
rem Guoway customer-service app launcher (Windows).
rem Auto-start and crash restart are handled by Task Scheduler; see setup-task.ps1.
rem Override NODE_EXE if node.exe is not on PATH for scheduled tasks.
setlocal
if not defined NODE_EXE set "NODE_EXE=node"

set "APP_DIR=%~dp0..\.."
cd /d "%APP_DIR%" || exit /b 1
if not exist "logs" mkdir "logs"
"%NODE_EXE%" server.mjs >> "logs\app.log" 2>&1
