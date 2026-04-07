# Third-Party Notices

This project combines original glue code with third-party models, packages, browser libraries, and avatar assets.

## Code license for this repository

The original code and docs in this repository are released under **The Unlicense**. That does **not** relicense third-party assets, vendored libraries, downloaded models, or runtime dependencies. Those remain under their own upstream terms.

Third-party assets, vendored libraries, and runtime-downloaded dependencies remain under their own upstream licenses or terms.

## Included rig assets

### VRoid sample rigs
- `static/models/avatar_sample_c.vrm`
- `static/models/avatar_sample_a.vrm`
- Source family: official VRoid sample models
- Official info: [VRoid sample model help](https://vroid.pixiv.help/hc/en-us/articles/4402394424089-VRoidPreset-A-Z)

These rig assets are not original to this repository and remain subject to their own upstream terms.

## Downloaded at setup/runtime, not stored in git

### LLMs via Ollama
- `qwen3:1.7b`
- `qwen3:4b`
- Model library: [Ollama Qwen3](https://ollama.com/library/qwen3)

### Speech-to-text
- `faster-whisper`
- Upstream: [SYSTRAN/faster-whisper](https://github.com/SYSTRAN/faster-whisper)

### Text-to-speech
- `piper-tts`
- Upstream: [OHF-Voice/piper1-gpl](https://github.com/OHF-Voice/piper1-gpl)
- Voice download source used by the setup/runtime helper: [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices)
- Important note: the Piper TTS runtime is an upstream dependency with its own license terms, which may impose obligations distinct from this repository's Unlicense dedication.

## Vendored browser libraries

### Three.js
- Source: [mrdoob/three.js](https://github.com/mrdoob/three.js)
- License: MIT

### three-vrm
- Source: [pixiv/three-vrm](https://github.com/pixiv/three-vrm)
- License: MIT

## Notes

- Runtime logs, caches, model downloads, and local conversation artifacts are intentionally excluded from version control.
- Upstream assets and models may use licenses or terms different from this repository's code license.
