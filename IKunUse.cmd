@echo off
cd /d "%~dp0"
python -c "from PySide6 import QtWidgets, QtSvg" 2>nul
if errorlevel 1 (
  echo Install Python 3 and run: python -m pip install PySide6
  pause
  exit /b 1
)
start "" pythonw -B "%~dp0plugins\ikunuse\src\desktop.py" %*
