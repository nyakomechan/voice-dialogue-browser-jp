export type AudioProfileMode = 'speaker_aec' | 'headset_hq';

export type NoiseSuppressionMode = 'off' | 'vad_only' | 'both';

export interface LlmConfig {
  endpointUrl: string;       // 例: "https://api.openai.com/v1/chat/completions"
  apiKey: string;            // sessionStorage 保持を推奨
  model: string;             // 例: "gpt-4o-mini" / ローカルモデル名
  systemPrompt: string;
  temperature?: number;
  maxTokens?: number;
}

export interface VadConfig {
  positiveThreshold: number;         // 既定: 0.5
  negativeThreshold: number;         // 既定: 0.35
  speakingPositiveThreshold: number; // SPEAKING中のBarge-in用閾値（既定: 0.75）
  minSpeechMs: number;               // 最小発話長（既定: 200）
  bargeInMinSpeechMs: number;        // 割り込み確定時間（既定: 250）
  preRollMs: number;                 // 発話前バッファ（既定: 200）
  hangoverMs: number;                // 末尾無音待ち（既定: 500）
  softSplitAfterMs: number;          // 長発話の短無音分割開始（既定: 10_000）
  softSplitSilenceMs: number;        // 10s超時の分割無音長（既定: 200）
  hardSplitMaxMs: number;            // 強制分割上限（既定: 15_000）
}

export interface ModelConfig {
  asrModelId: 'chibi-asr' | 'chibi-asr:int4'; // 既定: 'chibi-asr' (int8)
  ttsModelId: 'chibi-tts';
  ttsVoice: 'mio' | 'yamato';
  modelBaseUrl?: string;                      // 自前静的配信時の { base } 指定
  vadWasmUrl: string;                         // Silero VAD v5 Wasm URL
}

export interface AppConfig {
  audioProfile: AudioProfileMode;
  noiseSuppressionMode: NoiseSuppressionMode;
  bargeInEnabled: boolean;
  llm: LlmConfig;
  vad: VadConfig;
  model: ModelConfig;
}

export const DEFAULT_VAD_CONFIG: VadConfig = {
  positiveThreshold: 0.5,
  negativeThreshold: 0.35,
  speakingPositiveThreshold: 0.75,
  minSpeechMs: 200,
  bargeInMinSpeechMs: 250,
  preRollMs: 200,
  hangoverMs: 500,
  softSplitAfterMs: 10_000,
  softSplitSilenceMs: 200,
  hardSplitMaxMs: 15_000,
};

export const DEFAULT_SYSTEM_PROMPT = [
  'あなたは日本語の音声対話アシスタントです。',
  '1〜2文の自然な話し言葉で簡潔に返答してください。',
  'Markdown記法、箇条書き記号、URL、コードブロック、分数表記（1/4など）、難読な英字略語は使わないでください。',
  'ユーザー入力には音声認識テキストとカタカナ読みが含まれます。同音異義語などの誤変換はカタカナ読みと文脈から補完して理解してください。',
].join('\n');
