@echo off
setlocal
cd /d "%~dp0"
set PYTHONIOENCODING=utf-8
where python >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Python not found. Install Python 3 first, then run this again.
  echo.
  pause
  exit /b 1
)
python serve.py 8000
pause
