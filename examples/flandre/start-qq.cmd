@echo off
setlocal
cd /d "%~dp0..\.."
if errorlevel 1 (
  echo [ERROR] Cannot change to the repository directory.
  pause
  exit /b 1
)

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js 18 or newer was not found on PATH.
  pause
  exit /b 1
)

node scripts\restart-flandre.mjs --lock examples\flandre\data\.qq-instance.lock --target examples\flandre\qq.js
set "RESTART_EXIT=%errorlevel%"
if not "%RESTART_EXIT%"=="0" (
  echo Failed to restart Flandre QQ. The window will remain open.
  pause
  exit /b %RESTART_EXIT%
)

node examples\flandre\qq.js
set "QQ_EXIT=%errorlevel%"
if not "%QQ_EXIT%"=="0" (
  echo Flandre QQ exited with code %QQ_EXIT%.
  pause
)
exit /b %QQ_EXIT%
