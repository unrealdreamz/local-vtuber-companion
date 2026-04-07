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
set "NYRA_STDERR_LOG=%NYRA_LOG_DIR%\launcher-stderr.log"

if not exist "%NYRA_VENV%\Scripts\python.exe" (
  echo Missing environment. Run setup_local_vtuber.bat first.
  exit /b 1
)

if not exist "%NYRA_LOG_DIR%" mkdir "%NYRA_LOG_DIR%"

echo [%date% %time%] Launch requested >> "%NYRA_LAUNCH_LOG%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $env:NYRA_DATA_ROOT='%NYRA_DATA_ROOT%'; $env:HF_HOME='%HF_HOME%'; $env:XDG_CACHE_HOME='%XDG_CACHE_HOME%'; $env:TMP='%TMP%'; $env:TEMP='%TEMP%'; $env:NYRA_LLM_MODEL='%NYRA_LLM_MODEL%'; $env:NYRA_VOICE_LLM_MODEL='%NYRA_VOICE_LLM_MODEL%'; $env:NYRA_FALLBACK_MODEL='%NYRA_FALLBACK_MODEL%'; $env:NYRA_ASSISTANT_NAME='%NYRA_ASSISTANT_NAME%'; $env:NYRA_VRM_MODEL='%NYRA_VRM_MODEL%'; $env:NYRA_LLM_NUM_CTX='%NYRA_LLM_NUM_CTX%'; $env:NYRA_LLM_VOICE_NUM_CTX='%NYRA_LLM_VOICE_NUM_CTX%'; $env:NYRA_LLM_VOICE_NUM_PREDICT='%NYRA_LLM_VOICE_NUM_PREDICT%'; $env:NYRA_LLM_NUM_PREDICT='%NYRA_LLM_NUM_PREDICT%'; $env:NYRA_LLM_QWEN4B_NUM_PREDICT='%NYRA_LLM_QWEN4B_NUM_PREDICT%'; $env:NYRA_LLM_RETRY_NUM_CTX='%NYRA_LLM_RETRY_NUM_CTX%'; $env:NYRA_MAX_HISTORY_MESSAGES='%NYRA_MAX_HISTORY_MESSAGES%'; $env:NYRA_VOICE_MAX_HISTORY_MESSAGES='%NYRA_VOICE_MAX_HISTORY_MESSAGES%'; $env:NYRA_LLM_ENABLE_THINKING='%NYRA_LLM_ENABLE_THINKING%'; $env:NYRA_LLM_VOICE_ENABLE_THINKING='%NYRA_LLM_VOICE_ENABLE_THINKING%'; $env:NYRA_OLLAMA_KEEPALIVE='%NYRA_OLLAMA_KEEPALIVE%'; $env:NYRA_OLLAMA_TIMEOUT_SECONDS='%NYRA_OLLAMA_TIMEOUT_SECONDS%'; $env:NYRA_VOICE_STREAM_READ_TIMEOUT_SECONDS='%NYRA_VOICE_STREAM_READ_TIMEOUT_SECONDS%'; $env:NYRA_MAX_TTS_CHARS='%NYRA_MAX_TTS_CHARS%'; $env:NYRA_STT_MODEL='%NYRA_STT_MODEL%'; $env:NYRA_STT_DEVICE='%NYRA_STT_DEVICE%'; $env:NYRA_STT_COMPUTE='%NYRA_STT_COMPUTE%'; $env:NYRA_TTS_VOICE='%NYRA_TTS_VOICE%'; $env:NYRA_TTS_SPEED='%NYRA_TTS_SPEED%'; $existing = Get-NetTCPConnection -LocalPort 7878 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if (-not $existing) { Start-Process -FilePath '%NYRA_VENV%\Scripts\python.exe' -ArgumentList '"%~dp0app.py"' -WorkingDirectory '%~dp0' -WindowStyle Hidden -RedirectStandardOutput '%NYRA_LAUNCH_LOG%' -RedirectStandardError '%NYRA_STDERR_LOG%' | Out-Null }; $deadline = (Get-Date).AddSeconds(60); do { try { Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:7878/healthz' -TimeoutSec 3 | Out-Null; exit 0 } catch { Start-Sleep -Milliseconds 750 } } while ((Get-Date) -lt $deadline); exit 1"
if errorlevel 1 (
  echo Server did not become healthy in time. Check %NYRA_LOG_DIR%\server.log
  exit /b 1
)

start "" "http://127.0.0.1:7878"



