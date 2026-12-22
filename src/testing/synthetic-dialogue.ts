import { LpfDownsampler } from '../audio/resampler';

export interface DialogueScriptItem {
  kind: 'speech' | 'silence' | 'noise_burst';
  text?: string;
  durationMs?: number;
  /** 発話に適用するゲイン（dB）。フィラーの小音量再現等に利用（例: -10） */
  gainDb?: number;
  label: string;
}

export interface SyntheticDialogueResult {
  pcm16k: Float32Array;
  totalDurationMs: number;
  timeline: Array<{ label: string; kind: string; startMs: number; endMs: number; text?: string }>;
}

export type SynthesizeSpeechFn = (
  text: string,
  voice: 'yamato' | 'mio',
) => Promise<{ pcm: Float32Array; sampleRate: number }>;

/**
 * 人間らしいフィラー（小音量「んー」「あー、えっと」「そのー」）・思考ポーズ・短ノイズを含む
 * 日本語対話スクリプト。
 */
export const HUMAN_FILLER_DIALOGUE_SCRIPT: DialogueScriptItem[] = [
  { kind: 'silence', durationMs: 400, label: '冒頭無音' },

  // ケース0: 100ms 短ノイズ（minSpeechMs=200ms 未満のため棄却されるべき）
  { kind: 'noise_burst', durationMs: 100, label: '短ノイズ(100ms・棄却対象)' },
  { kind: 'silence', durationMs: 700, label: 'ノイズ後無音(700ms)' },

  // ケース1: 小音量フィラー(-8dB) + 短い思考ポーズ(250ms < hangover 500ms) -> 1発話に結合されるべき
  { kind: 'speech', text: 'んー', gainDb: -8, label: '小音量フィラー1(んー)' },
  { kind: 'silence', durationMs: 250, label: '短い思考ポーズ(250ms)' },
  { kind: 'speech', text: '今日の大阪の天気ってどうだったっけ？', label: '本発話1' },
  { kind: 'silence', durationMs: 900, label: 'ターン間無音1(900ms)' },

  // ケース2: フィラー + 長めの思考ポーズ(750ms > hangover 500ms) -> 2セグメントに分割されるべき
  { kind: 'speech', text: 'あー、えっと', gainDb: -6, label: 'フィラー2(あー、えっと)' },
  { kind: 'silence', durationMs: 750, label: '長めの思考ポーズ(750ms)' },
  { kind: 'speech', text: '明日の午後に会議を入れたかったんだけど、空いてる？', label: '本発話2' },
  { kind: 'silence', durationMs: 950, label: 'ターン間無音2(950ms)' },

  // ケース3: 言いよどみ + 300ms ポーズ + 途中フィラー -> 1発話に結合されるべき
  { kind: 'speech', text: 'そのー、ちょっと確認したいことがあって', label: '前置き3' },
  { kind: 'silence', durationMs: 300, label: '思考ポーズ(300ms)' },
  { kind: 'speech', text: 'んー、昨日の資料どこに置いたっけ。', label: '本発話3' },
  { kind: 'silence', durationMs: 1000, label: '末尾無音(1000ms)' },
];

/**
 * TTS 出力の前後にある内蔵無音をエネルギーしきい値でトリムし、
 * ポーズ長が意図せず伸びる（250ms + TTS無音 > 500ms）問題を防ぐ。
 */
export function trimSilence(
  pcm: Float32Array,
  sampleRate: number,
  thresholdAmp = 0.008,
  keepMarginMs = 15,
): Float32Array {
  const margin = Math.round((keepMarginMs / 1000) * sampleRate);
  let start = 0;
  while (start < pcm.length && Math.abs(pcm[start]!) < thresholdAmp) {
    start++;
  }
  if (start >= pcm.length) return pcm;

  let end = pcm.length - 1;
  while (end > start && Math.abs(pcm[end]!) < thresholdAmp) {
    end--;
  }

  const s = Math.max(0, start - margin);
  const e = Math.min(pcm.length, end + 1 + margin);
  return pcm.subarray(s, e);
}

function makeRoomNoise(numSamples: number, seed = 12345, amp = 0.0012): Float32Array {
  const out = new Float32Array(numSamples);
  let x = seed >>> 0;
  for (let i = 0; i < numSamples; i++) {
    x = (1664525 * x + 1013904223) >>> 0;
    const u = (x / 0xffffffff) * 2 - 1;
    out[i] = u * amp;
  }
  return out;
}

function applyGainDb(pcm: Float32Array, gainDb: number): Float32Array {
  if (gainDb === 0) return pcm;
  const g = Math.pow(10, gainDb / 20);
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    out[i] = Math.max(-1, Math.min(1, pcm[i]! * g));
  }
  return out;
}

/**
 * 既存の TTS Worker 経由（二重ロード防止）で合成音声を生成し、
 * 前後無音トリム＋LPF 16 kHz リサンプリング済みの連続波形を返す。
 */
export async function generateSyntheticDialogue16k(
  synthesize: SynthesizeSpeechFn,
  script: DialogueScriptItem[] = HUMAN_FILLER_DIALOGUE_SCRIPT,
): Promise<SyntheticDialogueResult> {
  const chunks16k: Float32Array[] = [];
  const timeline: SyntheticDialogueResult['timeline'] = [];
  let cursorSamples16k = 0;

  for (let idx = 0; idx < script.length; idx++) {
    const item = script[idx]!;
    const startMs = Math.round((cursorSamples16k / 16_000) * 1000);

    if (item.kind === 'silence') {
      const durMs = item.durationMs ?? 500;
      const numSamples = Math.round((durMs / 1000) * 16_000);
      const noise = makeRoomNoise(numSamples, 1000 + idx, 0.0012);
      chunks16k.push(noise);
      cursorSamples16k += numSamples;
    } else if (item.kind === 'noise_burst') {
      const durMs = item.durationMs ?? 100;
      const numSamples = Math.round((durMs / 1000) * 16_000);
      const burst = makeRoomNoise(numSamples, 9000 + idx, 0.08);
      chunks16k.push(burst);
      cursorSamples16k += numSamples;
    } else {
      const text = item.text ?? '';
      const { pcm, sampleRate } = await synthesize(text, 'yamato');
      const trimmed = trimSilence(pcm, sampleRate);
      const gained = item.gainDb ? applyGainDb(trimmed, item.gainDb) : trimmed;
      const resampler = new LpfDownsampler(sampleRate, 16_000, 31);
      const resampled = new Float32Array(resampler.processBatch(gained));
      chunks16k.push(resampled);
      cursorSamples16k += resampled.length;
    }

    const endMs = Math.round((cursorSamples16k / 16_000) * 1000);
    timeline.push({
      label: item.label,
      kind: item.kind,
      startMs,
      endMs,
      text: item.text,
    });
  }

  const merged = new Float32Array(cursorSamples16k);
  let offset = 0;
  for (const c of chunks16k) {
    merged.set(c, offset);
    offset += c.length;
  }

  return {
    pcm16k: merged,
    totalDurationMs: Math.round((cursorSamples16k / 16_000) * 1000),
    timeline,
  };
}
