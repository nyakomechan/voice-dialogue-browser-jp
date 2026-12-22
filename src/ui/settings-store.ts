import {
  DEFAULT_SYSTEM_PROMPT,
  type AudioProfileMode,
  type ModelConfig,
  type NoiseSuppressionMode,
} from '../types';

export type CallMode = 'llm' | 'echo';

export interface UserSettings {
  mode: CallMode;
  endpointUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  audioProfile: AudioProfileMode;
  noiseSuppressionMode: NoiseSuppressionMode;
  bargeInEnabled: boolean;
  ttsVoice: ModelConfig['ttsVoice'];
  fillerHoldMs: number;
}

const STORAGE_KEY = 'voice_dialogue_settings_v1';

export const DEFAULT_USER_SETTINGS: UserSettings = {
  mode: 'llm',
  endpointUrl: 'https://api.openai.com/v1/chat/completions',
  apiKey: '',
  model: 'gpt-4o-mini',
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  audioProfile: 'speaker_aec',
  noiseSuppressionMode: 'both',
  bargeInEnabled: true,
  ttsVoice: 'mio',
  fillerHoldMs: 1_200,
};

export function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isOpenAiOfficialEndpoint(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === 'api.openai.com';
  } catch {
    return false;
  }
}

function parseNoiseSuppressionMode(val: unknown): NoiseSuppressionMode {
  if (val === 'off' || val === 'vad_only' || val === 'both') {
    return val;
  }
  return DEFAULT_USER_SETTINGS.noiseSuppressionMode;
}

/**
 * BYOK API キーを含む設定を sessionStorage（タブを閉じると破棄）にのみ保存・復元する。
 */
export function loadUserSettings(storage: Storage | null = safeSessionStorage()): UserSettings {
  if (!storage) return { ...DEFAULT_USER_SETTINGS };
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_USER_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<UserSettings>;
    const endpointCandidate =
      typeof parsed.endpointUrl === 'string' ? parsed.endpointUrl.trim() : '';

    return {
      mode: parsed.mode === 'echo' ? 'echo' : 'llm',
      endpointUrl: isValidHttpUrl(endpointCandidate)
        ? endpointCandidate
        : DEFAULT_USER_SETTINGS.endpointUrl,
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
      model:
        typeof parsed.model === 'string' && parsed.model.trim().length > 0
          ? parsed.model
          : DEFAULT_USER_SETTINGS.model,
      systemPrompt:
        typeof parsed.systemPrompt === 'string'
          ? parsed.systemPrompt
          : DEFAULT_USER_SETTINGS.systemPrompt,
      audioProfile: parsed.audioProfile === 'headset_hq' ? 'headset_hq' : 'speaker_aec',
      noiseSuppressionMode: parseNoiseSuppressionMode(parsed.noiseSuppressionMode),
      bargeInEnabled:
        typeof parsed.bargeInEnabled === 'boolean'
          ? parsed.bargeInEnabled
          : DEFAULT_USER_SETTINGS.bargeInEnabled,
      ttsVoice: parsed.ttsVoice === 'yamato' ? 'yamato' : 'mio',
      fillerHoldMs:
        typeof parsed.fillerHoldMs === 'number' && Number.isFinite(parsed.fillerHoldMs)
          ? Math.max(0, Math.min(5_000, Math.round(parsed.fillerHoldMs)))
          : DEFAULT_USER_SETTINGS.fillerHoldMs,
    };
  } catch {
    return { ...DEFAULT_USER_SETTINGS };
  }
}

export function saveUserSettings(
  settings: UserSettings,
  storage: Storage | null = safeSessionStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // quota or private mode error
  }
}

function safeSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}
