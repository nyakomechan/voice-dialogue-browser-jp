import { VoiceSession } from './core/voice-session';
import {
  isOpenAiOfficialEndpoint,
  isValidHttpUrl,
  loadUserSettings,
  saveUserSettings,
  type CallMode,
  type UserSettings,
} from './ui/settings-store';
import type {
  AudioProfileMode,
  DialogueState,
  ModelConfig,
  NoiseSuppressionMode,
  TurnMetrics,
} from './types';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as T;
}

const stateBadge = byId<HTMLSpanElement>('state-badge');
const reconnectBanner = byId<HTMLDivElement>('reconnect-banner');
const reconnectText = byId<HTMLSpanElement>('reconnect-text');
const btnReconnect = byId<HTMLButtonElement>('btn-reconnect');
const errorBanner = byId<HTMLDivElement>('error-banner');
const errorText = byId<HTMLSpanElement>('error-text');
const btnDismissError = byId<HTMLButtonElement>('btn-dismiss-error');

const btnToggleCall = byId<HTMLButtonElement>('btn-toggle-call');
const btnClearHistory = byId<HTMLButtonElement>('btn-clear-history');
const micMeter = byId<HTMLDivElement>('mic-meter');
const micDb = byId<HTMLSpanElement>('mic-db');
const progressWrap = byId<HTMLDivElement>('progress-wrap');
const progressLabel = byId<HTMLDivElement>('progress-label');
const progressFill = byId<HTMLDivElement>('progress-fill');

const selMode = byId<HTMLSelectElement>('sel-mode');
const selNs = byId<HTMLSelectElement>('sel-ns');
const selProfile = byId<HTMLSelectElement>('sel-profile');
const selBargeIn = byId<HTMLSelectElement>('sel-bargein');
const selVoice = byId<HTMLSelectElement>('sel-voice');

const inpEndpoint = byId<HTMLInputElement>('inp-endpoint');
const inpApiKey = byId<HTMLInputElement>('inp-apikey');
const inpModel = byId<HTMLInputElement>('inp-model');
const inpFillerMs = byId<HTMLInputElement>('inp-filler-ms');
const inpSystem = byId<HTMLTextAreaElement>('inp-system');
const settingsDetails = byId<HTMLDetailsElement>('settings-details');

const transcriptEl = byId<HTMLDivElement>('transcript');
const diagSummary = byId<HTMLSpanElement>('diag-summary');
const mAsrMs = byId<HTMLDivElement>('m-asr-ms');
const mAsrRtfx = byId<HTMLDivElement>('m-asr-rtfx');
const mLlmMs = byId<HTMLDivElement>('m-llm-ms');
const mFirstPlay = byId<HTMLDivElement>('m-first-play');
const mTtsRtfx = byId<HTMLDivElement>('m-tts-rtfx');

let settings: UserSettings = loadUserSettings();
const assistantBubbleByTurn = new Map<number, HTMLDivElement>();

function applySettingsToDom(s: UserSettings): void {
  selMode.value = s.mode;
  selNs.value = s.noiseSuppressionMode;
  selProfile.value = s.audioProfile;
  selBargeIn.value = s.bargeInEnabled ? 'on' : 'off';
  selVoice.value = s.ttsVoice;
  inpEndpoint.value = s.endpointUrl;
  inpApiKey.value = s.apiKey;
  inpModel.value = s.model;
  inpFillerMs.value = String(s.fillerHoldMs);
  inpSystem.value = s.systemPrompt;
}

function readSettingsFromDom(): UserSettings {
  const fillerParsed = Number(inpFillerMs.value);
  const endpointRaw = inpEndpoint.value.trim();
  const nsRaw = selNs.value;
  const noiseSuppressionMode: NoiseSuppressionMode =
    nsRaw === 'off' || nsRaw === 'vad_only' || nsRaw === 'both' ? nsRaw : 'both';

  return {
    mode: (selMode.value === 'echo' ? 'echo' : 'llm') as CallMode,
    noiseSuppressionMode,
    audioProfile: (selProfile.value === 'headset_hq'
      ? 'headset_hq'
      : 'speaker_aec') as AudioProfileMode,
    bargeInEnabled: selBargeIn.value === 'on',
    ttsVoice: (selVoice.value === 'yamato' ? 'yamato' : 'mio') as ModelConfig['ttsVoice'],
    endpointUrl: isValidHttpUrl(endpointRaw) ? endpointRaw : settings.endpointUrl,
    apiKey: inpApiKey.value,
    model: inpModel.value.trim() || settings.model,
    fillerHoldMs: Number.isFinite(fillerParsed)
      ? Math.max(0, Math.min(5_000, Math.round(fillerParsed)))
      : 1_200,
    systemPrompt: inpSystem.value,
  };
}

function appendMessage(role: 'user' | 'assistant' | 'system', text: string, meta?: string): HTMLDivElement {
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  div.textContent = text;
  if (meta) {
    const metaEl = document.createElement('div');
    metaEl.className = 'meta';
    metaEl.textContent = meta;
    div.appendChild(metaEl);
  }
  transcriptEl.appendChild(div);
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
  return div;
}

function updateStateBadge(state: DialogueState): void {
  stateBadge.dataset.state = state;
  stateBadge.textContent = state;
}

function showError(msg: string): void {
  errorText.textContent = msg;
  errorBanner.classList.add('visible');
}

function hideError(): void {
  errorBanner.classList.remove('visible');
}

function showReconnectBanner(msg: string): void {
  reconnectText.textContent = msg;
  reconnectBanner.classList.add('visible');
}

function hideReconnectBanner(): void {
  reconnectBanner.classList.remove('visible');
}

function renderMetrics(m: TurnMetrics): void {
  if (m.asrDoneAt !== undefined) {
    mAsrMs.textContent = `${Math.round(m.asrDoneAt - m.vadEndAt)} ms`;
  }
  if (m.asrRtfx !== undefined) {
    mAsrRtfx.textContent = `${m.asrRtfx.toFixed(2)}x`;
  }
  if (m.llmFirstTokenAt !== undefined) {
    mLlmMs.textContent = `${Math.round(m.llmFirstTokenAt - m.vadEndAt)} ms`;
  }
  if (m.audioFirstPlayAt !== undefined) {
    mFirstPlay.textContent = `${Math.round(m.audioFirstPlayAt - m.vadEndAt)} ms`;
  }
  if (m.ttsRtfx !== undefined) {
    mTtsRtfx.textContent = `${m.ttsRtfx.toFixed(2)}x`;
  }
}

const session = new VoiceSession(settings, {
  onStateChange: (next) => {
    updateStateBadge(next);
    if (next === 'LISTENING') {
      progressWrap.classList.remove('active');
    }
  },
  onLoadProgress: ({ asr, tts, label }) => {
    const pct = Math.round(((asr + tts) / 2) * 100);
    progressWrap.classList.add('active');
    progressLabel.textContent = `${label} (${pct}%)`;
    progressFill.style.width = `${pct}%`;
  },
  onDiagnostics: (d) => {
    const parts = [
      `Wasm: ${d.wasmBuild}`,
      d.rnnoiseEnabled !== undefined ? `RNNoise: ${d.rnnoiseEnabled ? 'ON' : 'OFF'}` : null,
      d.asrMemoryMB !== undefined ? `ASR ${d.asrMemoryMB}MB` : null,
      d.ttsMemoryMB !== undefined ? `TTS ${d.ttsMemoryMB}MB` : null,
      d.ttsWarmupMs !== undefined ? `warmup ${d.ttsWarmupMs}ms` : null,
      d.inputSampleRate !== undefined ? `mic ${d.inputSampleRate}Hz` : null,
    ].filter(Boolean);
    diagSummary.textContent = parts.join(' | ');
  },
  onMicLevel: (rmsDbfs) => {
    const clamped = Math.max(-60, Math.min(0, rmsDbfs));
    const pct = Math.round(((clamped + 60) / 60) * 100);
    micMeter.style.width = `${pct}%`;
    micDb.textContent = rmsDbfs <= -99 ? '-∞ dB' : `${Math.round(rmsDbfs)} dB`;
  },
  onFillerHeld: (r) => {
    appendMessage('system', `フィラー保留中: 「${r.text}」（続きの発話を待機中）`);
  },
  onUserTranscript: (_turnId, result, combinedWithFiller) => {
    const meta = `読み: ${result.kana} | ASR ${result.inferTimeMs}ms (${result.rtfx}x)${
      combinedWithFiller ? ' | フィラー結合' : ''
    }`;
    appendMessage('user', result.text, meta);
  },
  onAssistantDelta: (turnId, _delta, fullText) => {
    let bubble = assistantBubbleByTurn.get(turnId);
    if (!bubble) {
      bubble = appendMessage('assistant', fullText);
      assistantBubbleByTurn.set(turnId, bubble);
    } else {
      bubble.textContent = fullText;
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
    }
  },
  onAssistantDone: (turnId, fullText, interrupted) => {
    let bubble = assistantBubbleByTurn.get(turnId);
    if (!bubble && fullText.length > 0) {
      bubble = appendMessage('assistant', fullText);
    }
    if (bubble && interrupted) {
      const metaEl = document.createElement('div');
      metaEl.className = 'meta';
      metaEl.textContent = '（割り込みにより中断）';
      bubble.appendChild(metaEl);
    }
    assistantBubbleByTurn.delete(turnId);
  },
  onMetrics: (m) => renderMetrics(m),
  onMicReconnectNeeded: (reason) => showReconnectBanner(reason),
  onMicRecovered: () => hideReconnectBanner(),
  onError: (err) => showError(`[${err.code}] ${err.message}`),
});

applySettingsToDom(settings);

if (settings.mode === 'llm' && settings.apiKey.trim().length === 0) {
  settingsDetails.open = true;
}

const syncSettings = () => {
  settings = readSettingsFromDom();
  saveUserSettings(settings);
  session.updateSettings(settings);
};

for (const el of [
  selMode,
  selNs,
  selProfile,
  selBargeIn,
  selVoice,
  inpEndpoint,
  inpApiKey,
  inpModel,
  inpFillerMs,
  inpSystem,
]) {
  el.addEventListener('change', syncSettings);
}
inpApiKey.addEventListener('input', syncSettings);

btnToggleCall.addEventListener('click', async () => {
  hideError();
  hideReconnectBanner();
  syncSettings();

  if (session.isRunning) {
    btnToggleCall.disabled = true;
    await session.stop();
    btnToggleCall.textContent = '通話開始';
    btnToggleCall.className = 'primary';
    micMeter.style.width = '0%';
    micDb.textContent = '-∞ dB';
    btnToggleCall.disabled = false;
    return;
  }

  if (settings.mode === 'llm' && !isValidHttpUrl(inpEndpoint.value.trim())) {
    settingsDetails.open = true;
    showError('Endpoint URL は http:// または https:// で始まる正しい URL を指定してください。');
    return;
  }

  if (
    settings.mode === 'llm' &&
    isOpenAiOfficialEndpoint(settings.endpointUrl) &&
    settings.apiKey.trim().length === 0
  ) {
    settingsDetails.open = true;
    showError('OpenAI API キーを入力するか、動作モードを「オウム返しベンチ」に切り替えてください。');
    return;
  }

  btnToggleCall.disabled = true;
  btnToggleCall.textContent = '初期化中...';
  try {
    await session.start();
    btnToggleCall.textContent = '通話終了';
    btnToggleCall.className = 'danger';
  } catch {
    btnToggleCall.textContent = '通話開始';
    btnToggleCall.className = 'primary';
  } finally {
    btnToggleCall.disabled = false;
  }
});

btnReconnect.addEventListener('click', async () => {
  hideError();
  btnReconnect.disabled = true;
  try {
    await session.reconnectMic();
    hideReconnectBanner();
    appendMessage('system', 'マイクを再接続しました。');
  } catch (err) {
    showError(err instanceof Error ? err.message : 'マイクの再接続に失敗しました');
  } finally {
    btnReconnect.disabled = false;
  }
});

btnClearHistory.addEventListener('click', () => {
  session.clearHistory();
  assistantBubbleByTurn.clear();
  transcriptEl.replaceChildren();
  appendMessage('system', '会話履歴をクリアしました。');
});

btnDismissError.addEventListener('click', hideError);
