import * as THREE from "three";
import { GLTFLoader } from "/static/vendor/three/loaders/GLTFLoader.js";
import { VRMLoaderPlugin, VRMUtils } from "/static/vendor/vrm/three-vrm.module.min.js";

const RECORDING_LIMIT_MS = 8000;
const MIN_RECORDING_MS = 800;
const MIN_SPEECH_HOLD_MS = 900;
const BASE_SILENCE_AUTOSTOP_MS = 1050;
const MEDIUM_UTTERANCE_SILENCE_AUTOSTOP_MS = 1200;
const SHORT_UTTERANCE_SILENCE_AUTOSTOP_MS = 1350;
const MIC_VOICE_GATE = 0.028;
const VOICE_LOOP_REARM_MS = 220;
const STREAM_CHUNK_MIN_CHARS = 90;
const STREAM_CHUNK_TARGET_CHARS = 170;
const STREAM_CHAT_TIMEOUT_MS = 90000;
const FEMALE_VOICE_HINTS = ["zira", "jenny", "aria", "ava", "emma", "susan", "sara", "sarah", "michelle", "libby", "sonia", "female", "girl", "woman"];
const RIG_FALLBACK_URL = "/static/models/avatar_sample_c.vrm";
const NINJA_RIG_PATTERN = /avatar_sample_c\.vrm/i;
const EXPRESSION_ALIASES = {
  aa: ["aa", "a"],
  oh: ["oh", "o"],
  ee: ["ee", "e", "i"],
  happy: ["happy", "joy", "fun"],
  relaxed: ["relaxed"],
  angry: ["angry"],
  lookLeft: ["lookLeft", "lookleft"],
  lookRight: ["lookRight", "lookright"],
  lookUp: ["lookUp", "lookup"],
  lookDown: ["lookDown", "lookdown"],
};
const query = new URLSearchParams(window.location.search);
const FORCE_SAFE_RIG_MATERIALS = query.get("safeRig") === "1" || query.get("nativeRig") === "0";
const DEBUG_CANVAS_CAPTURE = query.get("debugCanvas") === "1";

const state = {
  history: [],
  speechEnabled: true,
  selectedMicId: "",
  selectedMicLabel: "",
  availableMics: [],
  isRecording: false,
  isSending: false,
  mediaRecorder: null,
  mediaChunks: [],
  micStream: null,
  inputAnalyser: null,
  inputData: null,
  outputAnalyser: null,
  outputData: null,
  audioContext: null,
  currentSource: null,
  currentPlaybackDone: null,
  currentSourceNodes: [],
  recordingTimer: null,
  silenceMonitor: null,
  recordingStartedAt: 0,
  lastVoiceAt: 0,
  speechDetectedAt: 0,
  hasDetectedSpeech: false,
  recordingCancelRequested: false,
  voiceLoopEnabled: false,
  voiceLoopRearmTimer: null,
  browserVoice: null,
  browserSpeaking: false,
  currentBrowserSpeechDone: null,
  preferredModel: "",
  voiceModel: "",
  lastAssistantReply: "",
  mouthTarget: 0,
  mouthCurrent: 0,
  mood: "neutral",
  sessionId: typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `session-${Date.now()}`,
  assistantName: "Itachi Uchiha",
  pendingLogs: [],
  logFlushTimer: null,
  backendLogs: [],
  localLogLines: [],
  renderer: null,
  scene: null,
  camera: null,
  clock: null,
  vrm: null,
  rigUrl: RIG_FALLBACK_URL,
  loadedRigUrl: "",
  availableExpressions: [],
  forceSafeRigMaterials: FORCE_SAFE_RIG_MATERIALS,
  lastRigFraming: null,
  rigSettleTimers: [],
  floorMesh: null,
  lookTarget: null,
  lookBaseY: 0.65,
  vrmBaseY: 0,
  vrmBaseRotationY: 0,
  rigMotionBase: {},
  rigPoseWarningAt: 0,
  gestureBlend: 0,
  pointer: { x: 0, y: 0 },
  blink: { nextAt: performance.now() + 2500, start: 0, active: false },
  micVolume: 0,
  micPeak: 0,
};

const dom = {
  avatarCanvas: document.getElementById("avatarCanvas"),
  stage: document.getElementById("stage"),
  messages: document.getElementById("messages"),
  appTitle: document.getElementById("appTitle"),
  textInput: document.getElementById("textInput"),
  composer: document.getElementById("composer"),
  micButton: document.getElementById("micButton"),
  sendButton: document.getElementById("sendButton"),
  micSelect: document.getElementById("micSelect"),
  voiceToggle: document.getElementById("voiceToggle"),
  modelSelect: document.getElementById("modelSelect"),
  voiceSelect: document.getElementById("voiceSelect"),
  runtimePill: document.getElementById("runtimePill"),
  avatarPill: document.getElementById("avatarPill"),
  brainModel: document.getElementById("brainModel"),
  earsModel: document.getElementById("earsModel"),
  voiceModel: document.getElementById("voiceModel"),
  rigName: document.getElementById("rigName"),
  activityLabel: document.getElementById("activityLabel"),
  micState: document.getElementById("micState"),
  template: document.getElementById("messageTemplate"),
  diagnosticLog: document.getElementById("diagnosticLog"),
  refreshStatusButton: document.getElementById("refreshStatusButton"),
  refreshLogsButton: document.getElementById("refreshLogsButton"),
  copyLogsButton: document.getElementById("copyLogsButton"),
};

function pushDiagnosticLine(line) {
  const stamped = `[${new Date().toLocaleTimeString()}] ${line}`;
  state.localLogLines.push(stamped);
  state.localLogLines = state.localLogLines.slice(-80);
  renderDiagnostics();
}

function log(level, event, details = {}, message = "") {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    message,
    details,
    session_id: state.sessionId,
  };
  pushDiagnosticLine(`${level.toUpperCase()} ${event}${message ? `: ${message}` : ""}`);
  state.pendingLogs.push(entry);
  if (!state.logFlushTimer) {
    state.logFlushTimer = window.setTimeout(flushClientLogs, 800);
  }
}

async function flushClientLogs() {
  const entries = state.pendingLogs.splice(0, 30);
  window.clearTimeout(state.logFlushTimer);
  state.logFlushTimer = null;
  if (!entries.length) {
    return;
  }
  try {
    await fetch("/api/logs/client", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries }),
    });
  } catch {
    state.pendingLogs.unshift(...entries);
  }
}

function renderDiagnostics() {
  const combined = [];
  combined.push("Frontend");
  combined.push(...state.localLogLines.slice(-25));
  if (state.backendLogs.length) {
    combined.push("");
    combined.push("Backend");
    combined.push(...state.backendLogs.slice(-30));
  }
  dom.diagnosticLog.textContent = combined.join("\n");
  dom.diagnosticLog.scrollTop = dom.diagnosticLog.scrollHeight;
}

async function refreshBackendLogs() {
  try {
    const response = await fetch("/api/logs/recent?limit=40");
    const payload = await response.json();
    state.backendLogs = [
      ...payload.server.map((line) => `SERVER ${line}`),
      ...payload.events.map((line) => `EVENT ${line}`),
      ...payload.client.map((line) => `CLIENT ${line}`),
    ];
    renderDiagnostics();
  } catch (error) {
    log("error", "logs.refresh.failed", { error: String(error) });
  }
}

function addMessage(role, content) {
  const node = dom.template.content.firstElementChild.cloneNode(true);
  const body = node.querySelector(".message-body");
  node.classList.add(role);
  node.querySelector(".message-role").textContent = role === "assistant" ? state.assistantName : "You";
  body.textContent = content;
  dom.messages.appendChild(node);
  scrollMessagesToLatest();
  const entry = { role, content };
  state.history.push(entry);
  state.history = state.history.slice(-20);
  return { node, body, entry };
}

function updateMessage(handle, content) {
  if (!handle?.body || !handle?.entry) {
    return;
  }
  handle.body.textContent = content;
  handle.entry.content = content;
  scrollMessagesToLatest();
}

function scrollMessagesToLatest() {
  if (!dom.messages) {
    return;
  }
  dom.messages.scrollTop = dom.messages.scrollHeight;
  window.requestAnimationFrame(() => {
    dom.messages.scrollTop = dom.messages.scrollHeight;
  });
}

function currentMicLabel() {
  return state.selectedMicLabel || "Default / auto";
}

function currentSilenceAutostopMs(now = performance.now()) {
  const utteranceAge = Math.max(0, now - state.recordingStartedAt);
  let threshold = BASE_SILENCE_AUTOSTOP_MS;
  if (utteranceAge < 2200) {
    threshold = SHORT_UTTERANCE_SILENCE_AUTOSTOP_MS;
  } else if (utteranceAge < 4200) {
    threshold = MEDIUM_UTTERANCE_SILENCE_AUTOSTOP_MS;
  }
  if (state.micPeak > 0 && state.micPeak < 0.05) {
    threshold += 120;
  }
  return threshold;
}

function clearRecordingTimer() {
  if (state.recordingTimer) {
    window.clearTimeout(state.recordingTimer);
    state.recordingTimer = null;
  }
  if (state.silenceMonitor) {
    window.clearInterval(state.silenceMonitor);
    state.silenceMonitor = null;
  }
}

function resetRecorder(reason = "manual_reset") {
  if (state.isRecording) {
    return;
  }
  clearRecordingTimer();
  clearVoiceLoopRearmTimer();
  if (state.micStream) {
    state.micStream.getTracks().forEach((track) => track.stop());
  }
  state.mediaRecorder = null;
  state.micStream = null;
  state.mediaChunks = [];
  state.inputAnalyser = null;
  state.inputData = null;
  state.recordingStartedAt = 0;
  state.lastVoiceAt = 0;
  state.speechDetectedAt = 0;
  state.hasDetectedSpeech = false;
  log("info", "mic.reset", { reason });
}

async function refreshMicDevices(autoSelectSingle = true) {
  const devices = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) || [];
  const microphones = devices.filter((item) => item.kind === "audioinput");
  state.availableMics = microphones.map((item) => ({
    deviceId: item.deviceId,
    label: item.label || "Hidden until permission is granted",
  }));

  if (state.selectedMicId && !microphones.some((item) => item.deviceId === state.selectedMicId)) {
    state.selectedMicId = "";
    state.selectedMicLabel = "";
  }
  if (autoSelectSingle && !state.selectedMicId && microphones.length === 1) {
    state.selectedMicId = microphones[0].deviceId;
    state.selectedMicLabel = microphones[0].label || "Detected microphone";
    log("info", "mic.autoselected", { label: state.selectedMicLabel });
  }

  dom.micSelect.innerHTML = "";
  const autoOption = document.createElement("option");
  autoOption.value = "";
  autoOption.textContent = "Default / auto";
  dom.micSelect.appendChild(autoOption);

  microphones.forEach((item, index) => {
    const option = document.createElement("option");
    option.value = item.deviceId;
    option.textContent = item.label || `Audio input ${index + 1}`;
    dom.micSelect.appendChild(option);
  });

  dom.micSelect.value = state.selectedMicId;
  if (state.selectedMicId) {
    const selected = microphones.find((item) => item.deviceId === state.selectedMicId);
    state.selectedMicLabel = selected?.label || state.selectedMicLabel;
  }
  log("info", "mic.devices", {
    micCount: microphones.length,
    selected: currentMicLabel(),
    labels: microphones.map((item, index) => item.label || `Audio input ${index + 1}`),
  });
  return microphones;
}

function setBusy(busy) {
  state.isSending = busy;
  dom.sendButton.classList.toggle("busy", busy);
  dom.sendButton.disabled = busy;
  dom.micButton.disabled = false;
  dom.micSelect.disabled = busy || state.isRecording || state.voiceLoopEnabled;
}

function setRuntimeState(text, live = false) {
  dom.runtimePill.textContent = text;
  dom.runtimePill.classList.toggle("live", live);
}

function setAvatarState(text, live = false) {
  dom.avatarPill.textContent = text;
  dom.avatarPill.classList.toggle("live", live);
  dom.activityLabel.textContent = text;
}

function setMicState(text) {
  dom.micState.textContent = text;
}

function updateTalkButton() {
  dom.micButton.textContent = state.voiceLoopEnabled ? "Stop talk" : "Start talk";
  dom.micButton.classList.toggle("on", state.voiceLoopEnabled);
}

function clearVoiceLoopRearmTimer() {
  if (state.voiceLoopRearmTimer) {
    window.clearTimeout(state.voiceLoopRearmTimer);
    state.voiceLoopRearmTimer = null;
  }
}

function scheduleVoiceLoopRearm(reason, delayMs = VOICE_LOOP_REARM_MS) {
  if (!state.voiceLoopEnabled) {
    return;
  }
  clearVoiceLoopRearmTimer();
  state.voiceLoopRearmTimer = window.setTimeout(async () => {
    state.voiceLoopRearmTimer = null;
    try {
      await armVoiceLoop(reason);
    } catch (error) {
      log("error", "voice.loop.rearm.failed", { error: String(error), reason }, error.message || String(error));
    }
  }, delayMs);
  log("info", "voice.loop.rearm.scheduled", { reason, delayMs });
}

function setMood(mood) {
  state.mood = mood || "neutral";
}

function setMouth(level) {
  state.mouthTarget = Math.max(0, Math.min(1, level));
}

async function fetchJson(url, options = {}, label = url) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), options.timeoutMs || 180000);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.detail || `${label} failed`);
    }
    return data;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function fetchStatus() {
  const data = await fetchJson("/api/status", { timeoutMs: 10000 }, "status");
  setRuntimeState(data.ollama_ready ? "Local stack online" : "Starting local stack", data.ollama_ready);
  state.assistantName = data.assistant_name || state.assistantName;
  if (dom.appTitle) {
    dom.appTitle.textContent = state.assistantName;
  }
  document.title = data.app_name || state.assistantName;
  state.voiceModel = data.voice_llm_model || data.llm_model || state.voiceModel;
  updateSelectOptions(dom.modelSelect, data.installed_models, data.llm_model, state.preferredModel);
  if (Array.isArray(data.available_tts_voices) && data.available_tts_voices.length) {
    updateSelectOptions(dom.voiceSelect, data.available_tts_voices, data.tts_voice, dom.voiceSelect.value || data.tts_voice);
  } else {
    dom.voiceSelect.value = data.tts_voice;
  }
  renderBrainModelLabel();
  dom.earsModel.textContent = data.stt_model;
  dom.voiceModel.textContent = dom.voiceSelect.value || data.tts_voice;
  state.rigUrl = data.vrm_model_url || state.rigUrl || RIG_FALLBACK_URL;
  dom.rigName.textContent = data.vrm_model_display_name || data.vrm_model_name || data.vrm_model.split(/[\\/]/).pop();
  log("info", "status.loaded", data);
}

function updateSelectOptions(select, values, preferred, selected = "") {
  const orderedValues = [];
  const seen = new Set();
  for (const value of [preferred, ...(values || [])]) {
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    orderedValues.push(value);
  }
  select.innerHTML = "";
  orderedValues.forEach((value) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    select.appendChild(option);
  });
  select.value = seen.has(selected) ? selected : preferred;
}

function renderBrainModelLabel() {
  const textModel = dom.modelSelect?.value || state.preferredModel || "";
  if (state.voiceModel && textModel && state.voiceModel !== textModel) {
    dom.brainModel.textContent = `${textModel} / voice ${state.voiceModel}`;
    return;
  }
  dom.brainModel.textContent = textModel || state.voiceModel || "";
}

function renderWelcome() {
  dom.messages.innerHTML = "";
  scrollMessagesToLatest();
}

function sanitizeVoiceText(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*|__/g, "")
    .replace(/[*_]/g, "")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .trim();
}

function isMeaningfulTranscript(text) {
  const compact = String(text || "").replace(/[^A-Za-z0-9]+/g, "");
  return compact.length >= 2;
}

function peelSpeakableChunk(text, flush = false) {
  const pending = sanitizeVoiceText(text);
  if (!pending) {
    return { chunk: "", rest: "" };
  }

  const paragraphMatch = pending.match(/^([\s\S]{150,}?)(\n\n+)/);
  if (paragraphMatch) {
    return {
      chunk: paragraphMatch[1].trim(),
      rest: pending.slice(paragraphMatch[0].length),
    };
  }

  const boundaryPattern = /[.!?](?:["')\]]+)?(?:\s+|$)/g;
  let candidateEnd = -1;
  let match;
  while ((match = boundaryPattern.exec(pending)) !== null) {
    const end = match.index + match[0].length;
    if (end >= STREAM_CHUNK_MIN_CHARS && end <= STREAM_CHUNK_TARGET_CHARS) {
      candidateEnd = end;
      continue;
    }
    if (end > STREAM_CHUNK_TARGET_CHARS) {
      if (candidateEnd < 0 && flush) {
        candidateEnd = end;
      }
      break;
    }
  }

  if (candidateEnd > 0) {
    return {
      chunk: pending.slice(0, candidateEnd).trim(),
      rest: pending.slice(candidateEnd),
    };
  }

  if (flush) {
    return { chunk: pending.trim(), rest: "" };
  }

  return { chunk: "", rest: pending };
}

async function streamVoiceReply(payload, assistantHandle) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), STREAM_CHAT_TIMEOUT_MS);
  const streamStartedAt = performance.now();
  log("info", "chat.stream.start", { model: payload.model });
  try {
    const response = await fetch("/api/chat_stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.detail || "Streaming chat failed.");
    }
    if (!response.body) {
      throw new Error("Streaming response body is unavailable.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let accumulated = "";
    let displayReply = "";
    let speakBuffer = "";
    let finalModel = payload.model;
    let finalMood = "neutral";
    let speechQueue = Promise.resolve();
    let firstDeltaAt = 0;
    let textReleased = false;
    let pendingDisplay = "";

    const releaseBufferedText = () => {
      if (textReleased) {
        return;
      }
      textReleased = true;
      const visibleText = sanitizeVoiceText(pendingDisplay || accumulated || displayReply).trim();
      if (visibleText) {
        updateMessage(assistantHandle, visibleText);
        log("info", "chat.stream.display.synced", { chars: visibleText.length });
      }
    };

    const queueSpeechChunk = (chunk, reason) => {
      const cleanChunk = sanitizeVoiceText(chunk).trim();
      if (!cleanChunk) {
        return;
      }
      if (!state.speechEnabled) {
        if (!textReleased) {
          releaseBufferedText();
        }
        return;
      }
      log("info", "tts.chunk.queue", { chars: cleanChunk.length, reason });
      speechQueue = speechQueue.then(async () => {
        if (!state.speechEnabled) {
          if (!textReleased) {
            releaseBufferedText();
          }
          return;
        }
        await speakReply(cleanChunk, !textReleased ? {
          onStart: () => {
            if (!textReleased) {
              releaseBufferedText();
            }
          },
        } : {});
        if (textReleased && pendingDisplay) {
          updateMessage(assistantHandle, pendingDisplay);
        }
      });
    };

    const drainSpeakBuffer = (flush = false) => {
      while (true) {
        const { chunk, rest } = peelSpeakableChunk(speakBuffer, flush);
        speakBuffer = rest;
        if (!chunk) {
          break;
        }
        queueSpeechChunk(chunk, flush ? "stream_flush" : "stream_progress");
        if (!flush) {
          break;
        }
      }
    };

    const handleEvent = (event) => {
      if (!event || typeof event !== "object") {
        return;
      }
      if (event.type === "delta") {
        const delta = String(event.content || "");
        if (!delta) {
          return;
        }
        if (!firstDeltaAt) {
          firstDeltaAt = performance.now() - streamStartedAt;
          log("info", "chat.stream.first_delta", { ms: Math.round(firstDeltaAt) });
        }
        accumulated += delta;
        speakBuffer += delta;
        pendingDisplay = sanitizeVoiceText(accumulated).trim();
        if (!state.speechEnabled && !textReleased && pendingDisplay) {
          releaseBufferedText();
        }
        if (textReleased) {
          updateMessage(assistantHandle, pendingDisplay);
        }
        drainSpeakBuffer(false);
        return;
      }
      if (event.type === "done") {
        finalModel = event.model || finalModel;
        finalMood = event.mood || finalMood;
        accumulated = String(event.reply || accumulated || "").trim();
        displayReply = String(event.display_reply || accumulated).trim();
        pendingDisplay = sanitizeVoiceText(accumulated).trim() || displayReply || accumulated;
        if (displayReply && pendingDisplay && displayReply.length < pendingDisplay.length) {
          log("info", "chat.stream.fulltext.preferred", {
            visibleChars: pendingDisplay.length,
            spokenChars: displayReply.length,
          });
        }
        if (textReleased || !state.speechEnabled) {
          updateMessage(assistantHandle, pendingDisplay);
        }
        return;
      }
      if (event.type === "error") {
        throw new Error(event.detail || "Streaming chat failed.");
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) {
          handleEvent(JSON.parse(line));
        }
        newlineIndex = buffer.indexOf("\n");
      }
      if (done) {
        break;
      }
    }

    const tail = buffer.trim();
    if (tail) {
      handleEvent(JSON.parse(tail));
    }
    if (!accumulated.trim()) {
      throw new Error("Model returned an empty reply.");
    }
    drainSpeakBuffer(true);
    await speechQueue;
    if (!textReleased) {
      releaseBufferedText();
    }
    log("info", "chat.stream.done", {
      chars: (pendingDisplay || accumulated).length,
      model: finalModel,
      mood: finalMood,
    });
    return { reply: pendingDisplay || sanitizeVoiceText(accumulated).trim(), model: finalModel, mood: finalMood };
  } finally {
    window.clearTimeout(timeout);
  }
}

async function sendMessage(rawText, options = {}) {
  const fromVoice = Boolean(options.fromVoice);
  const cleaned = rawText.trim();
  if (!cleaned || state.isSending) {
    return;
  }
  stopBrowserSpeech();
  stopCurrentPlayback();
  addMessage("user", cleaned);
  dom.textInput.value = "";
  setBusy(true);
  setAvatarState("Thinking", true);
  setMood("thinking");
  const requestedModel = fromVoice ? (state.voiceModel || dom.modelSelect.value) : dom.modelSelect.value;
  log("info", "chat.send", {
    chars: cleaned.length,
    model: requestedModel,
    fromVoice,
    voiceReply: state.speechEnabled && fromVoice,
  });

  try {
    const payload = {
      message: cleaned,
      history: state.history.slice(0, -1),
      model: requestedModel,
      voice_reply: state.speechEnabled && fromVoice,
    };
    let data;
    if (state.speechEnabled && fromVoice) {
      const assistantHandle = addMessage("assistant", "...");
      try {
        data = await streamVoiceReply(payload, assistantHandle);
      } catch (streamError) {
        log("warn", "chat.stream.failed", { error: String(streamError) }, streamError.message);
        data = await fetchJson("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          timeoutMs: 300000,
        }, "chat");
        if (state.speechEnabled) {
          let displayed = false;
          await speakReply(data.reply, {
            onStart: () => {
              if (!displayed) {
                displayed = true;
                updateMessage(assistantHandle, data.reply);
              }
            },
          });
          if (!displayed) {
            updateMessage(assistantHandle, data.reply);
          }
        } else {
          updateMessage(assistantHandle, data.reply);
        }
      }
    } else {
      data = await fetchJson("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        timeoutMs: 300000,
      }, "chat");
      addMessage("assistant", data.reply);
    }
    if (!fromVoice) {
      state.preferredModel = data.model;
      if (dom.modelSelect.value !== data.model) {
        dom.modelSelect.value = data.model;
        log("info", "chat.model.fallback", { activeModel: data.model });
      }
    } else if (data.model !== requestedModel) {
      log("info", "voice.chat.model.fallback", { requestedModel, activeModel: data.model });
    }
    renderBrainModelLabel();
    state.lastAssistantReply = data.reply;
    setMood(data.mood);
    log("info", "chat.reply", { chars: data.reply.length, mood: data.mood, model: data.model });

    if (state.speechEnabled && !fromVoice) {
      setAvatarState("Preparing voice", true);
      try {
        await speakReply(data.reply);
        setAvatarState("Ready", true);
        setMouth(0);
        scheduleVoiceLoopRearm("tts_complete");
      } catch (speechError) {
        setAvatarState("Voice failed", false);
        setMouth(0);
        log("error", "tts.failed", { error: String(speechError) }, speechError.message);
        scheduleVoiceLoopRearm("tts_failed");
      }
    } else if (!state.speechEnabled) {
      setAvatarState("Ready", true);
      setMouth(0);
      scheduleVoiceLoopRearm("reply_ready_no_tts");
    } else {
      setAvatarState("Ready", true);
      setMouth(0);
      scheduleVoiceLoopRearm("tts_stream_complete");
    }
  } catch (error) {
    addMessage("assistant", `Local error: ${error.message}`);
    setAvatarState("Error", false);
    setMood("smug");
    log("error", "chat.failed", { error: String(error) }, error.message);
    scheduleVoiceLoopRearm("chat_failed", 450);
  } finally {
    setBusy(false);
    refreshBackendLogs();
  }
}

async function ensureAudioContext() {
  if (!state.audioContext) {
    state.audioContext = new (window.AudioContext || window.webkitAudioContext)();
    log("info", "audio.context.created", { state: state.audioContext.state });
  }
  if (state.audioContext.state === "suspended") {
    await state.audioContext.resume();
    log("info", "audio.context.resumed", { state: state.audioContext.state });
  }
}

function cleanupCurrentPlayback() {
  if (state.currentSource) {
    try {
      state.currentSource.onended = null;
      state.currentSource.stop();
    } catch {
      // noop
    }
    state.currentSource = null;
  }
  state.currentSourceNodes.forEach((node) => {
    try {
      node.disconnect();
    } catch {
      // noop
    }
  });
  state.currentSourceNodes = [];
  state.outputAnalyser = null;
  state.outputData = null;
}

function resolveCurrentPlayback(reason = "stopped") {
  const done = state.currentPlaybackDone;
  state.currentPlaybackDone = null;
  if (done) {
    done(reason);
  }
}

function stopCurrentPlayback(reason = "stopped") {
  const hadPlayback = Boolean(state.currentSource || state.currentSourceNodes.length);
  cleanupCurrentPlayback();
  setMouth(0);
  if (hadPlayback) {
    setAvatarState("Ready", true);
    log("info", "tts.server.stopped", { reason });
  }
  resolveCurrentPlayback(reason);
}

async function playSpeech(blob, options = {}) {
  await ensureAudioContext();
  stopCurrentPlayback();

  const audioBuffer = await state.audioContext.decodeAudioData(await blob.arrayBuffer());
  const source = state.audioContext.createBufferSource();
  const analyser = state.audioContext.createAnalyser();
  analyser.fftSize = 256;
  const gain = state.audioContext.createGain();
  gain.gain.value = 1;

  source.buffer = audioBuffer;
  source.connect(analyser);
  analyser.connect(gain);
  gain.connect(state.audioContext.destination);

  state.currentSource = source;
  state.currentSourceNodes = [source, analyser, gain];
  state.outputAnalyser = analyser;
  state.outputData = new Uint8Array(analyser.frequencyBinCount);
  return await new Promise((resolve, reject) => {
    state.currentPlaybackDone = resolve;
    source.onended = () => {
      cleanupCurrentPlayback();
      setAvatarState("Ready", true);
      setMouth(0);
      log("info", "tts.server.ended", { duration: Number(audioBuffer.duration.toFixed(2)) });
      resolveCurrentPlayback("ended");
    };
    try {
      source.start();
      setAvatarState("Speaking", true);
      if (typeof options.onStart === "function") {
        options.onStart();
      }
      log("info", "tts.server.playing", { duration: Number(audioBuffer.duration.toFixed(2)) });
    } catch (error) {
      cleanupCurrentPlayback();
      state.currentPlaybackDone = null;
      reject(error);
    }
  });
}

async function ensureBrowserVoice() {
  if (!window.speechSynthesis) {
    return null;
  }
  if (state.browserVoice) {
    return state.browserVoice;
  }
  const voices = window.speechSynthesis.getVoices();
  const englishVoices = voices.filter((voice) => /en[-_]/i.test(voice.lang) || /^en$/i.test(voice.lang));
  const localVoices = englishVoices.filter((voice) => voice.localService !== false);
  const safeVoices = localVoices.length ? localVoices : englishVoices;
  const pool = safeVoices.length ? safeVoices : voices;
  state.browserVoice =
    pool.find((voice) => FEMALE_VOICE_HINTS.some((hint) => voice.name.toLowerCase().includes(hint))) ||
    pool[0] ||
    null;
  if (state.browserVoice) {
    log("info", "tts.browser.voice.selected", {
      name: state.browserVoice.name,
      lang: state.browserVoice.lang,
      localService: state.browserVoice.localService,
    });
  }
  return state.browserVoice;
}

function stopBrowserSpeech() {
  if (!window.speechSynthesis) {
    return;
  }
  const hadSpeech = Boolean(state.browserSpeaking || state.currentBrowserSpeechDone);
  window.speechSynthesis.cancel();
  state.browserSpeaking = false;
  setMouth(0);
  if (hadSpeech) {
    setAvatarState("Ready", true);
    log("info", "tts.browser.stopped");
  }
  const done = state.currentBrowserSpeechDone;
  state.currentBrowserSpeechDone = null;
  if (done) {
    done("stopped");
  }
}

async function speakReplyBrowser(text, options = {}) {
  const voice = await ensureBrowserVoice();
  if (!window.speechSynthesis || !voice) {
    throw new Error("No local browser voice is available.");
  }
  stopBrowserSpeech();
  return new Promise((resolve, reject) => {
    state.currentBrowserSpeechDone = resolve;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = voice;
    utterance.rate = 1.02;
    utterance.pitch = 1.05;
    utterance.volume = 1;
    utterance.onstart = () => {
      state.browserSpeaking = true;
      setAvatarState("Speaking", true);
      dom.voiceModel.textContent = `browser:${voice.name}`;
      if (typeof options.onStart === "function") {
        options.onStart();
      }
      log("info", "tts.browser.start", { voice: voice.name, chars: text.length });
    };
    utterance.onboundary = () => {
      setMouth(0.72);
    };
    utterance.onend = () => {
      state.browserSpeaking = false;
      setAvatarState("Ready", true);
      setMouth(0);
      log("info", "tts.browser.end", { voice: voice.name });
      const done = state.currentBrowserSpeechDone;
      state.currentBrowserSpeechDone = null;
      if (done) {
        done("ended");
      }
    };
    utterance.onerror = (event) => {
      state.browserSpeaking = false;
      state.currentBrowserSpeechDone = null;
      reject(new Error(event.error || "Browser speech failed."));
    };
    try {
      window.speechSynthesis.speak(utterance);
    } catch (error) {
      reject(error);
    }
  });
}

async function speakReplyServer(text, options = {}) {
  log("info", "tts.server.request", { chars: text.length, voice: dom.voiceSelect.value });
  const response = await fetch("/api/speak", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice: dom.voiceSelect.value }),
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.detail || "Speech synthesis failed.");
  }
  const blob = await response.blob();
  dom.voiceModel.textContent = dom.voiceSelect.value;
  log("info", "tts.server.received", { bytes: blob.size, voice: dom.voiceSelect.value });
  await playSpeech(blob, options);
}

async function speakReply(text, options = {}) {
  try {
    await speakReplyServer(text, options);
    return;
  } catch (serverError) {
    log("warn", "tts.server.failed", { error: String(serverError) }, serverError.message);
  }
  try {
    await speakReplyBrowser(text, options);
  } catch (browserError) {
    log("error", "tts.browser.failed", { error: String(browserError) }, browserError.message);
    throw browserError;
  }
}

async function ensureRecorder() {
  if (state.mediaRecorder) {
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("This browser does not expose local microphone capture.");
  }
  if (!window.MediaRecorder) {
    throw new Error("This browser does not support MediaRecorder.");
  }

  await ensureAudioContext();
  const baseAudioConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    channelCount: 1,
  };

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: state.selectedMicId
        ? {
            ...baseAudioConstraints,
            deviceId: { exact: state.selectedMicId },
          }
        : baseAudioConstraints,
    });
  } catch (error) {
    if (!state.selectedMicId) {
      throw error;
    }
    log("error", "mic.device.open.failed", { error: String(error), deviceId: state.selectedMicId }, String(error));
    state.selectedMicId = "";
    state.selectedMicLabel = "";
    stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudioConstraints });
  }

  const devices = await refreshMicDevices(false);
  const track = stream.getAudioTracks()[0];
  const matchedDevice = devices.find((item) => item.deviceId === track?.getSettings?.().deviceId) ||
    devices.find((item) => item.deviceId === state.selectedMicId);
  state.selectedMicId = matchedDevice?.deviceId || state.selectedMicId;
  state.selectedMicLabel = matchedDevice?.label || track?.label || currentMicLabel();
  log("info", "mic.opened", {
    selected: state.selectedMicLabel,
    deviceId: state.selectedMicId || "default",
    trackLabel: track?.label || "",
  });

  let mimeType = "";
  if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) {
    mimeType = "audio/webm;codecs=opus";
  } else if (MediaRecorder.isTypeSupported("audio/webm")) {
    mimeType = "audio/webm";
  }

  state.mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  state.micStream = stream;

  const micSource = state.audioContext.createMediaStreamSource(stream);
  state.inputAnalyser = state.audioContext.createAnalyser();
  state.inputAnalyser.fftSize = 256;
  state.inputData = new Uint8Array(state.inputAnalyser.frequencyBinCount);
  micSource.connect(state.inputAnalyser);

  state.mediaRecorder.addEventListener("dataavailable", (event) => {
    if (event.data && event.data.size > 0) {
      state.mediaChunks.push(event.data);
    }
  });

  state.mediaRecorder.addEventListener("stop", async () => {
    clearRecordingTimer();
    const blob = new Blob(state.mediaChunks, { type: state.mediaRecorder.mimeType || "audio/webm" });
    state.mediaChunks = [];
    state.isRecording = false;
    const cancelled = state.recordingCancelRequested;
    state.recordingCancelRequested = false;
    updateTalkButton();
    setAvatarState(cancelled ? "Ready" : "Thinking", !cancelled);
    setMicState(cancelled ? "Talk loop off" : "Processing");
    dom.micSelect.disabled = state.isSending || state.voiceLoopEnabled;
    log("info", "mic.stop", {
      bytes: blob.size,
      mimeType: blob.type,
      selected: state.selectedMicLabel || "default",
      peak: Number(state.micPeak.toFixed(3)),
      speechDetected: state.hasDetectedSpeech,
      cancelled,
    });

    if (cancelled) {
      state.micVolume = 0;
      state.micPeak = 0;
      state.speechDetectedAt = 0;
      state.hasDetectedSpeech = false;
      log("info", "mic.stop.cancelled", { selected: currentMicLabel() });
      refreshBackendLogs();
      return;
    }

    let forwardedToChat = false;
    try {
      const form = new FormData();
      form.append("audio", blob, "mic.webm");
      const response = await fetch("/api/transcribe", { method: "POST", body: form });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.detail || "Transcription failed.");
      }
      const text = (data.text || "").trim();
      log("info", "mic.transcribed", { chars: text.length, text });
      if (text && isMeaningfulTranscript(text)) {
        forwardedToChat = true;
        await sendMessage(text, { fromVoice: true });
      } else {
        setAvatarState("Ready", true);
        setMood("neutral");
        setMicState(state.voiceLoopEnabled ? `Listening on ${currentMicLabel()}` : `Ready on ${currentMicLabel()}`);
        if (state.voiceLoopEnabled) {
          scheduleVoiceLoopRearm(state.micPeak < 0.02 ? "mic_too_quiet" : "mic_silence", state.micPeak < 0.02 ? 450 : 350);
        }
      }
    } catch (error) {
      setAvatarState("Error", false);
      setMood("neutral");
      log("error", "mic.failed", { error: String(error) }, error.message);
      if (state.voiceLoopEnabled) {
        scheduleVoiceLoopRearm("mic_error", 700);
      }
    } finally {
      state.micVolume = 0;
      state.micPeak = 0;
      state.speechDetectedAt = 0;
      state.hasDetectedSpeech = false;
      if (!forwardedToChat) {
        setMicState(state.voiceLoopEnabled ? `Listening on ${currentMicLabel()}` : "Talk loop off");
      }
      refreshBackendLogs();
    }
  });

  setMicState("Ready");
}

async function armVoiceLoop(reason = "manual") {
  await ensureRecorder();
  clearVoiceLoopRearmTimer();
  if (state.isRecording || state.isSending || state.currentSource || state.browserSpeaking) {
    log("info", "voice.loop.arm.deferred", {
      reason,
      isRecording: state.isRecording,
      isSending: state.isSending,
      speaking: Boolean(state.currentSource || state.browserSpeaking),
    });
    return false;
  }

  stopBrowserSpeech();
  stopCurrentPlayback();
  state.mediaChunks = [];
  state.micPeak = 0;
  state.micVolume = 0;
  state.hasDetectedSpeech = false;
  state.recordingCancelRequested = false;
  state.isRecording = true;
  state.recordingStartedAt = performance.now();
  state.lastVoiceAt = state.recordingStartedAt;
  state.speechDetectedAt = 0;
  updateTalkButton();
  setAvatarState("Listening", true);
  setMicState(`Recording from ${currentMicLabel()}`);
  dom.micSelect.disabled = true;
  state.mediaRecorder.start();
  state.silenceMonitor = window.setInterval(() => {
    if (!state.isRecording || state.mediaRecorder?.state !== "recording") {
      return;
    }
    const now = performance.now();
    if (
      state.hasDetectedSpeech &&
      now - state.recordingStartedAt >= MIN_RECORDING_MS &&
      now - state.speechDetectedAt >= MIN_SPEECH_HOLD_MS &&
      now - state.lastVoiceAt >= currentSilenceAutostopMs(now)
    ) {
      const silenceAutostopMs = currentSilenceAutostopMs(now);
      log("info", "mic.autostop.silence", {
        silentMs: Math.round(now - state.lastVoiceAt),
        peak: Number(state.micPeak.toFixed(3)),
        speechMs: Math.round(now - state.speechDetectedAt),
        thresholdMs: silenceAutostopMs,
      });
      state.mediaRecorder.stop();
    }
  }, 150);
  state.recordingTimer = window.setTimeout(() => {
    if (state.isRecording && state.mediaRecorder?.state === "recording") {
      log("info", "mic.autostop", { limitMs: RECORDING_LIMIT_MS });
      state.mediaRecorder.stop();
    }
  }, RECORDING_LIMIT_MS);
  log("info", "mic.start", { mimeType: state.mediaRecorder.mimeType, selected: currentMicLabel(), reason });
  return true;
}

async function toggleRecording() {
  if (state.voiceLoopEnabled) {
    state.voiceLoopEnabled = false;
    clearVoiceLoopRearmTimer();
    if (state.isRecording && state.mediaRecorder?.state === "recording") {
      const shouldProcessCurrentUtterance = state.hasDetectedSpeech || state.micPeak >= MIC_VOICE_GATE;
      state.recordingCancelRequested = !shouldProcessCurrentUtterance;
      clearRecordingTimer();
      state.mediaRecorder.stop();
      log("info", "voice.loop.disarm.recording", {
        processCurrentUtterance: shouldProcessCurrentUtterance,
        speechDetected: state.hasDetectedSpeech,
        peak: Number(state.micPeak.toFixed(3)),
      });
    }
    updateTalkButton();
    if (!state.isSending && !state.currentSource && !state.browserSpeaking) {
      setMicState("Talk loop off");
    }
    log("info", "voice.loop.toggle", { enabled: false });
    return;
  }

  state.voiceLoopEnabled = true;
  updateTalkButton();
  log("info", "voice.loop.toggle", { enabled: true });
  const armed = await armVoiceLoop("toggle_on");
  if (!armed) {
    scheduleVoiceLoopRearm("toggle_on_wait");
  }
}

function updateRealtimeAudio() {
  if (state.outputAnalyser && state.outputData && state.currentSource) {
    state.outputAnalyser.getByteFrequencyData(state.outputData);
    const average = state.outputData.reduce((sum, value) => sum + value, 0) / state.outputData.length;
    setMouth(average / 120);
  } else if (state.browserSpeaking) {
    setMouth(0.34 + Math.abs(Math.sin(state.clock.elapsedTime * 10.5)) * 0.42);
  } else if (state.isRecording && state.inputAnalyser && state.inputData) {
    state.inputAnalyser.getByteFrequencyData(state.inputData);
    const average = state.inputData.reduce((sum, value) => sum + value, 0) / state.inputData.length;
    state.micVolume = average / 255;
    state.micPeak = Math.max(state.micPeak, state.micVolume);
    if (state.micVolume >= MIC_VOICE_GATE) {
      state.lastVoiceAt = performance.now();
      if (!state.hasDetectedSpeech) {
        state.hasDetectedSpeech = true;
        state.speechDetectedAt = state.lastVoiceAt;
        log("info", "mic.speech.detected", {
          volume: Number(state.micVolume.toFixed(3)),
          gate: MIC_VOICE_GATE,
        });
      }
    }
  } else {
    setMouth(0);
    state.micVolume = 0;
  }
}

function updateBlink(now) {
  if (!state.blink.active && now > state.blink.nextAt) {
    state.blink.active = true;
    state.blink.start = now;
  }
  if (!state.blink.active) {
    return 0;
  }
  const elapsed = now - state.blink.start;
  if (elapsed > 170) {
    state.blink.active = false;
    state.blink.nextAt = now + 2400 + Math.random() * 2200;
    return 0;
  }
  const phase = elapsed / 170;
  return phase < 0.5 ? phase * 2 : (1 - phase) * 2;
}

function readExpressionNames(vrm) {
  const manager = vrm?.expressionManager;
  if (!manager) {
    return [];
  }
  const names = new Set();
  const candidates = [
    manager.expressionMap,
    manager._expressionMap,
    manager.expressions,
    manager._expressions,
  ].filter(Boolean);
  candidates.forEach((value) => {
    if (value instanceof Map) {
      value.forEach((_item, key) => names.add(String(key)));
      return;
    }
    if (typeof value === "object") {
      Object.keys(value).forEach((key) => names.add(String(key)));
    }
  });
  return Array.from(names).sort();
}

function setExpressionValue(manager, name, value) {
  if (!manager || typeof manager.setValue !== "function") {
    return false;
  }
  const available = state.availableExpressions;
  const candidates = [name, ...(EXPRESSION_ALIASES[name] || [])];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    if (available.length && !available.includes(candidate)) {
      continue;
    }
    manager.setValue(candidate, value);
    return true;
  }
  return false;
}

function applyMoodToVrm() {
  if (!state.vrm?.expressionManager) {
    return;
  }
  const manager = state.vrm.expressionManager;
  const now = performance.now();
  const blinkAmount = updateBlink(now);
  state.mouthCurrent += (state.mouthTarget - state.mouthCurrent) * 0.24;
  setExpressionValue(manager, "blink", blinkAmount);
  setExpressionValue(manager, "aa", state.mouthCurrent);
  setExpressionValue(manager, "oh", state.mouthCurrent * 0.34);
  setExpressionValue(manager, "ee", state.mouthCurrent * 0.22);
  setExpressionValue(manager, "happy", state.mood === "happy" || state.mood === "excited" ? 0.2 : 0);
  setExpressionValue(manager, "relaxed", state.mood === "gentle" ? 0.14 : 0);
  setExpressionValue(manager, "angry", state.mood === "smug" ? 0.08 : 0);
  setExpressionValue(manager, "lookLeft", Math.max(0, state.pointer.x * 0.18));
  setExpressionValue(manager, "lookRight", Math.max(0, -state.pointer.x * 0.18));
  setExpressionValue(manager, "lookUp", Math.max(0, state.pointer.y * 0.12));
  setExpressionValue(manager, "lookDown", Math.max(0, -state.pointer.y * 0.12));
}

function resizeRenderer() {
  if (!state.renderer || !state.camera) {
    return;
  }
  const width = dom.stage.clientWidth;
  const height = dom.stage.clientHeight;
  state.renderer.setSize(width, height, false);
  state.camera.aspect = width / height;
  state.camera.updateProjectionMatrix();
  if (state.vrm) {
    state.lastRigFraming = frameVrm(state.vrm);
  }
}

function setupStageTracking() {
  dom.stage.addEventListener("pointermove", (event) => {
    const rect = dom.stage.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    state.pointer.x = (x - 0.5) * 2;
    state.pointer.y = (0.5 - y) * 2;
  });
  dom.stage.addEventListener("pointerleave", () => {
    state.pointer.x = 0;
    state.pointer.y = 0;
  });
}

function getMaterialTexture(material, key) {
  if (!material) {
    return null;
  }
  if (material[key]) {
    return material[key];
  }
  if (material.uniforms?.[key]?.value) {
    return material.uniforms[key].value;
  }
  return null;
}

function getMaterialColor(material, key) {
  if (!material) {
    return new THREE.Color(0xffffff);
  }
  if (material[key]?.isColor) {
    return material[key].clone();
  }
  if (material.uniforms?.[key]?.value?.isColor) {
    return material.uniforms[key].value.clone();
  }
  return new THREE.Color(0xffffff);
}

function createReliableMaterial(material) {
  if (!material?.isShaderMaterial) {
    return material;
  }
  const replacement = new THREE.MeshToonMaterial({
    color: getMaterialColor(material, "diffuse"),
    map: getMaterialTexture(material, "map"),
    alphaMap: getMaterialTexture(material, "alphaMap"),
    normalMap: getMaterialTexture(material, "normalMap"),
    emissiveMap: getMaterialTexture(material, "emissiveMap"),
    emissive: getMaterialColor(material, "emissive"),
    transparent: material.transparent,
    opacity: material.opacity ?? material.uniforms?.opacity?.value ?? 1,
    alphaTest: material.alphaTest ?? material.uniforms?.alphaTest?.value ?? 0,
    side: material.side,
    depthWrite: !material.transparent,
  });
  if (replacement.map) {
    replacement.map.colorSpace = THREE.SRGBColorSpace;
  }
  if (replacement.emissiveMap) {
    replacement.emissiveMap.colorSpace = THREE.SRGBColorSpace;
  }
  return replacement;
}

function applyReliableRigMaterials(root) {
  let replacedMaterials = 0;
  root.traverse((node) => {
    if (!node.isMesh) {
      return;
    }
    node.frustumCulled = false;
    if (Array.isArray(node.material)) {
      node.material = node.material.map((material) => {
        const next = createReliableMaterial(material);
        if (next !== material) {
          replacedMaterials += 1;
        }
        return next;
      });
      return;
    }
    const next = createReliableMaterial(node.material);
    if (next !== node.material) {
      node.material = next;
      replacedMaterials += 1;
    }
  });
  return replacedMaterials;
}

function prepareRigMeshes(root) {
  let meshCount = 0;
  root.traverse((node) => {
    if (!node.isMesh) {
      return;
    }
    meshCount += 1;
    node.frustumCulled = false;
    if (node.geometry && !node.geometry.boundingSphere) {
      node.geometry.computeBoundingSphere();
    }
  });
  return meshCount;
}

function collectRigMaterialSummary(root) {
  const names = [];
  root.traverse((node) => {
    if (!node.isMesh) {
      return;
    }
    const materials = Array.isArray(node.material) ? node.material : [node.material];
    materials.forEach((material) => {
      if (!material?.name) {
        return;
      }
      names.push(material.name);
    });
  });
  const uniqueNames = [...new Set(names)];
  return {
    names: uniqueNames,
    hasClothing: uniqueNames.some((name) => /(?:_CLOTH|Tops|Bottoms|Shoes|Coat|Outer)/i.test(name)),
  };
}

function measureRigSpread(vrm) {
  vrm.scene.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(vrm.scene);
  const size = box.getSize(new THREE.Vector3());
  const leftUpperArm = vrm.humanoid?.getNormalizedBoneNode("leftUpperArm");
  const rightUpperArm = vrm.humanoid?.getNormalizedBoneNode("rightUpperArm");
  const leftShoulder = leftUpperArm ? leftUpperArm.getWorldPosition(new THREE.Vector3()) : null;
  const rightShoulder = rightUpperArm ? rightUpperArm.getWorldPosition(new THREE.Vector3()) : null;
  const bodyHeight = Math.max(0.01, size.y || 0.01);
  const shoulderSpan = leftShoulder && rightShoulder ? leftShoulder.distanceTo(rightShoulder) : 0;
  return {
    width: size.x,
    height: size.y,
    widthToHeight: size.x / bodyHeight,
    shoulderSpan,
    shoulderSpanToHeight: shoulderSpan / bodyHeight,
  };
}

function roundVec3(vector) {
  return {
    x: Number(vector.x.toFixed(3)),
    y: Number(vector.y.toFixed(3)),
    z: Number(vector.z.toFixed(3)),
  };
}

function cloneBoneTransform(node) {
  if (!node) {
    return null;
  }
  return {
    position: node.position.clone(),
    rotation: node.rotation.clone(),
  };
}

function getBoneNode(vrm, name) {
  return vrm.humanoid?.getRawBoneNode(name) || vrm.humanoid?.getNormalizedBoneNode(name) || null;
}

function getBoneWorldPosition(vrm, name) {
  const bone = getBoneNode(vrm, name);
  if (!bone) {
    return null;
  }
  return bone.getWorldPosition(new THREE.Vector3());
}

function clampNumber(value, min, max, fallback) {
  if (typeof value !== "number" || Number.isNaN(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function projectWorldY(point) {
  if (!point || !state.camera) {
    return 0;
  }
  return point.clone().project(state.camera).y;
}

function clearRigSettleTimers() {
  state.rigSettleTimers.forEach((timer) => window.clearTimeout(timer));
  state.rigSettleTimers = [];
}

async function captureCanvasSnapshot(label = "rig") {
  if (!DEBUG_CANVAS_CAPTURE || !dom.avatarCanvas?.toBlob) {
    return;
  }
  try {
    const blob = await new Promise((resolve) => dom.avatarCanvas.toBlob(resolve, "image/png"));
    if (!blob) {
      return;
    }
    await fetch("/api/debug/canvas", {
      method: "POST",
      headers: { "Content-Type": "image/png", "X-Nyra-Snapshot-Label": label },
      body: blob,
    });
    log("info", "canvas.snapshot.sent", { label, bytes: blob.size });
  } catch (error) {
    log("warn", "canvas.snapshot.failed", { error: String(error), label });
  }
}

function captureRigMotionBase(vrm) {
  state.rigMotionBase = {
    neck: cloneBoneTransform(vrm.humanoid?.getNormalizedBoneNode("neck")),
    chest: cloneBoneTransform(vrm.humanoid?.getNormalizedBoneNode("chest")),
    hips: cloneBoneTransform(vrm.humanoid?.getNormalizedBoneNode("hips")),
    leftUpperArm: cloneBoneTransform(vrm.humanoid?.getNormalizedBoneNode("leftUpperArm")),
    rightUpperArm: cloneBoneTransform(vrm.humanoid?.getNormalizedBoneNode("rightUpperArm")),
    leftLowerArm: cloneBoneTransform(vrm.humanoid?.getNormalizedBoneNode("leftLowerArm")),
    rightLowerArm: cloneBoneTransform(vrm.humanoid?.getNormalizedBoneNode("rightLowerArm")),
    leftHand: cloneBoneTransform(vrm.humanoid?.getNormalizedBoneNode("leftHand")),
    rightHand: cloneBoneTransform(vrm.humanoid?.getNormalizedBoneNode("rightHand")),
  };
  const summary = {};
  Object.entries(state.rigMotionBase).forEach(([name, value]) => {
    if (!value) {
      return;
    }
    summary[`${name}Position`] = roundVec3(value.position);
    summary[`${name}Rotation`] = roundVec3(value.rotation);
  });
  log("info", "vrm.motion.base.captured", summary);
}

function applyIdlePose(vrm, options = {}) {
  const profile = options.profile || "standard";
  const isNinja = profile === "ninja";
  const chest = vrm.humanoid?.getNormalizedBoneNode("chest");
  const neck = vrm.humanoid?.getNormalizedBoneNode("neck");
  const leftUpperArm = vrm.humanoid?.getNormalizedBoneNode("leftUpperArm");
  const rightUpperArm = vrm.humanoid?.getNormalizedBoneNode("rightUpperArm");
  const leftLowerArm = vrm.humanoid?.getNormalizedBoneNode("leftLowerArm");
  const rightLowerArm = vrm.humanoid?.getNormalizedBoneNode("rightLowerArm");
  const leftHand = vrm.humanoid?.getNormalizedBoneNode("leftHand");
  const rightHand = vrm.humanoid?.getNormalizedBoneNode("rightHand");
  if (chest) {
    chest.rotation.x += isNinja ? 0.03 : 0.04;
  }
  if (neck) {
    neck.rotation.x += isNinja ? -0.015 : -0.025;
  }
  if (leftUpperArm) {
    leftUpperArm.rotation.z += isNinja ? 1.74 : 1.62;
    leftUpperArm.rotation.x += isNinja ? 0.08 : 0.06;
    leftUpperArm.rotation.y += isNinja ? 0.06 : 0.03;
  }
  if (rightUpperArm) {
    rightUpperArm.rotation.z += isNinja ? -1.74 : -1.62;
    rightUpperArm.rotation.x += isNinja ? 0.08 : 0.06;
    rightUpperArm.rotation.y += isNinja ? -0.06 : -0.03;
  }
  if (leftLowerArm) {
    leftLowerArm.rotation.z += isNinja ? -0.08 : -0.04;
    leftLowerArm.rotation.x += isNinja ? -0.4 : -0.26;
    leftLowerArm.rotation.y += isNinja ? 0.08 : 0.04;
  }
  if (rightLowerArm) {
    rightLowerArm.rotation.z += isNinja ? 0.08 : 0.04;
    rightLowerArm.rotation.x += isNinja ? -0.4 : -0.26;
    rightLowerArm.rotation.y += isNinja ? -0.08 : -0.04;
  }
  if (leftHand) {
    leftHand.rotation.x += isNinja ? 0.1 : 0.08;
    leftHand.rotation.y += isNinja ? 0.08 : 0.04;
  }
  if (rightHand) {
    rightHand.rotation.x += isNinja ? 0.1 : 0.08;
    rightHand.rotation.y += isNinja ? -0.08 : -0.04;
  }
}

function shouldApplyRelaxedPose(vrm, rigUrl) {
  const spread = measureRigSpread(vrm);
  const leftUpperArm = vrm.humanoid?.getNormalizedBoneNode("leftUpperArm");
  const rightUpperArm = vrm.humanoid?.getNormalizedBoneNode("rightUpperArm");
  const neutralArms =
    Math.abs(leftUpperArm?.rotation?.z || 0) < 0.12 &&
    Math.abs(rightUpperArm?.rotation?.z || 0) < 0.12 &&
    Math.abs(leftUpperArm?.rotation?.y || 0) < 0.12 &&
    Math.abs(rightUpperArm?.rotation?.y || 0) < 0.12;
  return NINJA_RIG_PATTERN.test(rigUrl) || spread.widthToHeight > 0.76 || (neutralArms && spread.shoulderSpanToHeight > 0.28);
}

function frameVrm(vrm) {
  const preservedYaw = vrm.scene.rotation.y;
  vrm.scene.rotation.y = preservedYaw;
  vrm.scene.position.set(0, 0, 0);
  vrm.scene.updateMatrixWorld(true);
  if (typeof vrm.update === "function") {
    vrm.update(0);
  }

  const rawBox = new THREE.Box3().setFromObject(vrm.scene);
  const rawSize = rawBox.getSize(new THREE.Vector3());
  const rawCenter = rawBox.getCenter(new THREE.Vector3());
  vrm.scene.position.set(-rawCenter.x, 0, -rawCenter.z);
  vrm.scene.updateMatrixWorld(true);
  if (typeof vrm.update === "function") {
    vrm.update(0);
  }

  let centeredBox = new THREE.Box3().setFromObject(vrm.scene);
  let centeredSize = centeredBox.getSize(new THREE.Vector3());
  let headPos = getBoneWorldPosition(vrm, "head");
  let neckPos = getBoneWorldPosition(vrm, "neck");
  let chestPos = getBoneWorldPosition(vrm, "chest");
  let hipsPos = getBoneWorldPosition(vrm, "hips");
  const leftShoulder = getBoneWorldPosition(vrm, "leftUpperArm");
  const rightShoulder = getBoneWorldPosition(vrm, "rightUpperArm");
  const topY = Math.max(centeredBox.max.y, headPos?.y ?? centeredBox.max.y);
  const feetY = centeredBox.min.y;
  const bodyHeight = Math.max(1.15, topY - feetY);
  const defaultHeadY = feetY + bodyHeight * 0.86;
  const defaultShoulderY = feetY + bodyHeight * 0.64;
  const defaultHipsY = feetY + bodyHeight * 0.43;
  const headY = clampNumber(headPos?.y, feetY + bodyHeight * 0.72, topY, defaultHeadY);
  const shoulderY = clampNumber(chestPos?.y ?? neckPos?.y, feetY + bodyHeight * 0.5, feetY + bodyHeight * 0.72, defaultShoulderY);
  const hipsY = clampNumber(hipsPos?.y, feetY + bodyHeight * 0.24, feetY + bodyHeight * 0.54, defaultHipsY);
  const shoulderSpan = leftShoulder && rightShoulder
    ? Math.max(leftShoulder.distanceTo(rightShoulder), centeredSize.x * 0.36, 0.52)
    : Math.max(0.52, Math.min(centeredSize.x * 0.74, 0.92));
  const bustHeight = Math.max(0.78, headY - hipsY);
  const bustFocusY = hipsY + bustHeight * 0.56;

  vrm.scene.position.y -= bustFocusY;
  vrm.scene.updateMatrixWorld(true);
  if (typeof vrm.update === "function") {
    vrm.update(0);
  }

  centeredBox = new THREE.Box3().setFromObject(vrm.scene);
  centeredSize = centeredBox.getSize(new THREE.Vector3());
  const halfFov = THREE.MathUtils.degToRad(state.camera.fov / 2);
  const targetBustSpanNdc = 1.18;
  const targetShoulderSpanNdc = 0.76;
  const fitHeight = bustHeight / (targetBustSpanNdc * Math.tan(halfFov));
  const fitWidth = shoulderSpan / (targetShoulderSpanNdc * Math.tan(halfFov) * state.camera.aspect);
  const distance = Math.max(1.75, fitHeight, fitWidth, centeredSize.y * 0.9) + 0.12;

  state.camera.position.set(0, bustHeight * 0.04, distance);
  state.camera.lookAt(0, 0, 0);
  state.camera.updateMatrixWorld(true);

  headPos = getBoneWorldPosition(vrm, "head");
  hipsPos = getBoneWorldPosition(vrm, "hips");
  const headNdcYBefore = projectWorldY(headPos);
  const hipsNdcYBefore = projectWorldY(hipsPos);
  const midpointNdcY = (headNdcYBefore + hipsNdcYBefore) / 2;
  const targetMidpointNdcY = -0.06;
  const worldUnitsPerNdcY = distance * Math.tan(halfFov);
  vrm.scene.position.y += (targetMidpointNdcY - midpointNdcY) * worldUnitsPerNdcY;
  vrm.scene.updateMatrixWorld(true);
  if (typeof vrm.update === "function") {
    vrm.update(0);
  }

  const framedBox = new THREE.Box3().setFromObject(vrm.scene);
  const framedSize = framedBox.getSize(new THREE.Vector3());
  headPos = getBoneWorldPosition(vrm, "head");
  neckPos = getBoneWorldPosition(vrm, "neck");
  chestPos = getBoneWorldPosition(vrm, "chest");
  hipsPos = getBoneWorldPosition(vrm, "hips");
  const finalTopY = Math.max(framedBox.max.y, headPos?.y ?? framedBox.max.y);
  const finalFeetY = framedBox.min.y;
  const finalBodyHeight = Math.max(1.15, finalTopY - finalFeetY);
  const finalHeadY = clampNumber(headPos?.y, finalFeetY + finalBodyHeight * 0.72, finalTopY, finalFeetY + finalBodyHeight * 0.86);
  const finalShoulderY = clampNumber(chestPos?.y ?? neckPos?.y, finalFeetY + finalBodyHeight * 0.5, finalFeetY + finalBodyHeight * 0.72, finalFeetY + finalBodyHeight * 0.64);
  const finalHipsY = clampNumber(hipsPos?.y, finalFeetY + finalBodyHeight * 0.24, finalFeetY + finalBodyHeight * 0.54, finalFeetY + finalBodyHeight * 0.43);

  state.lookBaseY = finalHeadY - 0.03;
  state.lookTarget.position.set(0, finalHeadY - 0.02, 0.18);
  state.floorMesh.position.y = Math.min(-0.62, finalFeetY - 0.08);
  state.vrmBaseY = vrm.scene.position.y;
  state.vrmBaseRotationY = vrm.scene.rotation.y;

  return {
    rawSize: roundVec3(rawSize),
    rawCenter: roundVec3(rawCenter),
    framedSize: roundVec3(framedSize),
    cameraPosition: roundVec3(state.camera.position),
    focusY: 0,
    headY: Number(finalHeadY.toFixed(3)),
    shoulderY: Number(finalShoulderY.toFixed(3)),
    hipsY: Number(finalHipsY.toFixed(3)),
    feetY: Number(finalFeetY.toFixed(3)),
    bodyHeight: Number(finalBodyHeight.toFixed(3)),
    bustHeight: Number((finalHeadY - finalHipsY).toFixed(3)),
    shoulderSpan: Number(shoulderSpan.toFixed(3)),
    screenHeadY: Number(projectWorldY(headPos).toFixed(3)),
    screenHipsY: Number(projectWorldY(hipsPos).toFixed(3)),
    screenFeetY: Number(new THREE.Vector3(0, finalFeetY, 0).project(state.camera).y.toFixed(3)),
    rigOffsetY: Number(state.vrmBaseY.toFixed(3)),
  };
}

function createStage() {
  state.clock = new THREE.Clock();
  state.renderer = new THREE.WebGLRenderer({
    canvas: dom.avatarCanvas,
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: DEBUG_CANVAS_CAPTURE,
    powerPreference: "high-performance",
  });
  state.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  state.renderer.outputColorSpace = THREE.SRGBColorSpace;

  state.scene = new THREE.Scene();
  state.camera = new THREE.PerspectiveCamera(30, 1, 0.1, 30);
  state.camera.position.set(0, 0.75, 2.9);
  state.camera.lookAt(0, 0.6, 0);

  const hemi = new THREE.HemisphereLight(0xffd7cf, 0x14080c, 1.28);
  const key = new THREE.DirectionalLight(0xffe7dc, 2.45);
  key.position.set(1.8, 2.8, 2.2);
  const fill = new THREE.DirectionalLight(0x6e9c72, 1.08);
  fill.position.set(-2.4, 1.4, 1.4);
  const rim = new THREE.PointLight(0x8b0d18, 16, 8, 2);
  rim.position.set(-1.2, 1.4, -1.2);

  state.floorMesh = new THREE.Mesh(
    new THREE.CircleGeometry(1.4, 64),
    new THREE.MeshBasicMaterial({ color: 0x7d101d, transparent: true, opacity: 0.18 })
  );
  state.floorMesh.rotation.x = -Math.PI / 2;
  state.floorMesh.position.y = -0.55;

  state.lookTarget = new THREE.Object3D();
  state.lookTarget.position.set(0, state.lookBaseY, 0.18);

  state.scene.add(hemi, key, fill, rim, state.floorMesh, state.lookTarget);
  resizeRenderer();
  setupStageTracking();
  window.addEventListener("resize", resizeRenderer);
}

function scheduleRigSettling(vrm) {
  clearRigSettleTimers();
  [120, 480, 1200].forEach((delayMs) => {
    const timer = window.setTimeout(() => {
      if (!state.vrm || state.vrm !== vrm) {
        return;
      }
      try {
        state.lastRigFraming = frameVrm(vrm);
        log("info", "vrm.reframed", { delayMs, ...state.lastRigFraming });
        if (DEBUG_CANVAS_CAPTURE) {
          captureCanvasSnapshot(`rig-${delayMs}ms`);
        }
      } catch (error) {
        log("warn", "vrm.reframe.failed", { delayMs, error: String(error) });
      }
    }, delayMs);
    state.rigSettleTimers.push(timer);
  });
}

async function loadVrm() {
  return new Promise((resolve, reject) => {
    const rigUrl = state.rigUrl || RIG_FALLBACK_URL;
    if (state.vrm?.scene && state.loadedRigUrl === rigUrl) {
      resolve(state.vrm);
      return;
    }
    clearRigSettleTimers();
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));

    log("info", "vrm.load.start", { rigUrl });
    loader.load(
      rigUrl,
      (gltf) => {
        const vrm = gltf.userData.vrm;
        if (!vrm) {
          reject(new Error("VRM loader returned no rig."));
          return;
        }

        VRMUtils.rotateVRM0(vrm);
        const preparedMeshes = prepareRigMeshes(vrm.scene);
        const materialSummary = collectRigMaterialSummary(vrm.scene);
        const replacedMaterials = state.forceSafeRigMaterials ? applyReliableRigMaterials(vrm.scene) : 0;
        const usesNativePose = !shouldApplyRelaxedPose(vrm, rigUrl);
        const poseProfile = "standard";
        if (!usesNativePose) {
          applyIdlePose(vrm, { profile: poseProfile });
        }
        if (typeof vrm.update === "function") {
          vrm.update(0);
        }

        if (state.vrm?.scene) {
          state.scene.remove(state.vrm.scene);
        }
        state.scene.add(vrm.scene);
        state.vrm = vrm;
        state.loadedRigUrl = rigUrl;
        state.availableExpressions = readExpressionNames(vrm);
        resizeRenderer();
        const framing = frameVrm(vrm);
        state.lastRigFraming = framing;
        captureRigMotionBase(vrm);
        if (state.vrm.lookAt) {
          state.vrm.lookAt.target = state.lookTarget;
        }
        scheduleRigSettling(vrm);
        setAvatarState("Rig ready", true);
        log("info", "vrm.loaded", {
          rigUrl,
          metaVersion: vrm.meta?.metaVersion || "unknown",
          usesNativePose,
          poseProfile,
          poseStrategy: usesNativePose ? "native_pose" : "relaxed_pose",
          materialMode: state.forceSafeRigMaterials ? "fallback_mesh_toon" : "native",
          preparedMeshes,
          replacedMaterials,
          hasClothing: materialSummary.hasClothing,
          materialNames: materialSummary.names,
          expressions: state.availableExpressions,
          ...framing,
        });
        if (DEBUG_CANVAS_CAPTURE) {
          captureCanvasSnapshot("rig-loaded");
        }
        resolve(vrm);
      },
      (progress) => {
        if (progress.total > 0) {
          const pct = Math.round((progress.loaded / progress.total) * 100);
          setAvatarState(`Loading rig ${pct}%`, false);
        }
      },
      (error) => {
        reject(error);
      }
    );
  });
}

function animate() {
  window.requestAnimationFrame(animate);
  if (!state.renderer || !state.scene || !state.camera) {
    return;
  }
  updateRealtimeAudio();

  const delta = state.clock.getDelta();
  const elapsed = state.clock.elapsedTime;

  if (state.lookTarget) {
    state.lookTarget.position.x += (0 - state.lookTarget.position.x) * 0.12;
    state.lookTarget.position.y += (state.lookBaseY - state.lookTarget.position.y) * 0.12;
  }

  if (state.vrm) {
    applyMoodToVrm();
    const neck = state.vrm.humanoid?.getNormalizedBoneNode("neck");
    const chest = state.vrm.humanoid?.getNormalizedBoneNode("chest");
    const hips = state.vrm.humanoid?.getNormalizedBoneNode("hips");
    const leftUpperArm = state.vrm.humanoid?.getNormalizedBoneNode("leftUpperArm");
    const rightUpperArm = state.vrm.humanoid?.getNormalizedBoneNode("rightUpperArm");
    const leftLowerArm = state.vrm.humanoid?.getNormalizedBoneNode("leftLowerArm");
    const rightLowerArm = state.vrm.humanoid?.getNormalizedBoneNode("rightLowerArm");
    const leftHand = state.vrm.humanoid?.getNormalizedBoneNode("leftHand");
    const rightHand = state.vrm.humanoid?.getNormalizedBoneNode("rightHand");
    const neckBase = state.rigMotionBase.neck;
    const chestBase = state.rigMotionBase.chest;
    const hipsBase = state.rigMotionBase.hips;
    const leftUpperArmBase = state.rigMotionBase.leftUpperArm;
    const rightUpperArmBase = state.rigMotionBase.rightUpperArm;
    const leftLowerArmBase = state.rigMotionBase.leftLowerArm;
    const rightLowerArmBase = state.rigMotionBase.rightLowerArm;
    const leftHandBase = state.rigMotionBase.leftHand;
    const rightHandBase = state.rigMotionBase.rightHand;
    const speakingAmount = Math.min(
      1,
      state.mouthCurrent + (state.browserSpeaking ? 0.14 : 0) + (state.currentSource ? 0.08 : 0)
    );
    state.gestureBlend += (0 - state.gestureBlend) * Math.min(1, delta * 8);
    state.vrm.scene.position.y = state.vrmBaseY;
    state.vrm.scene.rotation.y = state.vrmBaseRotationY;
    if (neck && neckBase) {
      neck.rotation.copy(neckBase.rotation);
    }
    if (chest && chestBase) {
      chest.position.copy(chestBase.position);
      chest.rotation.copy(chestBase.rotation);
    }
    if (hips && hipsBase) {
      hips.position.copy(hipsBase.position);
      hips.rotation.copy(hipsBase.rotation);
    }
    if (leftUpperArm && leftUpperArmBase) {
      leftUpperArm.rotation.copy(leftUpperArmBase.rotation);
    }
    if (rightUpperArm && rightUpperArmBase) {
      rightUpperArm.rotation.copy(rightUpperArmBase.rotation);
    }
    if (leftLowerArm && leftLowerArmBase) {
      leftLowerArm.rotation.copy(leftLowerArmBase.rotation);
    }
    if (rightLowerArm && rightLowerArmBase) {
      rightLowerArm.rotation.copy(rightLowerArmBase.rotation);
    }
    if (leftHand && leftHandBase) {
      leftHand.rotation.copy(leftHandBase.rotation);
    }
    if (rightHand && rightHandBase) {
      rightHand.rotation.copy(rightHandBase.rotation);
    }
    const headPos = getBoneWorldPosition(state.vrm, "head");
    const hipsPos = getBoneWorldPosition(state.vrm, "hips");
    if (headPos && hipsPos && headPos.y - hipsPos.y < 0.35 && performance.now() - state.rigPoseWarningAt > 5000) {
      state.rigPoseWarningAt = performance.now();
      log("warn", "vrm.pose.collapsed", {
        headY: Number(headPos.y.toFixed(3)),
        hipsY: Number(hipsPos.y.toFixed(3)),
        sceneY: Number(state.vrm.scene.position.y.toFixed(3)),
      });
    }
    state.vrm.update(delta);
  }

  state.renderer.render(state.scene, state.camera);
}

async function copyLogs() {
  const text = dom.diagnosticLog.textContent;
  await navigator.clipboard.writeText(text);
  log("info", "logs.copied");
}

function registerGlobalErrorHandlers() {
  window.addEventListener("error", (event) => {
    log("error", "window.error", {
      message: event.message,
      source: event.filename,
      line: event.lineno,
      column: event.colno,
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    log("error", "window.unhandledrejection", {
      reason: String(event.reason),
    });
  });
  navigator.mediaDevices?.addEventListener?.("devicechange", () => {
    log("info", "media.devicechange");
    refreshMicDevices(false).catch((error) => {
      log("error", "mic.devices.refresh.failed", { error: String(error) });
    });
  });
  window.speechSynthesis?.addEventListener?.("voiceschanged", () => {
    state.browserVoice = null;
    ensureBrowserVoice().catch((error) => {
      log("warn", "tts.browser.voice.refresh.failed", { error: String(error) });
    });
  });
}

dom.composer.addEventListener("submit", async (event) => {
  event.preventDefault();
  await sendMessage(dom.textInput.value);
});

dom.textInput.addEventListener("keydown", async (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    await sendMessage(dom.textInput.value);
  }
});

dom.micButton.addEventListener("click", async () => {
  try {
    await toggleRecording();
  } catch (error) {
    addMessage("assistant", `Mic setup failed: ${error.message}`);
    setMicState("Failed");
    setAvatarState("Mic failed", false);
    log("error", "mic.setup.failed", { error: String(error) }, error.message);
    refreshBackendLogs();
  }
});

dom.voiceToggle.addEventListener("click", () => {
  state.speechEnabled = !state.speechEnabled;
  dom.voiceToggle.classList.toggle("on", state.speechEnabled);
  dom.voiceToggle.textContent = state.speechEnabled ? "Voice on" : "Voice off";
  if (!state.speechEnabled) {
    stopBrowserSpeech();
    stopCurrentPlayback();
    setAvatarState("Ready", true);
  }
  log("info", "voice.toggle", { enabled: state.speechEnabled });
});

document.querySelectorAll("[data-prompt]").forEach((button) => {
  button.addEventListener("click", () => {
    dom.textInput.value = button.dataset.prompt || "";
    dom.textInput.focus();
  });
});

dom.voiceSelect.addEventListener("change", () => {
  dom.voiceModel.textContent = dom.voiceSelect.value;
  log("info", "voice.changed", { voice: dom.voiceSelect.value });
});

dom.micSelect.addEventListener("change", async () => {
  if (state.isRecording) {
    dom.micSelect.value = state.selectedMicId;
    addMessage("assistant", "Finish the current recording before switching microphones.");
    log("warn", "mic.select.blocked.recording");
    return;
  }
  state.selectedMicId = dom.micSelect.value;
  state.selectedMicLabel = dom.micSelect.options[dom.micSelect.selectedIndex]?.textContent || "";
  resetRecorder("mic_selection_changed");
  setMicState(`Ready on ${currentMicLabel()}`);
  log("info", "mic.selected", {
    deviceId: state.selectedMicId || "default",
    label: currentMicLabel(),
  });
  await refreshMicDevices(false).catch((error) => {
    log("error", "mic.devices.refresh.failed", { error: String(error) });
  });
});

dom.modelSelect.addEventListener("change", () => {
  state.preferredModel = dom.modelSelect.value;
  renderBrainModelLabel();
  log("info", "model.changed", { model: state.preferredModel });
});

dom.refreshStatusButton.addEventListener("click", async () => {
  try {
    const previousRigUrl = state.rigUrl;
    await fetchStatus();
    if (!state.loadedRigUrl || state.rigUrl !== previousRigUrl) {
      await loadVrm();
    }
  } catch (error) {
    log("error", "status.refresh.failed", { error: String(error) });
  }
});

dom.refreshLogsButton.addEventListener("click", refreshBackendLogs);
dom.copyLogsButton.addEventListener("click", () => copyLogs().catch((error) => log("error", "logs.copy.failed", { error: String(error) })));

window.addEventListener("beforeunload", () => {
  clearRigSettleTimers();
  clearRecordingTimer();
  clearVoiceLoopRearmTimer();
  stopBrowserSpeech();
  flushClientLogs();
});

window.addEventListener("load", async () => {
  registerGlobalErrorHandlers();
  updateTalkButton();
  renderWelcome();
  createStage();
  animate();
  setMicState("Awaiting permission");
  setAvatarState("Loading rig", false);

  try {
    await fetchStatus();
    await Promise.all([loadVrm(), refreshBackendLogs(), refreshMicDevices()]);
    setRuntimeState("Local stack online", true);
  } catch (error) {
    addMessage("assistant", `Startup error: ${error.message}`);
    setRuntimeState("Startup failed", false);
    setAvatarState("Rig failed", false);
    log("error", "startup.failed", { error: String(error) }, error.message);
    await refreshBackendLogs();
  }
});
