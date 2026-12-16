@echo off
setlocal
chcp 65001 >nul

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0restore-codex-memorycore.ps1" %*
set "RESTORE_EXIT=%ERRORLEVEL%"

echo.
if "%RESTORE_EXIT%"=="0" (
  echo One-click rollback finished.
) else (
  echo Rollback failed. Read the error above.
)
echo.
echo After rollback, fully exit Codex from the tray and reopen it.
pause
exit /b %RESTORE_EXIT%
