@echo off
setlocal
cd /d "%~dp0"

set "NYRA_DATA_ROOT=%~dp0runtime"
set "NYRA_VENV=%NYRA_DATA_ROOT%\\venv"
set "HF_HOME=%NYRA_DATA_ROOT%\\hf"
set "XDG_CACHE_HOME=%NYRA_DATA_ROOT%\\xdg-cache"
set "TMP=%NYRA_DATA_ROOT%\\tmp"
set "TEMP=%NYRA_DATA_ROOT%\\tmp"
set "NYRA_LLM_MODEL=qwen3:1.7b"
set "NYRA_VOICE_LLM_MODEL=qwen3:1.7b"
set "NYRA_FALLBACK_MODEL=qwen3:1.7b"
set "NYRA_ASSISTANT_NAME=Itachi Uchiha"
set "NYRA_VRM_MODEL=avatar_sample_c.vrm"
set "NYRA_LLM_NUM_CTX=384"
set "NYRA_LLM_VOICE_NUM_CTX=320"
set "NYRA_LLM_VOICE_NUM_PREDICT=160"
set "NYRA_LLM_NUM_PREDICT=128"
set "NYRA_LLM_QWEN4B_NUM_PREDICT=220"
set "NYRA_LLM_RETRY_NUM_CTX=256"
set "NYRA_MAX_HISTORY_MESSAGES=4"
set "NYRA_VOICE_MAX_HISTORY_MESSAGES=3"
set "NYRA_LLM_ENABLE_THINKING=0"
set "NYRA_LLM_VOICE_ENABLE_THINKING=0"
set "NYRA_OLLAMA_KEEPALIVE=60m"
set "NYRA_OLLAMA_TIMEOUT_SECONDS=240"
set "NYRA_VOICE_STREAM_READ_TIMEOUT_SECONDS=12"
set "NYRA_MAX_TTS_CHARS=1200"
set "NYRA_STT_MODEL=tiny.en"
set "NYRA_STT_DEVICE=auto"
set "NYRA_STT_COMPUTE=int8"
set "NYRA_TTS_VOICE=piper:en_US-lessac-high"
set "NYRA_TTS_SPEED=1.18"
set "NYRA_LOG_DIR=%NYRA_DATA_ROOT%\logs"
set "NYRA_LAUNCH_LOG=%NYRA_LOG_DIR%\launcher-console.log"

if not exist "%NYRA_VENV%\Scripts\python.exe" (
  echo Missing environment. Run setup_local_vtuber.bat first.
  exit /b 1
)

if not exist "%NYRA_LOG_DIR%" mkdir "%NYRA_LOG_DIR%"
echo [%date% %time%] Direct server launch >> "%NYRA_LAUNCH_LOG%"
"%NYRA_VENV%\Scripts\python.exe" "%~dp0app.py" 1>>"%NYRA_LAUNCH_LOG%" 2>&1



