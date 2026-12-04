@echo off
chcp 65001 >nul
setlocal
set "SYS=%SystemRoot%\System32"
title X Reply Panel
cd /d "%~dp0"

echo(
echo   ==========================================
echo     X Reply Panel
echo   ==========================================
echo(

set "NODE="
where node >nul 2>nul
if not errorlevel 1 set "NODE=node"
if defined NODE goto :nodeReady
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*" "%LOCALAPPDATA%\.workbuddy\binaries\node\versions\*") do (
  if exist "%%~fD\node.exe" set "NODE=%%~fD\node.exe"
)
:nodeReady
if not defined NODE (
  echo   ERROR: Node.js not found
  echo       Install Node 22+ from https://nodejs.org
  pause
  exit /b 1
)
echo         node: %NODE%
if not exist "scripts\server.mjs" (
  echo   ERROR: scripts server.mjs missing
  pause
  exit /b 1
)

echo   Step 1 of 3 - port check
"%NODE%" scripts/check-port.mjs 7788
if not errorlevel 1 (
  echo         Panel is already running.
  echo         Opening http://127.0.0.1:7788 in your browser...
  start "" "http://127.0.0.1:7788"
  echo(
  echo   ----------------------------------------------
  echo    Panel was already running, so this window has
  echo    nothing left to do. If no browser tab appeared,
  echo    open this address manually:
  echo(
  echo        http://127.0.0.1:7788
  echo(
  echo    To stop the panel, close the OTHER window that
  echo    is running it, the one titled X Reply Panel.
  echo   ----------------------------------------------
  echo(
  pause
  exit /b 0
)

echo   Step 2 of 3 - browser check
"%NODE%" scripts/browser-launch.mjs --status >nul 2>nul
if errorlevel 1 (
  echo         launching isolated Edge - your daily browser stays untouched
  start "X-ops browser" /min "%NODE%" scripts/browser-launch.mjs --visible
  "%SYS%\ping.exe" -n 10 127.0.0.1 >nul
) else (
  echo         already running
)

echo   Step 3 of 3 - proxy check, then start panel
"%NODE%" scripts/netcheck.mjs
echo(
start "" "http://127.0.0.1:7788"
"%NODE%" scripts/server.mjs

echo(
echo   Panel stopped.
pause