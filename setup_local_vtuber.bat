@echo off
setlocal
cd /d "%~dp0"

set "NYRA_DATA_ROOT=%~dp0.runtime"
set "NYRA_VENV=%NYRA_DATA_ROOT%\\venv"
set "PIP_CACHE_DIR=%NYRA_DATA_ROOT%\\pip-cache"
set "HF_HOME=%NYRA_DATA_ROOT%\\hf"
set "XDG_CACHE_HOME=%NYRA_DATA_ROOT%\\xdg-cache"
set "TMP=%NYRA_DATA_ROOT%\\tmp"
set "TEMP=%NYRA_DATA_ROOT%\\tmp"

if not exist "%NYRA_DATA_ROOT%" mkdir "%NYRA_DATA_ROOT%"
if not exist "%PIP_CACHE_DIR%" mkdir "%PIP_CACHE_DIR%"
if not exist "%HF_HOME%" mkdir "%HF_HOME%"
if not exist "%XDG_CACHE_HOME%" mkdir "%XDG_CACHE_HOME%"
if not exist "%TMP%" mkdir "%TMP%"

if not exist "%NYRA_VENV%\Scripts\python.exe" (
  echo Creating local virtual environment in %NYRA_VENV% ...
  python -m venv "%NYRA_VENV%"
)

call "%NYRA_VENV%\Scripts\activate.bat"
python -m pip install --upgrade pip
pip install -r requirements.txt
python bootstrap_models.py
if errorlevel 1 exit /b 1

echo.
echo Setup complete.
echo Run launch_local_vtuber.bat to start the app.


