export interface RmsNormalizeOptions {
  /** この値（dBFS）未満のときだけゲインを持ち上げる（既定: -40 dBFS） */
  triggerBelowDbfs?: number;
  /** 無音フロア（dBFS）。これ未満のフレームは発話 RMS 計算から除外する（既定: -65 dBFS） */
  silenceFloorDbfs?: number;
  /** 補正後の目標 RMS（既定: -20 dBFS） */
  targetDbfs?: number;
  /** ピーククリップ防止の上限（既定: 0.95） */
  maxPeak?: number;
  /** アクティブフレーム判定のフレーム長（既定: 320 samples = 20 ms @ 16 kHz） */
  frameSamples?: number;
}

export interface RmsNormalizeResult {
  samples: Int16Array;
  originalRmsDbfs: number;
  appliedGain: number;
}

/**
 * 無音フロアを超えるアクティブ発話フレームのみを対象に RMS（dBFS）を算出する。
 * 前後無音（プリロール 200 ms + ハングオーバー 500 ms）による短発話の過小評価を防ぐ。
 */
export function computeRmsDbfs(
  samples: Int16Array,
  silenceFloorDbfs = -65,
  frameSamples = 320,
): number {
  if (samples.length === 0) return -Infinity;

  const floorLinearSq = Math.pow(10, silenceFloorDbfs / 10);
  let activeSumSq = 0;
  let activeCount = 0;

  for (let offset = 0; offset < samples.length; offset += frameSamples) {
    const end = Math.min(samples.length, offset + frameSamples);
    let frameSumSq = 0;
    for (let i = offset; i < end; i++) {
      const norm = samples[i]! / 32768;
      frameSumSq += norm * norm;
    }
    const frameMeanSq = frameSumSq / (end - offset);
    if (frameMeanSq >= floorLinearSq) {
      activeSumSq += frameSumSq;
      activeCount += end - offset;
    }
  }

  if (activeCount === 0) return -Infinity;
  const rms = Math.sqrt(activeSumSq / activeCount);
  if (rms <= 1e-9) return -Infinity;
  return 20 * Math.log10(rms);
}

/**
 * chibi-asr の小音量（発話区間 RMS < -40 dBFS）での認識劣化を防ぐための RMS 正規化。
 * 無音は増幅せず、ピーククリップ（±32767 超過）を防ぐリミッタを適用する。
 */
export function normalizeSpeechRms(
  samples: Int16Array,
  options: RmsNormalizeOptions = {},
): RmsNormalizeResult {
  const triggerBelowDbfs = options.triggerBelowDbfs ?? -40;
  const silenceFloorDbfs = options.silenceFloorDbfs ?? -65;
  const targetDbfs = options.targetDbfs ?? -20;
  const maxPeak = options.maxPeak ?? 0.95;
  const frameSamples = options.frameSamples ?? 320;

  const rmsDbfs = computeRmsDbfs(samples, silenceFloorDbfs, frameSamples);
  if (!Number.isFinite(rmsDbfs) || rmsDbfs < silenceFloorDbfs || rmsDbfs >= triggerBelowDbfs) {
    return { samples, originalRmsDbfs: rmsDbfs, appliedGain: 1 };
  }

  let peakAbs = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]!) / 32768;
    if (a > peakAbs) peakAbs = a;
  }
  if (peakAbs <= 1e-9) {
    return { samples, originalRmsDbfs: rmsDbfs, appliedGain: 1 };
  }

  const desiredGain = Math.pow(10, (targetDbfs - rmsDbfs) / 20);
  const maxSafeGain = maxPeak / peakAbs;
  const gain = Math.min(desiredGain, maxSafeGain);

  if (gain <= 1.01) {
    return { samples, originalRmsDbfs: rmsDbfs, appliedGain: 1 };
  }

  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.round(samples[i]! * gain);
    out[i] = Math.max(-32768, Math.min(32767, v));
  }

  return {
    samples: out,
    originalRmsDbfs: rmsDbfs,
    appliedGain: gain,
  };
}
