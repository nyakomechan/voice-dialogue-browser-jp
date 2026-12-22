export type DialogueState =
  | 'IDLE'
  | 'LOADING'
  | 'LISTENING'
  | 'THINKING'
  | 'SPEAKING'
  | 'SUSPENDED'
  | 'ERROR';

export interface AsrResult {
  text: string;            // chibi-runtime の sel（空なら ctc）を吸収した確定テキスト
  kana: string;            // カタカナ読み
  audioDurationMs: number;
  inferTimeMs: number;
  rtfx: number;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface TurnMetrics {
  turnId: number;
  vadEndAt: number;
  asrDoneAt?: number;
  llmFirstTokenAt?: number;
  ttsFirstChunkAt?: number;
  audioFirstPlayAt?: number;
  asrRtfx?: number;
  ttsRtfx?: number;
}

export interface RuntimeDiagnostics {
  wasmBuild: 'relaxed' | 'simd';
  asrMemoryMB?: number;
  ttsMemoryMB?: number;
}

export interface DialogueError {
  code:
    | 'MIC_PERMISSION_DENIED'
    | 'MIC_TRACK_ENDED'
    | 'MODEL_LOAD_FAILED'
    | 'WORKER_CRASHED'
    | 'LLM_REQUEST_FAILED'
    | 'AUDIO_CONTEXT_ERROR';
  message: string;
  recoverable: boolean;
}
