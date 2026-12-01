@echo off
setlocal
title Unity2ThreeJS

rem ---- run from this script's folder ----
cd /d "%~dp0"

rem ---- check Node ----
where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js not found. Please install Node.js ^>=18  https://nodejs.org
    pause
    exit /b 1
)

rem ---- first run: install dependencies ----
if not exist "node_modules" (
    echo [INIT] First run - installing dependencies...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed. Check your network and retry.
        pause
        exit /b 1
    )
)

echo.
echo ============================================
echo   Unity2ThreeJS  ^>  http://127.0.0.1:8765
echo   After converting, refresh 3D-Layout to load the scene
echo   Press Ctrl+C to stop the server
echo ============================================
echo.

rem ---- open browser after 2s (server runs in this window) ----
start "" /min cmd /c "timeout /t 2 /nobreak >nul & start "" http://127.0.0.1:8765"

node src\server.js

echo.
echo [server stopped]
pause
