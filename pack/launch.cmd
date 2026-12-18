@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Council Room
set "NODE_OPTIONS="
set "NODE_PATH="
set "NODE_COMPILE_CACHE="
pushd "%~dp0app" || goto :unpacked
if not exist "..\runtime\node.exe" goto :missing
if not exist "server.mjs" goto :missing
if "%~1"=="--no-open" goto :headless
echo Starting Council Room. Keep this window open while using the app.
echo Stop the service inside the app or press Ctrl+C.
"..\runtime\node.exe" "server.mjs"
if errorlevel 1 goto :failed
popd
exit /b 0
:headless
"..\runtime\node.exe" "server.mjs" --no-open
set "RESULT=%ERRORLEVEL%"
popd
exit /b %RESULT%
:failed
popd
goto :help
:missing
popd
:unpacked
echo Please extract the entire ZIP file before opening Council Room.
:help
echo See START.html for help.
if not "%~1"=="--no-open" pause
exit /b 1
