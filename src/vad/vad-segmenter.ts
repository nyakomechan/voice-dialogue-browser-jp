import type { VadConfig } from '../types/config';
import { float32ToInt16 } from '../audio/resampler';
import { SILERO_V5_FRAME_SAMPLES, SILERO_V5_SAMPLE_RATE } from './silero-vad-adapter';

export type VadSegmentEvent =
  | { type: 'speech_start'; timestampMs: number }
  | { type: 'barge_in'; timestampMs: number }
  | {
      type: 'speech_segment';
      reason: 'end_of_speech' | 'soft_split' | 'hard_split';
      pcmInt16: Int16Array;
      durationMs: number;
    };

const FRAME_MS = (SILERO_V5_FRAME_SAMPLES / SILERO_V5_SAMPLE_RATE) * 1000; // 32 ms

/**
 * Silero VAD v5 のフレーム確率から発話区間・長発話分割・Barge-in を判定する純粋ロジック。
 * - SPEAKING 中は barge_in が確定するまでプリロールのみ蓄積し、単発エコーによる誤送出を防ぐ
 * - プリロールリングバッファを内部管理し、確定時のみ Int16Array を切り出す
 */
export class VadSegmenter {
  private config: VadConfig;
  private isSpeakingOut = false;

  private preRollFrames: Float32Array[] = [];
  private maxPreRollFrames: number;

  private inSpeech = false;
  private speechFrames: Float32Array[] = [];
  private speechDurationMs = 0;
  private silenceDurationMs = 0;

  private bargeInAccumMs = 0;
  private bargeInTriggered = false;
  private bargeInPendingFrames: Float32Array[] = [];

  constructor(config: VadConfig) {
    this.config = { ...config };
    this.maxPreRollFrames = Math.max(1, Math.round(config.preRollMs / FRAME_MS));
  }

  updateConfig(partial: Partial<VadConfig>): void {
    this.config = { ...this.config, ...partial };
    this.maxPreRollFrames = Math.max(1, Math.round(this.config.preRollMs / FRAME_MS));
  }

  setSpeaking(isSpeaking: boolean): void {
    this.isSpeakingOut = isSpeaking;
    if (!isSpeaking) {
      this.bargeInAccumMs = 0;
      this.bargeInTriggered = false;
      this.bargeInPendingFrames = [];
    }
  }

  reset(): void {
    this.preRollFrames = [];
    this.inSpeech = false;
    this.speechFrames = [];
    this.speechDurationMs = 0;
    this.silenceDurationMs = 0;
    this.bargeInAccumMs = 0;
    this.bargeInTriggered = false;
    this.bargeInPendingFrames = [];
  }

  pushFrame(frame512: Float32Array, probability: number, timestampMs: number): VadSegmentEvent[] {
    const events: VadSegmentEvent[] = [];
    const frameCopy = new Float32Array(frame512);

    // SPEAKING 中かつ barge_in 未確定の間は、barge_in 確定まで speech_start / speech_segment を保留
    if (this.isSpeakingOut && !this.bargeInTriggered) {
      if (probability >= this.config.speakingPositiveThreshold) {
        this.bargeInAccumMs += FRAME_MS;
        this.bargeInPendingFrames.push(frameCopy);

        if (this.bargeInAccumMs >= this.config.bargeInMinSpeechMs) {
          this.bargeInTriggered = true;
          this.inSpeech = true;
          this.speechFrames = [...this.preRollFrames, ...this.bargeInPendingFrames];
          this.preRollFrames = [];
          this.bargeInPendingFrames = [];
          this.speechDurationMs = this.bargeInAccumMs;
          this.silenceDurationMs = 0;

          events.push({ type: 'barge_in', timestampMs });
          events.push({ type: 'speech_start', timestampMs });
        }
      } else {
        // 単発スパイクはプリロールへ逃がし、誤って inSpeech にしない
        for (const f of this.bargeInPendingFrames) {
          this.pushPreRoll(f);
        }
        this.bargeInPendingFrames = [];
        this.bargeInAccumMs = 0;
        this.pushPreRoll(frameCopy);
      }
      return events;
    }

    const posThresh = this.config.positiveThreshold;
    const negThresh = this.config.negativeThreshold;
    const isVoice = this.inSpeech ? probability >= negThresh : probability >= posThresh;

    if (!this.inSpeech) {
      if (isVoice) {
        this.inSpeech = true;
        this.speechFrames = [...this.preRollFrames, frameCopy];
        this.preRollFrames = [];
        this.speechDurationMs = FRAME_MS;
        this.silenceDurationMs = 0;
        events.push({ type: 'speech_start', timestampMs });
      } else {
        this.pushPreRoll(frameCopy);
      }
      return events;
    }

    // 発話中
    this.speechFrames.push(frameCopy);
    this.speechDurationMs += FRAME_MS;

    if (isVoice) {
      this.silenceDurationMs = 0;
    } else {
      this.silenceDurationMs += FRAME_MS;
    }

    if (this.speechDurationMs >= this.config.hardSplitMaxMs) {
      events.push(this.flushSegment('hard_split'));
      return events;
    }

    if (
      this.speechDurationMs >= this.config.softSplitAfterMs &&
      this.silenceDurationMs >= this.config.softSplitSilenceMs
    ) {
      events.push(this.flushSegment('soft_split'));
      return events;
    }

    if (this.silenceDurationMs >= this.config.hangoverMs) {
      const activeSpeechMs = this.speechDurationMs - this.silenceDurationMs;
      if (activeSpeechMs >= this.config.minSpeechMs) {
        events.push(this.flushSegment('end_of_speech'));
      } else {
        this.clearCurrentSpeech();
      }
    }

    return events;
  }

  flushIfActive(): VadSegmentEvent | null {
    if (!this.inSpeech) return null;
    const activeSpeechMs = this.speechDurationMs - this.silenceDurationMs;
    if (activeSpeechMs < this.config.minSpeechMs) {
      this.clearCurrentSpeech();
      return null;
    }
    return this.flushSegment('end_of_speech');
  }

  private pushPreRoll(frame: Float32Array): void {
    this.preRollFrames.push(frame);
    if (this.preRollFrames.length > this.maxPreRollFrames) {
      this.preRollFrames.shift();
    }
  }

  private flushSegment(reason: 'end_of_speech' | 'soft_split' | 'hard_split'): VadSegmentEvent {
    const totalSamples = this.speechFrames.length * SILERO_V5_FRAME_SAMPLES;
    const merged = new Float32Array(totalSamples);
    for (let i = 0; i < this.speechFrames.length; i++) {
      merged.set(this.speechFrames[i]!, i * SILERO_V5_FRAME_SAMPLES);
    }

    const pcmInt16 = float32ToInt16(merged);
    const durationMs = Math.round((totalSamples / SILERO_V5_SAMPLE_RATE) * 1000);

    const tailFrames =
      reason === 'hard_split'
        ? this.speechFrames.slice(-Math.min(2, this.maxPreRollFrames))
        : [];
    this.clearCurrentSpeech();
    this.preRollFrames = tailFrames;

    return {
      type: 'speech_segment',
      reason,
      pcmInt16,
      durationMs,
    };
  }

  private clearCurrentSpeech(): void {
    this.inSpeech = false;
    this.speechFrames = [];
    this.speechDurationMs = 0;
    this.silenceDurationMs = 0;
  }
}
