from __future__ import annotations

from app import CURRENT_MODEL_STACK, ollama_runtime, settings, speech_recognizer, voice_synthesizer


def main() -> int:
    print("Starting Ollama...")
    ollama_runtime.ensure_service()

    model_order = []
    for model_name in (settings.llm_model, settings.voice_llm_model, settings.fallback_llm_model, *CURRENT_MODEL_STACK):
        normalized = (model_name or "").strip()
        if normalized and normalized not in model_order:
            model_order.append(normalized)

    for model_name in model_order:
        print(f"Ensuring local LLM model: {model_name}")
        ollama_runtime.ensure_model(model_name)

    print(f"Downloading speech-to-text model: {settings.stt_model}")
    speech_recognizer.warmup()

    print(f"Downloading TTS voice stack: {settings.tts_voice}")
    voice_synthesizer.warmup()

    print("Bootstrap complete.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
