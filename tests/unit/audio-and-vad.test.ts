import { describe, expect, it } from 'vitest';
import { LpfDownsampler, float32ToInt16 } from '../../src/audio/resampler';
import { computeRmsDbfs, normalizeSpeechRms } from '../../src/audio/rms-normalizer';
import { trimSilence } from '../../src/testing/synthetic-dialogue';
import { DEFAULT_VAD_CONFIG } from '../../src/types/config';
import { VadSegmenter } from '../../src/vad/vad-segmenter';

describe('LpfDownsampler', () => {
  it('downsamples 48kHz to 16kHz with expected length and attenuates 10kHz aliasing tone', () => {
    const srIn = 48_000;
    const durSec = 0.25;
    const nIn = srIn * durSec;

    const tone1k = new Float32Array(nIn);
    const tone10k = new Float32Array(nIn);
    for (let i = 0; i < nIn; i++) {
      tone1k[i] = Math.sin((2 * Math.PI * 1000 * i) / srIn);
      tone10k[i] = Math.sin((2 * Math.PI * 10000 * i) / srIn);
    }

    const ds1 = new LpfDownsampler(48_000, 16_000, 31);
    const out1k = ds1.processBatch(tone1k);
    expect(out1k.length).toBe(4000);

    const ds2 = new LpfDownsampler(48_000, 16_000, 31);
    const out10k = ds2.processBatch(tone10k);

    const rms = (buf: Float32Array) => {
      let s = 0;
      for (let i = 100; i < buf.length - 100; i++) s += buf[i]! * buf[i]!;
      return Math.sqrt(s / (buf.length - 200));
    };

    expect(rms(out1k)).toBeGreaterThan(0.6);
    expect(rms(out10k)).toBeLessThan(0.05);
  });
});

describe('normalizeSpeechRms', () => {
  it('boosts quiet speech (< -40 dBFS) toward -20 dBFS without clipping, and ignores silence', () => {
    const n = 1600;
    const quiet = new Float32Array(n);
    const silence = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      quiet[i] = 0.005 * Math.sin((2 * Math.PI * 440 * i) / 16_000); // ~ -49 dBFS
      silence[i] = 0.0001 * Math.sin((2 * Math.PI * 440 * i) / 16_000); // ~ -83 dBFS
    }

    const resQuiet = normalizeSpeechRms(float32ToInt16(quiet));
    expect(resQuiet.appliedGain).toBeGreaterThan(5);
    const newRms = computeRmsDbfs(resQuiet.samples);
    expect(newRms).toBeGreaterThan(-23);
    expect(newRms).toBeLessThan(-17);

    const resSilence = normalizeSpeechRms(float32ToInt16(silence));
    expect(resSilence.appliedGain).toBe(1);
  });

  it('ignores surrounding silence padding when measuring short utterance RMS', () => {
    // 200ms pre-roll silence + 250ms normal speech (-22 dBFS) + 500ms hangover silence
    const total = 15_200; // 950ms @ 16kHz
    const buf = new Float32Array(total);
    for (let i = 3200; i < 7200; i++) {
      buf[i] = 0.1 * Math.sin((2 * Math.PI * 440 * i) / 16_000); // ~ -23 dBFS
    }
    const res = normalizeSpeechRms(float32ToInt16(buf));
    // アクティブ区間のみ計測するため、正常音量(-23dBFS)として不要なブーストが起きない
    expect(res.originalRmsDbfs).toBeGreaterThan(-26);
    expect(res.appliedGain).toBe(1);
  });
});

describe('VadSegmenter', () => {
  const zeroFrame = new Float32Array(512);

  it('merges short thinking pause (< 500ms) into one segment and splits on >= 500ms hangover', () => {
    const seg = new VadSegmenter(DEFAULT_VAD_CONFIG);
    let ts = 0;
    const allEvents = [];

    for (let i = 0; i < 10; i++) allEvents.push(...seg.pushFrame(zeroFrame, 0.05, (ts += 32)));
    for (let i = 0; i < 10; i++) allEvents.push(...seg.pushFrame(zeroFrame, 0.9, (ts += 32)));
    for (let i = 0; i < 8; i++) allEvents.push(...seg.pushFrame(zeroFrame, 0.05, (ts += 32)));
    for (let i = 0; i < 15; i++) allEvents.push(...seg.pushFrame(zeroFrame, 0.9, (ts += 32)));
    for (let i = 0; i < 20; i++) allEvents.push(...seg.pushFrame(zeroFrame, 0.05, (ts += 32)));

    const segments = allEvents.filter((e) => e.type === 'speech_segment');
    expect(segments.length).toBe(1);
    expect(segments[0]!.type === 'speech_segment' && segments[0]!.reason).toBe('end_of_speech');
  });

  it('enforces 10s soft_split and 15s hard_split', () => {
    const seg = new VadSegmenter(DEFAULT_VAD_CONFIG);
    let ts = 0;
    const events = [];
    for (let i = 0; i < 329; i++) events.push(...seg.pushFrame(zeroFrame, 0.9, (ts += 32)));
    for (let i = 0; i < 7; i++) events.push(...seg.pushFrame(zeroFrame, 0.05, (ts += 32)));

    const soft = events.find((e) => e.type === 'speech_segment');
    expect(soft?.type === 'speech_segment' && soft.reason).toBe('soft_split');

    const events2 = [];
    for (let i = 0; i < 475; i++) events2.push(...seg.pushFrame(zeroFrame, 0.9, (ts += 32)));
    const hard = events2.find((e) => e.type === 'speech_segment');
    expect(hard?.type === 'speech_segment' && hard.reason).toBe('hard_split');
  });

  it('does not leak speech_start or speech_segment on brief echo spikes during SPEAKING', () => {
    const seg = new VadSegmenter(DEFAULT_VAD_CONFIG);
    seg.setSpeaking(true);
    let ts = 0;
    const evs = [];

    // 3フレーム (96ms) だけ 0.8 になり、その後 0.5（負閾値超・Barge-in閾値未満）が続くエコーケース
    for (let i = 0; i < 3; i++) evs.push(...seg.pushFrame(zeroFrame, 0.8, (ts += 32)));
    for (let i = 0; i < 15; i++) evs.push(...seg.pushFrame(zeroFrame, 0.5, (ts += 32)));
    for (let i = 0; i < 20; i++) evs.push(...seg.pushFrame(zeroFrame, 0.05, (ts += 32)));

    expect(evs.some((e) => e.type === 'barge_in')).toBe(false);
    expect(evs.some((e) => e.type === 'speech_start')).toBe(false);
    expect(evs.some((e) => e.type === 'speech_segment')).toBe(false);

    // 8フレーム (256ms) 連続 0.85 -> barge_in + speech_start 発火
    const evs2 = [];
    for (let i = 0; i < 8; i++) evs2.push(...seg.pushFrame(zeroFrame, 0.85, (ts += 32)));
    expect(evs2.some((e) => e.type === 'barge_in')).toBe(true);
    expect(evs2.some((e) => e.type === 'speech_start')).toBe(true);
  });
});

describe('trimSilence', () => {
  it('trims leading and trailing silence while preserving active audio', () => {
    const sr = 24_000;
    const pcm = new Float32Array(sr); // 1.0s
    // 0.3s..0.6s に音声配置
    for (let i = 7200; i < 14400; i++) {
      pcm[i] = 0.2 * Math.sin((2 * Math.PI * 300 * i) / sr);
    }
    const trimmed = trimSilence(pcm, sr, 0.008, 15);
    // 約 0.3s + 前後マージン 30ms = 約 0.33s (7920 samples 付近)
    expect(trimmed.length).toBeGreaterThan(7200);
    expect(trimmed.length).toBeLessThan(8500);
  });
});
