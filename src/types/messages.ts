import type { ModelConfig, NoiseSuppressionMode, VadConfig } from './config';
import type { AsrResult } from './state';

// ============================================================
// 1. AudioWorklet <-> Main Thread
// ============================================================
export type WorkletInbound =
  | { type: 'attach_vad_port'; port: MessagePort } // Transfer: [port]
  | { type: 'set_enabled'; enabled: boolean };

export type WorkletOutbound =
  | { type: 'ready'; inputSampleRate: number }
  | { type: 'level'; rmsDbfs: number }; // UI音量メータ用（例: 100ms間隔に間引き）

// ============================================================
// 2. AudioWorklet <-> VAD Worker (MessageChannel 1:1 直結)
// ============================================================
export type VadPortMessage =
  | {
      type: 'audio_frame';
      pcm16k: Float32Array; // 512 samples (32ms @ 16kHz), Transfer: [pcm16k.buffer]
      timestampMs: number;
    }
  | {
      type: 'return_buffer';
      pcm16k: Float32Array; // Worklet バッファプールへ返却, Transfer: [pcm16k.buffer]
    };

export interface VadAudioFrameMessage {
  type: 'audio_frame';
  pcm16k: Float32Array;
  timestampMs: number;
}

// ============================================================
// 3. VAD Worker <-> Main Thread
// ============================================================
export type VadInbound =
  | {
      type: 'init';
      wasmUrl: string;
      config: VadConfig;
      audioPort: MessagePort; // Transfer: [audioPort]
      noiseSuppressionMode?: NoiseSuppressionMode;
    }
  | { type: 'update_config'; config: Partial<VadConfig> }
  | { type: 'set_noise_suppression'; mode: NoiseSuppressionMode }
  | { type: 'set_speaking'; isSpeaking: boolean } // SPEAKING中の閾値切替・Barge-in判定用
  | { type: 'flush' }                             // キュー消化＆未確定発話フラッシュ（テスト/終了時）
  | { type: 'reset_state' };                      // 通話再開時のみ使用（Barge-in時は呼ばない）

export type VadOutbound =
  | { type: 'ready' }
  | { type: 'initialized'; rnnoiseEnabled?: boolean }
  | { type: 'flushed' }
  | { type: 'speech_start'; timestampMs: number }
  | { type: 'barge_in'; timestampMs: number }
  | {
      type: 'speech_segment';
      reason: 'end_of_speech' | 'soft_split' | 'hard_split';
      pcmInt16: Int16Array; // 16kHz, プリロール+発話+ハングオーバー含む, Transfer: [pcmInt16.buffer]
      durationMs: number;
    }
  | { type: 'error'; message: string };

// ============================================================
// 4. ASR Worker <-> Main Thread
// ============================================================
export type AsrInbound =
  | { type: 'init'; modelId: ModelConfig['asrModelId']; baseUrl?: string }
  | { type: 'recognize'; turnId: number; pcmInt16: Int16Array }; // Transfer: [pcmInt16.buffer]

export type AsrOutbound =
  | { type: 'ready' }
  | { type: 'load_progress'; fraction: number } // chibi-runtime FetchOptions.progress (0..1)
  | { type: 'initialized'; wasmBuild: 'relaxed' | 'simd'; memoryMB: number }
  | { type: 'result'; turnId: number; result: AsrResult }
  | { type: 'error'; turnId?: number; message: string };

// ============================================================
// 5. TTS Worker <-> Main Thread
// ============================================================
export type TtsInbound =
  | {
      type: 'init';
      modelId: ModelConfig['ttsModelId'];
      voice: ModelConfig['ttsVoice'];
      baseUrl?: string;
    }
  | {
      type: 'speak';
      turnId: number;
      seq: number;        // ターン内の文シーケンス番号 (0, 1, 2, ...)
      text: string;       // サニタイズ済みテキスト（speed: 1 固定で合成）
      voice?: ModelConfig['ttsVoice']; // テスト合成等での話者上書き用（省略時は init の voice）
    }
  | { type: 'cancel'; turnId: number }; // 指定turnId以下のキューを破棄

export type TtsOutbound =
  | { type: 'ready' }
  | { type: 'load_progress'; fraction: number } // chibi-runtime FetchOptions.progress (0..1)
  | { type: 'initialized'; warmupMs: number; wasmBuild: 'relaxed' | 'simd'; memoryMB: number }
  | {
      type: 'chunk';
      turnId: number;
      seq: number;
      pcm24k: Float32Array; // 24kHz PCM, Transfer: [pcm24k.buffer]
      sampleRate: number;
      inferTimeMs: number;
      rtfx: number;
    }
  | { type: 'turn_drained'; turnId: number }
  | { type: 'error'; turnId?: number; message: string };
