# Itachi Uchiha Local VTuber

![Itachi Uchiha Local VTuber screenshot](docs/app-screenshot.png)

A fully local Windows VTuber chat app tuned for a **GTX 1060 6GB** class machine. The current release keeps only the active low-latency stack and strips out old experiments.

## Current stack

- **Brain (default):** `qwen3:1.7b`
- **Brain (optional higher-intelligence mode):** `qwen3:4b`
- **Speech-to-text:** `faster-whisper` with `tiny.en`
- **Text-to-speech:** `piper:en_US-lessac-high`
- **Avatar rig:** `avatar_sample_c.vrm` with `avatar_sample_a.vrm` as fallback
- **UI/runtime:** FastAPI + browser UI + local VRM rendering

The app is optimized for smooth local conversation first. `qwen3:1.7b` is the default because it is the best latency / usefulness tradeoff on a 1060. `qwen3:4b` remains available in the UI when you want a stronger answer and can tolerate more delay.

## Overall description

I just wanted to bring a character to life locally on my GTX 1060.

This whole thing was built with OpenAI Codex. I am not presenting myself as some grand expert here; I mostly wanted to see whether a fully local character companion could be made real, responsive, and usable on modest hardware.

## Q&A

**Does it look like Itachi?**  
It is close enough for a free model. I would use a more accurate Itachi-style model if one existed and could be used cleanly.

**Does it sound like Itachi?**  
No. The current voice is a low-latency local compromise. I know it is not character-accurate, but it stays responsive on a GTX 1060.

**What was the real goal?**  
To bring a character to life locally on my own machine, without cloud dependency, and get the experience working smoothly enough to actually use.

**Who built this?**  
I did, with OpenAI Codex, while very much figuring it out as I went.

## Files required to run the app

### Core application
- `app.py`
- `bootstrap_models.py`
- `requirements.txt`

### Setup and launch
- `setup_local_vtuber.bat`
- `launch_local_vtuber.bat`
- `start_server_only.bat`

### Frontend
- `static\index.html`
- `static\app.js`
- `static\styles.css`
- `static\favicon.svg`

### Browser-side vendor assets
- `static\vendor\three\three.core.js`
- `static\vendor\three\three.module.js`
- `static\vendor\three\loaders\GLTFLoader.js`
- `static\vendor\three\utils\BufferGeometryUtils.js`
- `static\vendor\vrm\three-vrm.module.min.js`

### Rig assets
- `static\models\avatar_sample_c.vrm`
- `static\models\avatar_sample_a.vrm`

## What is intentionally *not* in this repo

- runtime logs
- local chat history or browser diagnostics
- Whisper caches
- Piper voice caches
- Ollama model storage
- ad hoc screenshots and debug captures
- Python bytecode

All runtime state lives under `runtime\` by default and is ignored by git.

## Setup

From this folder:

```bat
setup_local_vtuber.bat
```

This creates a local virtual environment, installs Python dependencies, ensures the current Qwen models are available in Ollama, warms `tiny.en`, and downloads the Piper voice assets if they are missing.

## Launch

Detached launcher:

```bat
launch_local_vtuber.bat
```

Foreground server with visible console output:

```bat
start_server_only.bat
```

Then open [http://127.0.0.1:7878](http://127.0.0.1:7878).

## Publication notes

This public release is intentionally narrowed to the current 1060-tuned stack:

- Qwen 1.7B and Qwen 4B only
- Whisper `tiny.en`
- Piper male voice path only
- current VRoid sample rigs only

## License

The original code and docs in this repository are released under **The Unlicense**. Third-party assets, vendored libraries, models, and runtime dependencies remain under their own upstream terms. See `THIRD_PARTY_NOTICES.md` for the important caveats.

For third-party licensing and model/source attributions, see `THIRD_PARTY_NOTICES.md`.
