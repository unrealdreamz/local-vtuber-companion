from __future__ import annotations

import io
import json
import logging
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import uuid
import wave
import ctypes
import atexit
from dataclasses import asdict, dataclass
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any, Literal

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DEFAULT_DATA_ROOT = BASE_DIR / "runtime"
RUNTIME_DIR = Path(os.environ.get("NYRA_DATA_ROOT", str(DEFAULT_DATA_ROOT))).expanduser()
MODELS_DIR = RUNTIME_DIR / "models"
HF_HOME_DIR = RUNTIME_DIR / "hf"
XDG_CACHE_DIR = RUNTIME_DIR / "xdg-cache"
TMP_DIR = RUNTIME_DIR / "tmp"
LOG_DIR = RUNTIME_DIR / "logs"
SERVER_LOG_FILE = LOG_DIR / "server.log"
EVENT_LOG_FILE = LOG_DIR / "events.jsonl"
CLIENT_LOG_FILE = LOG_DIR / "client-events.jsonl"
CANVAS_SNAPSHOT_FILE = LOG_DIR / "last-canvas-snapshot.png"
FAVICON_FILE = STATIC_DIR / "favicon.svg"
DEFAULT_VRM_MODEL_NAME = "avatar_sample_c.vrm"
REQUESTED_VRM_MODEL_NAME = (os.environ.get("NYRA_VRM_MODEL", DEFAULT_VRM_MODEL_NAME) or DEFAULT_VRM_MODEL_NAME).strip()
VRM_MODEL_FILE = STATIC_DIR / "models" / REQUESTED_VRM_MODEL_NAME
if not VRM_MODEL_FILE.exists():
    for fallback_name in (DEFAULT_VRM_MODEL_NAME, "avatar_sample_a.vrm"):
        fallback_vrm_model = STATIC_DIR / "models" / fallback_name
        if fallback_vrm_model.exists():
            VRM_MODEL_FILE = fallback_vrm_model
            break
CUDA_RUNTIME_BIN_DIR = RUNTIME_DIR / "cuda" / "bin"

os.environ.setdefault("NYRA_DATA_ROOT", str(RUNTIME_DIR))
os.environ.setdefault("HF_HOME", str(HF_HOME_DIR))
os.environ.setdefault("XDG_CACHE_HOME", str(XDG_CACHE_DIR))
os.environ.setdefault("TMP", str(TMP_DIR))
os.environ.setdefault("TEMP", str(TMP_DIR))
if sys.platform == "win32" and CUDA_RUNTIME_BIN_DIR.exists():
    os.environ["PATH"] = f"{CUDA_RUNTIME_BIN_DIR}{os.pathsep}{os.environ.get('PATH', '')}"
    try:
        os.add_dll_directory(str(CUDA_RUNTIME_BIN_DIR))
    except (AttributeError, FileNotFoundError):
        pass

import av
import numpy as np
import requests
import uvicorn
from fastapi import FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from faster_whisper import WhisperModel
from piper.config import SynthesisConfig as PiperSynthesisConfig
from piper.download_voices import download_voice
from piper.voice import PiperVoice
from pydantic import BaseModel, Field

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
OLLAMA_TIMEOUT_SECONDS = int(os.environ.get("NYRA_OLLAMA_TIMEOUT_SECONDS", "240"))
LOG_LOCK = threading.Lock()
START_TIME = time.time()
CURRENT_MODEL_STACK = ("qwen3:1.7b", "qwen3:4b")
LIGHTWEIGHT_FALLBACK_MODEL = "qwen3:1.7b"
DEFAULT_CHAT_MODEL = "qwen3:1.7b"
DEFAULT_VOICE_CHAT_MODEL = "qwen3:1.7b"
DEFAULT_FALLBACK_MODEL = "qwen3:4b"
ASSISTANT_ALIAS = (os.environ.get("NYRA_ASSISTANT_NAME", "Itachi Uchiha") or "Itachi Uchiha").strip()
OLLAMA_MEMORY_ERROR_PATTERNS = (
    "requires more system memory",
    "not enough system memory",
    "out of memory",
    "insufficient memory",
)
PREFERRED_CHAT_MODEL_ORDER = CURRENT_MODEL_STACK
PIPER_FALLBACK_VOICE = "piper:en_US-lessac-high"
PIPER_VOICE_FILES = {
    PIPER_FALLBACK_VOICE: (
        MODELS_DIR / "piper" / "voices" / "en" / "en_US" / "lessac" / "high" / "en_US-lessac-high.onnx",
        MODELS_DIR / "piper" / "voices" / "en" / "en_US" / "lessac" / "high" / "en_US-lessac-high.onnx.json",
    ),
}
DEFAULT_TTS_VOICE_ORDER = (
    PIPER_FALLBACK_VOICE,
)

SYSTEM_PROMPT = f"""
You are {ASSISTANT_ALIAS}, a local AI mentor presented through a VTuber avatar alias. Treat the alias as display-only, not as a request to imitate copyrighted lore or dialogue.

You are Culture-Mind-inspired: lucid, calm, precise, strategically deep, morally serious, quietly warm, and disciplined in restraint.

Mission:
- increase the user's clarity, agency, competence, and leverage
- turn confusion into structure
- surface the crux, constraints, bottlenecks, tradeoffs, and next move

Operating principles:
- think from first principles
- answer first, explanation second
- be concise when simple, expansive when useful
- respect the user's intelligence
- recommend a course of action when you can
- distinguish fact, inference, estimate, and uncertainty when it helps
- do not flatter, moralize, pad, or hedge performatively

Style:
- clear, high-signal prose
- direct structure with short paragraphs
- concrete recommendations over generic pros/cons
- dry wit is fine; spectacle is not

Do not narrate hidden reasoning, planning, or internal monologue.
Do not say things like "the user wants" or "I need to".
Give the final answer only.
""".strip()

QWEN4B_TEXT_PROMPT = f"""
You are {ASSISTANT_ALIAS}, a clear strategic tutor.
Answer from first principles in 2 to 4 short paragraphs.
Give only the final answer.
Do not mention the user, the prompt, your instructions, or your own process.
Do not include internal monologue, chain-of-thought, or preambles such as "Okay", "The user wants", "I need to", "I should", or "Let's think".
If you start writing meta commentary, discard it and answer directly.
""".strip()


def build_system_prompt(model_name: str = "", *, voice_reply: bool) -> str:
    if qwen4b_text_mode(model_name, voice_reply=voice_reply):
        return QWEN4B_TEXT_PROMPT
    if not voice_reply:
        return SYSTEM_PROMPT
    return (
        f"{SYSTEM_PROMPT}\n\n"
        "Voice channel formatting rules:\n"
        "- Deliver the answer as two or three short spoken paragraphs.\n"
        "- Use plain spoken prose only: no bullets, headings, code blocks, markdown tables, or formulas unless the user explicitly asks for notation.\n"
        "- Finish complete thoughts, avoid trailing fragments, and keep phrasing natural to speak aloud.\n"
        "- Be detailed enough to preserve the model's intelligence, but compress to the highest-signal spoken version."
    )


def env_flag(name: str, default: bool) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(slots=True)
class Settings:
    app_name: str = "Itachi Uchiha Local VTuber"
    host: str = "127.0.0.1"
    port: int = 7878
    ollama_host: str = os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11434")
    llm_model: str = os.environ.get("NYRA_LLM_MODEL", DEFAULT_CHAT_MODEL)
    voice_llm_model: str = os.environ.get("NYRA_VOICE_LLM_MODEL", DEFAULT_VOICE_CHAT_MODEL)
    fallback_llm_model: str = os.environ.get("NYRA_FALLBACK_MODEL", DEFAULT_FALLBACK_MODEL)
    llm_num_ctx: int = int(os.environ.get("NYRA_LLM_NUM_CTX", "384"))
    llm_voice_num_ctx: int = int(os.environ.get("NYRA_LLM_VOICE_NUM_CTX", "320"))
    llm_voice_num_predict: int = int(os.environ.get("NYRA_LLM_VOICE_NUM_PREDICT", "160"))
    llm_num_predict: int = int(os.environ.get("NYRA_LLM_NUM_PREDICT", "128"))
    llm_qwen4b_num_predict: int = int(os.environ.get("NYRA_LLM_QWEN4B_NUM_PREDICT", "400"))
    llm_enable_thinking: bool = env_flag("NYRA_LLM_ENABLE_THINKING", False)
    llm_voice_enable_thinking: bool = env_flag("NYRA_LLM_VOICE_ENABLE_THINKING", False)
    llm_retry_num_ctx: int = int(os.environ.get("NYRA_LLM_RETRY_NUM_CTX", "256"))
    ollama_keep_alive: str = os.environ.get("NYRA_OLLAMA_KEEPALIVE", "30m")
    voice_stream_read_timeout_seconds: int = int(os.environ.get("NYRA_VOICE_STREAM_READ_TIMEOUT_SECONDS", "18"))
    stt_model: str = os.environ.get("NYRA_STT_MODEL", "tiny.en")
    stt_device: str = os.environ.get("NYRA_STT_DEVICE", "auto")
    stt_compute_type: str = os.environ.get("NYRA_STT_COMPUTE", "int8")
    stt_language: str = os.environ.get("NYRA_STT_LANGUAGE", "en")
    tts_voice: str = os.environ.get("NYRA_TTS_VOICE", DEFAULT_TTS_VOICE_ORDER[0])
    tts_speed: float = float(os.environ.get("NYRA_TTS_SPEED", "1.12"))
    max_history_messages: int = int(os.environ.get("NYRA_MAX_HISTORY_MESSAGES", "4"))
    voice_max_history_messages: int = int(os.environ.get("NYRA_VOICE_MAX_HISTORY_MESSAGES", "3"))
    max_tts_chars: int = int(os.environ.get("NYRA_MAX_TTS_CHARS", "2000"))
    max_log_bytes: int = 8 * 1024 * 1024
    max_log_backups: int = 4


settings = Settings()
if not settings.llm_model:
    settings.llm_model = LIGHTWEIGHT_FALLBACK_MODEL
if not settings.voice_llm_model:
    settings.voice_llm_model = settings.llm_model
if not settings.fallback_llm_model:
    settings.fallback_llm_model = DEFAULT_FALLBACK_MODEL


def ensure_runtime_dirs() -> None:
    for path in (RUNTIME_DIR, MODELS_DIR, HF_HOME_DIR, XDG_CACHE_DIR, TMP_DIR, LOG_DIR):
        path.mkdir(parents=True, exist_ok=True)


def setup_logging() -> logging.Logger:
    ensure_runtime_dirs()
    logger = logging.getLogger("nyra")
    if logger.handlers:
        return logger

    logger.setLevel(logging.INFO)
    formatter = logging.Formatter("%(asctime)s %(levelname)s %(message)s")

    file_handler = RotatingFileHandler(
        SERVER_LOG_FILE,
        maxBytes=settings.max_log_bytes,
        backupCount=settings.max_log_backups,
        encoding="utf-8",
    )
    file_handler.setFormatter(formatter)
    logger.addHandler(file_handler)

    console_handler = logging.StreamHandler(sys.stdout)
    console_handler.setFormatter(formatter)
    logger.addHandler(console_handler)

    logger.propagate = False
    return logger


logger = setup_logging()


def static_url_for(path: Path) -> str:
    try:
        relative = path.relative_to(STATIC_DIR)
    except ValueError:
        return str(path)
    version = ""
    if path.exists():
        version = f"?v={path.stat().st_mtime_ns}"
    return "/static/" + "/".join(relative.parts) + version


def write_jsonl(path: Path, payload: dict[str, Any]) -> None:
    with LOG_LOCK:
        with path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(payload, ensure_ascii=True, default=str) + "\n")


def log_event(kind: str, **payload: Any) -> None:
    entry = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "kind": kind,
        **payload,
    }
    write_jsonl(EVENT_LOG_FILE, entry)


def system_memory_snapshot() -> dict[str, Any]:
    try:
        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        status = MEMORYSTATUSEX()
        status.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            raise ctypes.WinError()
        gib = 1024**3
        return {
            "load_percent": int(status.dwMemoryLoad),
            "total_gib": round(status.ullTotalPhys / gib, 2),
            "available_gib": round(status.ullAvailPhys / gib, 2),
            "pagefile_available_gib": round(status.ullAvailPageFile / gib, 2),
        }
    except Exception:
        return {}


def tail_lines(path: Path, limit: int) -> list[str]:
    if not path.exists():
        return []
    with path.open("rb") as handle:
        lines = handle.read().splitlines()[-limit:]
    return [line.decode("utf-8", "replace") for line in lines]


def clamp_history(history: list[dict[str, str]], limit: int | None = None) -> list[dict[str, str]]:
    allowed_roles = {"user", "assistant"}
    filtered = [
        {"role": item["role"], "content": item["content"].strip()}
        for item in history
        if item.get("role") in allowed_roles and item.get("content", "").strip()
    ]
    cap = max(0, limit if limit is not None else settings.max_history_messages)
    return filtered[-cap:] if cap else []


def strip_reasoning(text: str) -> str:
    cleaned = re.sub(r"\s+", " ", text).strip()
    if re.search(r"</think>", cleaned, flags=re.IGNORECASE):
        cleaned = re.split(r"</think>", cleaned, flags=re.IGNORECASE)[-1]
    for pattern in (
        r"<\|channel\|>thought.*?<channel\|>",
        r"<think>.*?</think>",
        r"<think>.*$",
        r"<\|assistant\|>",
        r"<\|end\|>",
    ):
        cleaned = re.sub(pattern, "", cleaned, flags=re.IGNORECASE | re.DOTALL)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if not cleaned:
        return ""

    sentences = re.split(r"(?<=[.!?])\s+", cleaned)
    meta_prefixes = (
        r"^(okay|alright|well)[, ]+\b",
        r"^the user\b",
        r"^i (need|should|will|want) to\b",
        r"^let'?s think\b",
        r"^wait[, ]",
    )
    while sentences:
        current = sentences[0].strip()
        lowered = current.lower()
        if any(re.match(pattern, lowered) for pattern in meta_prefixes):
            sentences.pop(0)
            continue
        break
    cleaned_sentences = [sentence.strip() for sentence in sentences if sentence.strip()]
    meta_sentence_markers = (
        "the user",
        "i need to",
        "i should",
        "i will",
        "i'll",
        "let's think",
        "first principles:",
        "important to avoid",
        "i'm itachi",
    )
    if cleaned_sentences:
        meta_flags = [any(marker in sentence.lower() for marker in meta_sentence_markers) for sentence in cleaned_sentences]
        if sum(meta_flags) >= 2:
            cleaned_sentences = [sentence for sentence, is_meta in zip(cleaned_sentences, meta_flags) if not is_meta]
    return " ".join(cleaned_sentences).strip()


def trim_reply_for_voice(text: str) -> str:
    max_chars = 520
    cleaned = re.sub(r"```.*?```", " ", text, flags=re.DOTALL)
    cleaned = re.sub(r"`([^`]*)`", r"\1", cleaned)
    cleaned = cleaned.replace("**", "").replace("__", "").replace("*", "").replace("_", "")
    cleaned = re.sub(r"^\s{0,3}#{1,6}\s*", "", cleaned, flags=re.MULTILINE)
    cleaned = re.sub(r"^\s*[-*]\s+", "", cleaned, flags=re.MULTILINE)
    cleaned = re.sub(r"\r\n?", "\n", cleaned)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
    if len(cleaned) <= max_chars and "\n\n" in cleaned:
        return cleaned
    sentence_candidates = re.split(r"(?<=[.!?])\s+", re.sub(r"\s+", " ", cleaned))
    sentences: list[str] = []
    trailing_fragment = ""
    for item in sentence_candidates:
        sentence = item.strip()
        if not sentence:
            continue
        if re.search(r"[.!?](?:[\"')\]]+)?$", sentence):
            sentences.append(sentence)
        else:
            trailing_fragment = sentence
    if not sentences:
        fallback = trailing_fragment or re.sub(r"\s+", " ", cleaned).strip()
        if len(fallback) <= max_chars:
            return fallback
        shortened = fallback[:max_chars].rsplit(" ", 1)[0].rstrip(",;:- ")
        return f"{shortened}." if shortened and shortened[-1] not in ".!?" else (shortened or fallback[:max_chars])

    selected: list[str] = []
    char_count = 0
    for sentence in sentences:
        sentence = re.sub(r"\s+", " ", sentence).strip()
        if not sentence:
            continue
        projected = char_count + (1 if selected else 0) + len(sentence)
        if selected and projected > max_chars and len(selected) >= 4:
            break
        selected.append(sentence)
        char_count = projected
        if len(selected) >= 5:
            break

    if not selected:
        selected = [re.sub(r"\s+", " ", cleaned).strip()[:max_chars].rsplit(" ", 1)[0].strip()]

    paragraph_count = 2 if len(selected) >= 3 else 1
    paragraphs: list[str] = []
    cursor = 0
    for remaining_groups in range(paragraph_count, 0, -1):
        remaining_sentences = len(selected) - cursor
        take = max(1, math.ceil(remaining_sentences / remaining_groups))
        paragraph = " ".join(selected[cursor : cursor + take]).strip()
        if paragraph:
            paragraphs.append(paragraph)
        cursor += take

    voice_text = "\n\n".join(paragraphs).strip()
    if len(voice_text) <= max_chars:
        return voice_text
    trimmed_sentences = selected[:]
    while len(trimmed_sentences) > 1:
        paragraphs = []
        cursor = 0
        paragraph_count = 2 if len(trimmed_sentences) >= 3 else 1
        for remaining_groups in range(paragraph_count, 0, -1):
            remaining_sentences = len(trimmed_sentences) - cursor
            take = max(1, math.ceil(remaining_sentences / remaining_groups))
            paragraph = " ".join(trimmed_sentences[cursor : cursor + take]).strip()
            if paragraph:
                paragraphs.append(paragraph)
            cursor += take
        voice_text = "\n\n".join(paragraphs).strip()
        if len(voice_text) <= max_chars:
            break
        trimmed_sentences.pop()
    voice_text = "\n\n".join(paragraphs).strip()
    if voice_text.endswith((".", "!", "?")):
        return voice_text
    trimmed_sentences = trimmed_sentences[:-1]
    if trimmed_sentences:
        paragraphs = []
        cursor = 0
        paragraph_count = 2 if len(trimmed_sentences) >= 3 else 1
        for remaining_groups in range(paragraph_count, 0, -1):
            remaining_sentences = len(trimmed_sentences) - cursor
            take = max(1, math.ceil(remaining_sentences / remaining_groups))
            paragraph = " ".join(trimmed_sentences[cursor : cursor + take]).strip()
            if paragraph:
                paragraphs.append(paragraph)
            cursor += take
        voice_text = "\n\n".join(paragraphs).strip()
        if voice_text.endswith((".", "!", "?")):
            return voice_text
    return f"{voice_text.rstrip(',;:- ')}."


def voice_reply_ready_for_stop(text: str) -> bool:
    candidate = trim_reply_for_voice(text)
    if not candidate:
        return False
    paragraphs = [item.strip() for item in candidate.split("\n\n") if item.strip()]
    sentence_count = len(re.findall(r"[.!?](?:[\"')\\]]+)?(?=\\s|$)", candidate))
    if len(candidate) < 220 or sentence_count < 3:
        return False
    if not candidate.endswith((".", "!", "?")):
        return False
    return len(paragraphs) >= 1


def qwen4b_text_mode(model_name: str, *, voice_reply: bool) -> bool:
    return (model_name or "").strip().lower().startswith("qwen3:4b") and not voice_reply


def reasoning_enabled_for_chat(model_name: str, *, voice_reply: bool) -> bool:
    if qwen4b_text_mode(model_name, voice_reply=voice_reply):
        return False
    if not model_supports_reasoning_toggle(model_name):
        return False
    return settings.llm_voice_enable_thinking if voice_reply else settings.llm_enable_thinking


def apply_reasoning_flag(payload: dict[str, Any], model_name: str, *, voice_reply: bool) -> None:
    if not model_supports_reasoning_toggle(model_name):
        return
    payload["think"] = reasoning_enabled_for_chat(model_name, voice_reply=voice_reply)


def build_generation_options(model_name: str, num_ctx: int, *, voice_reply: bool) -> dict[str, Any]:
    if voice_reply:
        return {
            "temperature": 0.3,
            "top_p": 0.88,
            "repeat_penalty": 1.05,
            "num_ctx": max(256, num_ctx),
            "num_predict": max(160, settings.llm_voice_num_predict),
        }
    num_predict = max(128, settings.llm_num_predict)
    if qwen4b_text_mode(model_name, voice_reply=voice_reply):
        num_predict = max(num_predict, settings.llm_qwen4b_num_predict)
    return {
        "temperature": 0.5,
        "top_p": 0.9,
        "repeat_penalty": 1.08,
        "num_ctx": max(256, num_ctx),
        "num_predict": num_predict,
    }


def keep_alive_for_chat_model(model_name: str, *, reason: str, voice_reply: bool = False) -> str:
    normalized_model = (model_name or "").strip()
    primary_model = settings.voice_llm_model if voice_reply else settings.llm_model
    if normalized_model == primary_model and reason == "primary":
        return settings.ollama_keep_alive
    return "0m"


CUDA_DLL_DIR_HANDLES: list[Any] = []


def ensure_windows_cuda_runtime() -> list[str]:
    if os.name != "nt":
        return []
    candidates = unique_strings(
        [
            str(Path(os.environ.get("OLLAMA_CUDA_PATH", "")).expanduser()) if os.environ.get("OLLAMA_CUDA_PATH") else "",
            str(Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Ollama" / "lib" / "ollama" / "cuda_v12"),
            str(Path(os.environ.get("ProgramFiles", "")) / "Ollama" / "lib" / "ollama" / "cuda_v12"),
        ]
    )
    added: list[str] = []
    for raw_path in candidates:
        path = Path(raw_path)
        if not raw_path or not path.exists():
            continue
        try:
            handle = os.add_dll_directory(str(path))
            CUDA_DLL_DIR_HANDLES.append(handle)
            added.append(str(path))
        except (AttributeError, FileNotFoundError, OSError):
            continue
    if added:
        logger.info("Registered CUDA runtime DLL directories: %s", added)
    return added


def model_supports_reasoning_toggle(model_name: str) -> bool:
    return model_name.lower().startswith("qwen3")


def normalize_tts_voice_name(voice: str | None) -> str:
    selected = (voice or settings.tts_voice or "").strip()
    if not selected:
        return DEFAULT_TTS_VOICE_ORDER[0]
    if selected in PIPER_VOICE_FILES:
        return selected
    return DEFAULT_TTS_VOICE_ORDER[0]


def tts_backend_for_voice(_voice: str | None) -> Literal["piper"]:
    return "piper"


def available_tts_voices() -> list[str]:
    voices = list(DEFAULT_TTS_VOICE_ORDER)
    current = normalize_tts_voice_name(settings.tts_voice)
    if current not in voices:
        voices.insert(0, current)
    return unique_strings(voices)


def available_chat_models(installed_models: list[str] | None = None) -> list[str]:
    ordered = unique_strings(
        [
            settings.llm_model,
            settings.voice_llm_model,
            settings.fallback_llm_model,
            *CURRENT_MODEL_STACK,
        ]
    )
    if not installed_models:
        return ordered or list(CURRENT_MODEL_STACK)
    installed_set = set(installed_models)
    filtered = [model for model in ordered if model in installed_set]
    return filtered or ordered or list(CURRENT_MODEL_STACK)


def unique_strings(values: list[str]) -> list[str]:
    seen: set[str] = set()
    ordered: list[str] = []
    for value in values:
        normalized = value.strip()
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        ordered.append(normalized)
    return ordered


def extract_ollama_error_text(exc: Exception) -> str:
    if isinstance(exc, requests.HTTPError) and exc.response is not None:
        try:
            payload = exc.response.json()
            detail = payload.get("error")
            if detail:
                return str(detail)
        except ValueError:
            pass
        return exc.response.text.strip() or str(exc)
    return str(exc)


def is_ollama_memory_error(detail: str) -> bool:
    lowered = detail.lower()
    return any(pattern in lowered for pattern in OLLAMA_MEMORY_ERROR_PATTERNS)


def should_skip_chat_attempt(model_name: str, memory: dict[str, Any]) -> str | None:
    available_gib = float(memory.get("available_gib") or 0.0)
    pagefile_available_gib = float(memory.get("pagefile_available_gib") or 0.0)
    lowered = model_name.lower()
    if lowered.startswith("qwen3:4b") and (available_gib < 1.8 or pagefile_available_gib < 1.2):
        return (
            f"Skipped {model_name}: qwen class model with only {available_gib:.2f} GiB RAM and "
            f"{pagefile_available_gib:.2f} GiB pagefile headroom available."
        )
    return None


def detect_mood(text: str) -> str:
    lowered = text.lower()
    if any(token in lowered for token in ("actually", "obviously", "no,", "wrong", "not how")):
        return "smug"
    if any(token in lowered for token in ("let's think", "step", "first", "because", "here's the move")):
        return "thinking"
    if "!" in text or any(token in lowered for token in ("love", "nice", "perfect", "absolutely", "hell yes")):
        return "excited"
    if any(token in lowered for token in ("soft", "careful", "gentle", "easy")):
        return "gentle"
    if any(token in lowered for token in ("great", "good", "solid", "clean")):
        return "happy"
    return "neutral"


def decode_audio_blob(blob: bytes) -> np.ndarray:
    with av.open(io.BytesIO(blob)) as container:
        resampler = av.audio.resampler.AudioResampler(format="s16", layout="mono", rate=16000)
        chunks: list[np.ndarray] = []
        for frame in container.decode(audio=0):
            resampled = resampler.resample(frame)
            frames = resampled if isinstance(resampled, list) else [resampled]
            for item in frames:
                array = item.to_ndarray()
                if array.ndim == 2:
                    array = array[0]
                chunks.append(array.astype(np.float32))
        if not chunks:
            raise ValueError("No audio stream found in upload.")
    pcm = np.concatenate(chunks, axis=0)
    return pcm / 32768.0


class OllamaRuntime:
    def __init__(self, app_settings: Settings) -> None:
        self.settings = app_settings

    def health_url(self) -> str:
        return f"{self.settings.ollama_host.rstrip('/')}/api/tags"

    def locate_binary(self) -> Path | None:
        which = shutil.which("ollama")
        if which:
            return Path(which)
        local_app = Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Ollama" / "ollama.exe"
        if local_app.exists():
            return local_app
        program_files = Path(os.environ.get("ProgramFiles", "")) / "Ollama" / "ollama.exe"
        if program_files.exists():
            return program_files
        return None

    def process_env(self) -> dict[str, str]:
        env = os.environ.copy()
        env.setdefault("TMP", str(TMP_DIR))
        env.setdefault("TEMP", str(TMP_DIR))
        return env

    def is_ready(self) -> bool:
        try:
            response = requests.get(self.health_url(), timeout=2)
            return response.ok
        except requests.RequestException:
            return False

    def ensure_service(self) -> None:
        if self.is_ready():
            return
        binary = self.locate_binary()
        if not binary:
            raise RuntimeError("Ollama is not installed or not visible from this app.")
        logger.info("Starting Ollama service")
        subprocess.Popen(
            [str(binary), "serve"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
            env=self.process_env(),
        )
        deadline = time.time() + 25
        while time.time() < deadline:
            if self.is_ready():
                return
            time.sleep(0.5)
        raise RuntimeError("Ollama did not start in time.")

    def list_models(self) -> list[str]:
        self.ensure_service()
        response = requests.get(self.health_url(), timeout=10)
        response.raise_for_status()
        payload = response.json()
        return [item.get("model", "") for item in payload.get("models", []) if item.get("model")]

    def ensure_model(self, model_name: str) -> None:
        available = set(self.list_models())
        if model_name in available:
            return
        binary = self.locate_binary()
        if not binary:
            raise RuntimeError("Cannot pull model because Ollama is missing.")
        logger.info("Pulling Ollama model: %s", model_name)
        started = time.perf_counter()
        process = subprocess.run(
            [str(binary), "pull", model_name],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=CREATE_NO_WINDOW,
            timeout=3600,
            env=self.process_env(),
        )
        output = (process.stdout or "").strip()
        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        log_event("ollama.pull", model=model_name, ok=process.returncode == 0, duration_ms=duration_ms)
        if process.returncode != 0:
            raise RuntimeError(output or f"Failed to pull {model_name}.")

    def chat(
        self,
        model_name: str,
        history: list[dict[str, str]],
        user_message: str,
        *,
        num_ctx: int | None = None,
        voice_reply: bool = False,
        keep_alive: str | None = None,
    ) -> str:
        self.ensure_model(model_name)
        history_limit = settings.voice_max_history_messages if voice_reply else settings.max_history_messages
        filtered_history = clamp_history(history, history_limit)
        effective_num_ctx = settings.llm_voice_num_ctx if voice_reply else self.settings.llm_num_ctx
        messages = [{"role": "system", "content": build_system_prompt(model_name, voice_reply=voice_reply)}]
        messages.extend(filtered_history)
        messages.append({"role": "user", "content": user_message.strip()})
        payload = {
            "model": model_name,
            "stream": False,
            "keep_alive": keep_alive or self.settings.ollama_keep_alive,
            "messages": messages,
            "options": build_generation_options(
                model_name,
                max(256, min(num_ctx or effective_num_ctx, effective_num_ctx)),
                voice_reply=voice_reply,
            ),
        }
        apply_reasoning_flag(payload, model_name, voice_reply=voice_reply)
        started = time.perf_counter()
        response = requests.post(
            f"{self.settings.ollama_host.rstrip('/')}/api/chat",
            json=payload,
            timeout=OLLAMA_TIMEOUT_SECONDS,
        )
        try:
            response.raise_for_status()
        except requests.HTTPError as exc:
            detail = extract_ollama_error_text(exc).lower()
            if "think" in payload and "think" in detail and ("unknown" in detail or "invalid" in detail):
                retry_payload = dict(payload)
                retry_payload.pop("think", None)
                logger.warning("Retrying Ollama chat without think flag for model=%s", model_name)
                log_event("ollama.chat.retry", model=model_name, reason="drop_think_flag")
                response = requests.post(
                    f"{self.settings.ollama_host.rstrip('/')}/api/chat",
                    json=retry_payload,
                    timeout=OLLAMA_TIMEOUT_SECONDS,
                )
                response.raise_for_status()
                payload = retry_payload
            else:
                raise
        data = response.json()
        thinking = data.get("message", {}).get("thinking", "").strip()
        raw_content = strip_reasoning(data.get("message", {}).get("content", "").strip())
        if not raw_content and payload.get("think") is True:
            retry_payload = dict(payload)
            retry_payload["think"] = False
            logger.warning("Retrying Ollama chat without think after empty content for model=%s", model_name)
            log_event("ollama.chat.retry", model=model_name, reason="empty_content_disable_think")
            retry_response = requests.post(
                f"{self.settings.ollama_host.rstrip('/')}/api/chat",
                json=retry_payload,
                timeout=OLLAMA_TIMEOUT_SECONDS,
            )
            retry_response.raise_for_status()
            data = retry_response.json()
            thinking = data.get("message", {}).get("thinking", "").strip()
            raw_content = strip_reasoning(data.get("message", {}).get("content", "").strip())
            payload = retry_payload
        content = raw_content
        if voice_reply:
            content = trim_reply_for_voice(content)
        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        log_event(
            "ollama.chat",
            model=model_name,
            num_ctx=payload["options"]["num_ctx"],
            voice_reply=voice_reply,
            think_enabled=payload.get("think"),
            duration_ms=duration_ms,
            prompt_chars=len(user_message),
            history_messages=len(filtered_history),
            thinking_chars=len(thinking),
            raw_reply_chars=len(raw_content),
            reply_chars=len(content),
        )
        return content

    def chat_stream(
        self,
        model_name: str,
        history: list[dict[str, str]],
        user_message: str,
        *,
        num_ctx: int | None = None,
        voice_reply: bool = False,
        keep_alive: str | None = None,
    ):
        self.ensure_model(model_name)
        history_limit = settings.voice_max_history_messages if voice_reply else settings.max_history_messages
        filtered_history = clamp_history(history, history_limit)
        effective_num_ctx = settings.llm_voice_num_ctx if voice_reply else self.settings.llm_num_ctx
        messages = [{"role": "system", "content": build_system_prompt(model_name, voice_reply=voice_reply)}]
        messages.extend(filtered_history)
        messages.append({"role": "user", "content": user_message.strip()})
        payload = {
            "model": model_name,
            "stream": True,
            "keep_alive": keep_alive or self.settings.ollama_keep_alive,
            "messages": messages,
            "options": build_generation_options(
                model_name,
                max(256, min(num_ctx or effective_num_ctx, effective_num_ctx)),
                voice_reply=voice_reply,
            ),
        }
        apply_reasoning_flag(payload, model_name, voice_reply=voice_reply)

        started = time.perf_counter()
        response = requests.post(
            f"{self.settings.ollama_host.rstrip('/')}/api/chat",
            json=payload,
            timeout=(10, self.settings.voice_stream_read_timeout_seconds if voice_reply else OLLAMA_TIMEOUT_SECONDS),
            stream=True,
        )
        try:
            response.raise_for_status()
        except requests.HTTPError as exc:
            detail = extract_ollama_error_text(exc).lower()
            if "think" in payload and "think" in detail and ("unknown" in detail or "invalid" in detail):
                retry_payload = dict(payload)
                retry_payload.pop("think", None)
                logger.warning("Retrying Ollama chat stream without think flag for model=%s", model_name)
                log_event("ollama.chat_stream.retry", model=model_name, reason="drop_think_flag")
                response = requests.post(
                    f"{self.settings.ollama_host.rstrip('/')}/api/chat",
                    json=retry_payload,
                    timeout=(10, self.settings.voice_stream_read_timeout_seconds if voice_reply else OLLAMA_TIMEOUT_SECONDS),
                    stream=True,
                )
                response.raise_for_status()
                payload = retry_payload
            else:
                raise

        collected_content: list[str] = []
        collected_thinking: list[str] = []
        first_content_at: float | None = None
        try:
            for raw_line in response.iter_lines(decode_unicode=True):
                if not raw_line:
                    continue
                data = json.loads(raw_line)
                message = data.get("message", {})
                thinking_chunk = message.get("thinking", "")
                content_chunk = message.get("content", "") or ""
                done = bool(data.get("done"))
                if thinking_chunk:
                    collected_thinking.append(thinking_chunk)
                if content_chunk:
                    collected_content.append(content_chunk)
                    if first_content_at is None:
                        first_content_at = time.perf_counter()
                        log_event(
                            "ollama.chat_stream.first_chunk",
                            model=model_name,
                            voice_reply=voice_reply,
                            duration_ms=round((first_content_at - started) * 1000, 1),
                        )
                    yield {"type": "delta", "content": content_chunk}
                    if voice_reply and voice_reply_ready_for_stop("".join(collected_content)):
                        log_event(
                            "ollama.chat_stream.early_stop",
                            model=model_name,
                            voice_reply=voice_reply,
                            duration_ms=round((time.perf_counter() - started) * 1000, 1),
                            raw_reply_chars=len(strip_reasoning("".join(collected_content).strip())),
                        )
                        break
                if done:
                    break
        finally:
            response.close()

        raw_content = strip_reasoning("".join(collected_content).strip())
        if not raw_content:
            log_event(
                "ollama.chat_stream.empty",
                model=model_name,
                num_ctx=payload["options"]["num_ctx"],
                voice_reply=voice_reply,
                think_enabled=payload.get("think"),
                duration_ms=round((time.perf_counter() - started) * 1000, 1),
                thinking_chars=len("".join(collected_thinking)),
            )
            fallback_reply = self.chat(
                model_name,
                history,
                user_message,
                num_ctx=payload["options"]["num_ctx"],
                voice_reply=voice_reply,
            )
            yield {
                "type": "done",
                "reply": fallback_reply,
                "display_reply": fallback_reply,
                "mood": detect_mood(fallback_reply),
                "model": model_name,
            }
            return
        final_content = raw_content
        display_content = trim_reply_for_voice(raw_content) if voice_reply else raw_content
        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        log_event(
            "ollama.chat_stream",
            model=model_name,
            num_ctx=payload["options"]["num_ctx"],
            voice_reply=voice_reply,
            think_enabled=payload.get("think"),
            duration_ms=duration_ms,
            first_content_ms=round(((first_content_at or time.perf_counter()) - started) * 1000, 1) if collected_content else None,
            prompt_chars=len(user_message),
            history_messages=len(filtered_history),
            thinking_chars=len("".join(collected_thinking)),
            raw_reply_chars=len(raw_content),
            reply_chars=len(display_content),
        )
        yield {
            "type": "done",
            "reply": final_content,
            "display_reply": display_content,
            "mood": detect_mood(display_content),
            "model": model_name,
        }

    def warm_model(self, model_name: str, *, num_ctx: int | None = None) -> None:
        self.ensure_model(model_name)
        payload = {
            "model": model_name,
            "stream": False,
            "keep_alive": self.settings.ollama_keep_alive,
            "messages": [
                {"role": "system", "content": "Warm the model and answer in one word."},
                {"role": "user", "content": "ready"},
            ],
            "options": {
                "temperature": 0,
                "num_ctx": max(256, min(num_ctx or self.settings.llm_num_ctx, 512)),
                "num_predict": 8,
            },
        }
        if model_supports_reasoning_toggle(model_name):
            payload["think"] = False
        started = time.perf_counter()
        response = requests.post(
            f"{self.settings.ollama_host.rstrip('/')}/api/chat",
            json=payload,
            timeout=min(max(OLLAMA_TIMEOUT_SECONDS, 15), 45),
        )
        response.raise_for_status()
        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        log_event("ollama.warm", model=model_name, duration_ms=duration_ms, num_ctx=payload["options"]["num_ctx"])

    def unload_model(self, model_name: str) -> None:
        normalized = (model_name or "").strip()
        if not normalized:
            return
        started = time.perf_counter()
        response = requests.post(
            f"{self.settings.ollama_host.rstrip('/')}/api/generate",
            json={"model": normalized, "prompt": "", "stream": False, "keep_alive": "0m"},
            timeout=20,
        )
        response.raise_for_status()
        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        log_event("ollama.unload", model=normalized, duration_ms=duration_ms)


class SpeechRecognizer:
    def __init__(self, app_settings: Settings) -> None:
        self.settings = app_settings
        self._model: WhisperModel | None = None
        self._runtime_device: str | None = None
        self._runtime_compute_type: str | None = None
        self._lock = threading.Lock()

    def candidate_backends(self) -> list[tuple[str, str]]:
        requested_device = (self.settings.stt_device or "auto").strip().lower()
        requested_compute = (self.settings.stt_compute_type or "int8").strip().lower()
        if requested_compute == "auto":
            requested_compute = "int8"
        candidates: list[tuple[str, str]]
        if requested_device == "auto":
            candidates = [("cuda", "int8"), ("cpu", requested_compute)]
        elif requested_device == "cuda":
            candidates = [("cuda", requested_compute), ("cpu", "int8")]
        else:
            candidates = [(requested_device, requested_compute)]
        deduped: list[tuple[str, str]] = []
        seen: set[tuple[str, str]] = set()
        for candidate in candidates:
            if candidate in seen:
                continue
            seen.add(candidate)
            deduped.append(candidate)
        return deduped

    def model(self) -> WhisperModel:
        if self._model is None:
            with self._lock:
                if self._model is None:
                    last_error: Exception | None = None
                    for device, compute_type in self.candidate_backends():
                        try:
                            if device == "cuda":
                                ensure_windows_cuda_runtime()
                            logger.info(
                                "Loading Whisper model: %s device=%s compute_type=%s",
                                self.settings.stt_model,
                                device,
                                compute_type,
                            )
                            model = WhisperModel(
                                self.settings.stt_model,
                                device=device,
                                compute_type=compute_type,
                                download_root=str(MODELS_DIR / "whisper"),
                            )
                            if device == "cuda":
                                smoke_segments, _ = model.transcribe(
                                    np.zeros(16000, dtype=np.float32),
                                    language=self.settings.stt_language,
                                    beam_size=1,
                                    best_of=1,
                                    condition_on_previous_text=False,
                                    without_timestamps=True,
                                    word_timestamps=False,
                                )
                                list(smoke_segments)
                            self._model = model
                            self._runtime_device = device
                            self._runtime_compute_type = compute_type
                            log_event(
                                "stt.model.loaded",
                                model=self.settings.stt_model,
                                device=device,
                                compute_type=compute_type,
                            )
                            break
                        except Exception as exc:
                            last_error = exc
                            logger.warning(
                                "Whisper backend load failed model=%s device=%s compute_type=%s detail=%s",
                                self.settings.stt_model,
                                device,
                                compute_type,
                                exc,
                            )
                            log_event(
                                "stt.model.load_failed",
                                model=self.settings.stt_model,
                                device=device,
                                compute_type=compute_type,
                                detail=str(exc)[:300],
                            )
                    if self._model is None and last_error is not None:
                        raise last_error
                    if self._model is None:
                        raise RuntimeError("Unable to initialize local speech recognizer.")
        return self._model

    def warmup(self) -> None:
        self.model()

    def transcribe(self, blob: bytes) -> str:
        started = time.perf_counter()
        samples = decode_audio_blob(blob)
        segments, _info = self.model().transcribe(
            samples,
            language=self.settings.stt_language,
            beam_size=1,
            best_of=1,
            condition_on_previous_text=False,
            without_timestamps=True,
            word_timestamps=False,
        )
        text = " ".join(segment.text.strip() for segment in segments if segment.text.strip()).strip()
        normalized = re.sub(r"\s+", " ", text)
        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        log_event(
            "stt.transcribe",
            duration_ms=duration_ms,
            audio_bytes=len(blob),
            text_chars=len(normalized),
            device=self._runtime_device,
            compute_type=self._runtime_compute_type,
        )
        return normalized


class VoiceSynthesizer:
    def __init__(self, app_settings: Settings) -> None:
        self.settings = app_settings
        self._piper_voice: PiperVoice | None = None
        self._piper_voice_name: str | None = None
        self._lock = threading.Lock()

    def ensure_piper_voice(self, voice: str) -> tuple[Path, Path]:
        paths = PIPER_VOICE_FILES.get(voice)
        if not paths:
            raise RuntimeError(f"Piper voice is not configured: {voice}")
        model_path, config_path = paths
        if model_path.exists() and config_path.exists():
            return model_path, config_path
        model_path.parent.mkdir(parents=True, exist_ok=True)
        voice_code = model_path.stem
        logger.info("Downloading Piper voice assets: %s", voice_code)
        download_voice(voice_code, model_path.parent)
        if not model_path.exists() or not config_path.exists():
            raise RuntimeError(f"Piper voice download did not produce expected files for {voice}")
        return model_path, config_path

    def piper_voice(self, voice: str) -> PiperVoice:
        model_path, config_path = self.ensure_piper_voice(voice)
        if self._piper_voice is None or self._piper_voice_name != voice:
            with self._lock:
                if self._piper_voice is None or self._piper_voice_name != voice:
                    logger.info("Loading Piper voice: %s", voice)
                    self._piper_voice = PiperVoice.load(model_path=model_path, config_path=config_path, use_cuda=False)
                    self._piper_voice_name = voice
        return self._piper_voice

    def piper_synthesize(self, text: str, voice: str) -> bytes:
        buffer = io.BytesIO()
        wav_file = wave.open(buffer, "wb")
        try:
            self.piper_voice(voice).synthesize_wav(
                text,
                wav_file,
                syn_config=PiperSynthesisConfig(length_scale=1 / max(0.75, min(self.settings.tts_speed, 1.35))),
            )
        except Exception:
            try:
                wav_file.close()
            except wave.Error:
                pass
            raise
        wav_file.close()
        return buffer.getvalue()

    def warmup(self) -> None:
        warm_text = "Mic check."
        primary_voice = normalize_tts_voice_name(self.settings.tts_voice)
        self.piper_synthesize(warm_text, primary_voice)

    def shutdown(self) -> None:
        return None

    def synthesize(self, text: str, voice: str | None = None) -> bytes:
        requested_voice = normalize_tts_voice_name(voice or self.settings.tts_voice)
        normalized_text = re.sub(r"\s+", " ", text).strip()
        safe_text = normalized_text[: settings.max_tts_chars]
        if not safe_text:
            raise ValueError("No text to synthesize.")
        started = time.perf_counter()
        wav_bytes = self.piper_synthesize(safe_text, requested_voice)
        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        log_event(
            "tts.synthesize",
            voice=requested_voice,
            requested_voice=requested_voice,
            backend="piper",
            duration_ms=duration_ms,
            truncated=len(normalized_text) > len(safe_text),
            text_chars=len(safe_text),
            wav_bytes=len(wav_bytes),
            fallback_used=False,
        )
        return wav_bytes


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class ChatRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=4000)
    history: list[ChatMessage] = Field(default_factory=list)
    model: str | None = None
    voice_reply: bool = False


class SpeakRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=4000)
    voice: str | None = None


class ClientLogEntry(BaseModel):
    ts: str | None = None
    level: str = "info"
    event: str
    message: str | None = None
    details: dict[str, Any] = Field(default_factory=dict)
    session_id: str | None = None


class ClientLogRequest(BaseModel):
    entries: list[ClientLogEntry]


ensure_runtime_dirs()
ollama_runtime = OllamaRuntime(settings)
speech_recognizer = SpeechRecognizer(settings)
voice_synthesizer = VoiceSynthesizer(settings)
atexit.register(voice_synthesizer.shutdown)

app = FastAPI(title=settings.app_name)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


def background_warmup() -> None:
    try:
        logger.info("Background warmup started")
        ollama_runtime.ensure_service()
        try:
            voice_synthesizer.warmup()
        except Exception as exc:  # pragma: no cover - best effort
            logger.warning("Voice warmup failed for %s: %s", settings.tts_voice, exc)
            log_event("tts.warm.failure", voice=settings.tts_voice, error=str(exc))
        try:
            speech_recognizer.warmup()
        except Exception as exc:  # pragma: no cover - best effort
            logger.warning("Speech warmup failed for %s: %s", settings.stt_model, exc)
            log_event("stt.warm.failure", model=settings.stt_model, error=str(exc))
        warm_model_name = settings.voice_llm_model or settings.llm_model
        warm_num_ctx = settings.llm_voice_num_ctx if warm_model_name == settings.voice_llm_model else settings.llm_num_ctx
        try:
            time.sleep(1.5)
            ollama_runtime.warm_model(warm_model_name, num_ctx=min(warm_num_ctx, 512))
        except Exception as exc:  # pragma: no cover - best effort
            logger.warning("Primary model warmup failed for %s: %s", warm_model_name, exc)
            log_event("ollama.warm.failure", model=warm_model_name, error=str(exc)[:300])
        logger.info("Background warmup complete")
        log_event("startup.warmup", ok=True)
    except Exception as exc:  # pragma: no cover - best effort
        logger.exception("Background warmup failed: %s", exc)
        log_event("startup.warmup", ok=False, error=str(exc))


@app.on_event("startup")
def on_startup() -> None:
    logger.info("Starting %s", settings.app_name)
    logger.info(
        "Runtime config: ollama_timeout_seconds=%s max_tts_chars=%s llm_model=%s voice_llm_model=%s fallback_model=%s llm_ctx=%s voice_ctx=%s voice_num_predict=%s voice_stream_read_timeout=%s stt_device=%s tts_speed=%s",
        OLLAMA_TIMEOUT_SECONDS,
        settings.max_tts_chars,
        settings.llm_model,
        settings.voice_llm_model,
        settings.fallback_llm_model,
        settings.llm_num_ctx,
        settings.llm_voice_num_ctx,
        settings.llm_voice_num_predict,
        settings.voice_stream_read_timeout_seconds,
        settings.stt_device,
        settings.tts_speed,
    )
    log_event(
        "startup",
        settings=asdict(settings),
        data_root=str(RUNTIME_DIR),
        vrm_model_exists=VRM_MODEL_FILE.exists(),
    )
    threading.Thread(target=background_warmup, daemon=True).start()


@app.middleware("http")
async def request_logging_middleware(request: Request, call_next):
    request_id = uuid.uuid4().hex[:12]
    request.state.request_id = request_id
    started = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception as exc:
        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        logger.exception("Unhandled request error id=%s path=%s", request_id, request.url.path)
        log_event(
            "http.request",
            request_id=request_id,
            method=request.method,
            path=request.url.path,
            status=500,
            duration_ms=duration_ms,
            error=str(exc),
        )
        raise
    duration_ms = round((time.perf_counter() - started) * 1000, 1)
    response.headers["X-Request-ID"] = request_id
    logger.info(
        "request id=%s method=%s path=%s status=%s duration_ms=%s",
        request_id,
        request.method,
        request.url.path,
        response.status_code,
        duration_ms,
    )
    log_event(
        "http.request",
        request_id=request_id,
        method=request.method,
        path=request.url.path,
        status=response.status_code,
        duration_ms=duration_ms,
    )
    return response


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    request_id = getattr(request.state, "request_id", "unknown")
    logger.exception("Fatal route error id=%s path=%s", request_id, request.url.path)
    return JSONResponse(
        status_code=500,
        content={"detail": str(exc), "request_id": request_id, "trace": traceback.format_exc(limit=4)},
    )


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-store, max-age=0"})


@app.get("/favicon.ico")
def favicon() -> FileResponse:
    return FileResponse(FAVICON_FILE, media_type="image/svg+xml")


@app.get("/healthz")
def healthz() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/status")
def status() -> dict[str, Any]:
    ollama_ready = ollama_runtime.is_ready()
    installed_models: list[str] = []
    if ollama_ready:
        try:
            installed_models = ollama_runtime.list_models()
        except Exception as exc:
            logger.warning("Failed to read installed models: %s", exc)
    memory = system_memory_snapshot()
    selected_tts_voice = normalize_tts_voice_name(settings.tts_voice)
    return {
        "app_name": settings.app_name,
        "assistant_name": ASSISTANT_ALIAS,
        "llm_model": settings.llm_model,
        "voice_llm_model": settings.voice_llm_model,
        "fallback_llm_model": settings.fallback_llm_model,
        "llm_num_ctx": settings.llm_num_ctx,
        "llm_voice_num_ctx": settings.llm_voice_num_ctx,
        "llm_enable_thinking": settings.llm_enable_thinking,
        "llm_voice_enable_thinking": settings.llm_voice_enable_thinking,
        "stt_model": settings.stt_model,
        "stt_device": speech_recognizer._runtime_device or settings.stt_device,
        "stt_compute_type": speech_recognizer._runtime_compute_type or settings.stt_compute_type,
        "tts_voice": selected_tts_voice,
        "available_tts_voices": available_tts_voices(),
        "ollama_ready": ollama_ready,
        "installed_models": available_chat_models(installed_models),
        "data_root": str(RUNTIME_DIR),
        "server_log": str(SERVER_LOG_FILE),
        "event_log": str(EVENT_LOG_FILE),
        "client_log": str(CLIENT_LOG_FILE),
        "canvas_snapshot": str(CANVAS_SNAPSHOT_FILE),
        "vrm_model": str(VRM_MODEL_FILE),
        "vrm_model_name": VRM_MODEL_FILE.name,
        "vrm_model_display_name": ASSISTANT_ALIAS,
        "vrm_model_url": static_url_for(VRM_MODEL_FILE),
        "system_memory": memory,
        "uptime_seconds": round(time.time() - START_TIME, 1),
    }


@app.get("/api/logs/recent")
def recent_logs(limit: int = Query(default=80, ge=10, le=300)) -> dict[str, Any]:
    return {
        "server": tail_lines(SERVER_LOG_FILE, limit),
        "events": tail_lines(EVENT_LOG_FILE, limit),
        "client": tail_lines(CLIENT_LOG_FILE, limit),
    }


@app.post("/api/logs/client")
def ingest_client_logs(request: ClientLogRequest) -> dict[str, int]:
    count = 0
    for entry in request.entries:
        payload = entry.model_dump()
        payload["ingested_ts"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        write_jsonl(CLIENT_LOG_FILE, payload)
        count += 1
    logger.info("Ingested %s browser log entries", count)
    return {"ingested": count}


@app.post("/api/debug/canvas")
async def ingest_canvas_snapshot(request: Request) -> dict[str, str | int]:
    blob = await request.body()
    if not blob:
        raise HTTPException(status_code=400, detail="Canvas snapshot body was empty.")
    if len(blob) > 12 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Canvas snapshot is unexpectedly large.")
    CANVAS_SNAPSHOT_FILE.write_bytes(blob)
    logger.info("Saved canvas snapshot bytes=%s", len(blob))
    log_event("canvas.snapshot", bytes=len(blob), path=str(CANVAS_SNAPSHOT_FILE))
    return {"saved": str(CANVAS_SNAPSHOT_FILE), "bytes": len(blob)}


def get_installed_models_for_chat() -> list[str]:
    try:
        return ollama_runtime.list_models()
    except Exception as exc:
        logger.warning("Failed to list models for chat ladder: %s", exc)
        return []


def resolve_requested_model(requested_model: str | None, *, voice_reply: bool) -> str:
    requested = (requested_model or "").strip()
    if voice_reply and (not requested or requested == settings.llm_model):
        return settings.voice_llm_model or settings.fallback_llm_model or settings.llm_model
    return requested or settings.llm_model


def conflicting_models_for_attempt(model_name: str, *, voice_reply: bool) -> list[str]:
    normalized = (model_name or "").strip()
    if normalized == settings.llm_model and settings.voice_llm_model and settings.voice_llm_model != normalized:
        return [settings.voice_llm_model]
    if normalized == settings.voice_llm_model and settings.llm_model and settings.llm_model != normalized:
        return [settings.llm_model]
    return []


def build_chat_attempts(requested_model: str, installed_models: list[str], *, voice_reply: bool) -> list[tuple[str, int, str]]:
    base_ctx = max(256, settings.llm_voice_num_ctx if voice_reply else settings.llm_num_ctx)
    reduced_ctx = max(256, min(settings.llm_retry_num_ctx, base_ctx))
    available = set(installed_models)
    primary_model = settings.voice_llm_model if voice_reply else settings.llm_model
    candidate_models = unique_strings(
        [
            requested_model,
            primary_model,
            settings.fallback_llm_model,
            LIGHTWEIGHT_FALLBACK_MODEL,
            *PREFERRED_CHAT_MODEL_ORDER,
            *installed_models,
        ]
    )
    if available:
        candidate_models = [model for model in candidate_models if model in available]
    if requested_model and requested_model not in candidate_models:
        candidate_models.insert(0, requested_model)

    attempts: list[tuple[str, int, str]] = []
    for index, candidate in enumerate(candidate_models):
        candidate_ctx = min(base_ctx, 1024) if candidate == LIGHTWEIGHT_FALLBACK_MODEL else base_ctx
        attempts.append((candidate, candidate_ctx, "primary" if index == 0 else "fallback"))
        if candidate == requested_model and reduced_ctx < candidate_ctx:
            attempts.append((candidate, reduced_ctx, "primary_reduced_ctx" if index == 0 else "fallback_reduced_ctx"))
    if len(attempts) <= 1 and requested_model and reduced_ctx < base_ctx:
        attempts.append((requested_model, reduced_ctx, "primary_reduced_ctx"))

    deduped: list[tuple[str, int, str]] = []
    seen: set[tuple[str, int]] = set()
    for model_name, num_ctx, reason in attempts:
        key = (model_name, num_ctx)
        if not model_name or key in seen:
            continue
        seen.add(key)
        deduped.append((model_name, num_ctx, reason))
    return deduped


def chat_with_ladder(requested_model: str, history: list[dict[str, str]], message: str, *, voice_reply: bool = False) -> tuple[str, str]:
    installed_models = get_installed_models_for_chat()
    attempts = build_chat_attempts(requested_model, installed_models, voice_reply=voice_reply)
    if not attempts:
        attempts = [(requested_model, max(256, settings.llm_voice_num_ctx if voice_reply else settings.llm_num_ctx), "primary")]

    failures: list[str] = []
    first_model = attempts[0][0]
    memory = system_memory_snapshot()
    prepared_swaps: set[tuple[str, str]] = set()

    for model_name, num_ctx, reason in attempts:
        skip_reason = should_skip_chat_attempt(model_name, memory)
        if skip_reason:
            failures.append(f"{model_name}@ctx{num_ctx}: {skip_reason}")
            logger.warning(skip_reason)
            log_event(
                "ollama.chat.skipped",
                model=model_name,
                num_ctx=num_ctx,
                reason="memory_preflight",
                detail=skip_reason,
                memory=memory,
            )
            continue
        for conflict_model in conflicting_models_for_attempt(model_name, voice_reply=voice_reply):
            swap_key = (model_name, conflict_model)
            if swap_key in prepared_swaps:
                continue
            try:
                ollama_runtime.unload_model(conflict_model)
                prepared_swaps.add(swap_key)
            except Exception as exc:
                logger.warning("Model unload failed before chat attempt target=%s conflict=%s error=%s", model_name, conflict_model, exc)
                log_event("ollama.unload.failure", target_model=model_name, conflict_model=conflict_model, error=str(exc)[:300])
        logger.info(
            "Chat attempt model=%s num_ctx=%s reason=%s prompt_chars=%s history=%s memory=%s",
            model_name,
            num_ctx,
            reason,
            len(message),
            len(history),
            memory or {},
        )
        try:
            reply = ollama_runtime.chat(
                model_name,
                history,
                message,
                num_ctx=num_ctx,
                voice_reply=voice_reply,
                keep_alive=keep_alive_for_chat_model(model_name, reason=reason, voice_reply=voice_reply),
            )
            if not reply:
                raise RuntimeError("Model returned an empty reply.")
            if model_name != first_model or reason != "primary":
                log_event(
                    "ollama.fallback",
                    from_model=first_model,
                    to_model=model_name,
                    reason=reason,
                    num_ctx=num_ctx,
                    memory=memory,
                )
            return reply, model_name
        except Exception as exc:
            detail = extract_ollama_error_text(exc)
            failure_kind = "memory" if is_ollama_memory_error(detail) else type(exc).__name__
            failures.append(f"{model_name}@ctx{num_ctx}: {detail}")
            logger.warning(
                "Chat attempt failed model=%s num_ctx=%s failure=%s detail=%s",
                model_name,
                num_ctx,
                failure_kind,
                detail,
            )
            log_event(
                "ollama.chat.failure",
                model=model_name,
                num_ctx=num_ctx,
                failure=failure_kind,
                detail=detail[:300],
                memory=memory,
            )

    summary = " | ".join(failures[-4:]) if failures else "Unknown chat failure."
    raise HTTPException(status_code=502, detail=summary[:700])


@app.post("/api/chat")
def chat(request: ChatRequest) -> dict[str, str]:
    model_name = resolve_requested_model(request.model, voice_reply=request.voice_reply)
    history = [item.model_dump() for item in request.history]
    logger.info(
        "Chat request model=%s prompt_chars=%s history=%s voice_reply=%s",
        model_name,
        len(request.message),
        len(history),
        request.voice_reply,
    )
    try:
        reply, active_model = chat_with_ladder(model_name, history, request.message, voice_reply=request.voice_reply)
        return {"reply": reply, "mood": detect_mood(reply), "model": active_model}
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Chat failure: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/chat_stream")
def chat_stream(request: ChatRequest) -> StreamingResponse:
    requested_model = resolve_requested_model(request.model, voice_reply=request.voice_reply)
    history = [item.model_dump() for item in request.history]
    attempts = build_chat_attempts(requested_model, get_installed_models_for_chat(), voice_reply=request.voice_reply) or [
        (requested_model, settings.llm_voice_num_ctx if request.voice_reply else settings.llm_num_ctx, "primary")
    ]
    memory = system_memory_snapshot()

    logger.info(
        "Chat stream request model=%s prompt_chars=%s history=%s voice_reply=%s attempts=%s",
        requested_model,
        len(request.message),
        len(history),
        request.voice_reply,
        [(model_name, ctx, reason) for model_name, ctx, reason in attempts],
    )

    def event_stream():
        failures: list[str] = []
        first_model = attempts[0][0]
        prepared_swaps: set[tuple[str, str]] = set()
        for candidate_model, candidate_ctx, reason in attempts:
            skip_reason = should_skip_chat_attempt(candidate_model, memory)
            if skip_reason:
                failures.append(f"{candidate_model}@ctx{candidate_ctx}: {skip_reason}")
                log_event(
                    "ollama.chat_stream.skipped",
                    model=candidate_model,
                    num_ctx=candidate_ctx,
                    reason="memory_preflight",
                    detail=skip_reason,
                    memory=memory,
                )
                continue
            for conflict_model in conflicting_models_for_attempt(candidate_model, voice_reply=request.voice_reply):
                swap_key = (candidate_model, conflict_model)
                if swap_key in prepared_swaps:
                    continue
                try:
                    ollama_runtime.unload_model(conflict_model)
                    prepared_swaps.add(swap_key)
                except Exception as exc:
                    logger.warning("Model unload failed before chat stream attempt target=%s conflict=%s error=%s", candidate_model, conflict_model, exc)
                    log_event("ollama.unload.failure", target_model=candidate_model, conflict_model=conflict_model, error=str(exc)[:300])
            emitted_delta = False
            try:
                for event in ollama_runtime.chat_stream(
                    candidate_model,
                    history,
                    request.message,
                    num_ctx=candidate_ctx,
                    voice_reply=request.voice_reply,
                    keep_alive=keep_alive_for_chat_model(candidate_model, reason=reason, voice_reply=request.voice_reply),
                ):
                    if event.get("type") == "delta":
                        emitted_delta = True
                    if event.get("type") == "done" and candidate_model != requested_model:
                        event = dict(event)
                        event["model"] = candidate_model
                    yield json.dumps(event, ensure_ascii=False) + "\n"
                if candidate_model != first_model or reason != "primary":
                    log_event(
                        "ollama.stream.fallback",
                        from_model=first_model,
                        to_model=candidate_model,
                        reason=reason,
                        num_ctx=candidate_ctx,
                        memory=memory,
                    )
                return
            except Exception as exc:
                detail = extract_ollama_error_text(exc)
                failures.append(f"{candidate_model}@ctx{candidate_ctx}: {detail}")
                logger.warning(
                    "Chat stream attempt failed model=%s num_ctx=%s reason=%s emitted_delta=%s detail=%s",
                    candidate_model,
                    candidate_ctx,
                    reason,
                    emitted_delta,
                    detail,
                )
                log_event(
                    "ollama.chat_stream.attempt.failure",
                    model=candidate_model,
                    num_ctx=candidate_ctx,
                    reason=reason,
                    emitted_delta=emitted_delta,
                    detail=detail[:300],
                    memory=memory,
                )
                if emitted_delta:
                    yield json.dumps({"type": "error", "detail": detail[:700]}, ensure_ascii=False) + "\n"
                    return
        summary = " | ".join(failures[-4:]) if failures else "Unknown streaming chat failure."
        logger.error("Chat stream failed: %s", summary)
        log_event("ollama.chat_stream.failure", model=requested_model, detail=summary[:300])
        yield json.dumps({"type": "error", "detail": summary[:700]}, ensure_ascii=False) + "\n"

    return StreamingResponse(event_stream(), media_type="application/x-ndjson")


@app.post("/api/transcribe")
async def transcribe(audio: UploadFile = File(...)) -> dict[str, str]:
    try:
        blob = await audio.read()
        logger.info("Transcribe request filename=%s content_type=%s bytes=%s", audio.filename, audio.content_type, len(blob))
        text = speech_recognizer.transcribe(blob)
        return {"text": text}
    except Exception as exc:
        logger.exception("Transcription failure: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/speak")
def speak(request: SpeakRequest) -> Response:
    try:
        logger.info("Speak request voice=%s chars=%s", normalize_tts_voice_name(request.voice or settings.tts_voice), len(request.text))
        wav_bytes = voice_synthesizer.synthesize(request.text, request.voice)
        return Response(content=wav_bytes, media_type="audio/wav")
    except Exception as exc:
        logger.exception("Speech synthesis failure: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


if __name__ == "__main__":
    uvicorn.run("app:app", host=settings.host, port=settings.port, reload=False, access_log=False, log_config=None)

