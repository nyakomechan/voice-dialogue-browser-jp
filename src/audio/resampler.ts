/**
 * 簡易ウィンドウ付き Sinc ローパスフィルタ（FIR）＋線形補間によるダウンサンプラー。
 * 48 kHz / 44.1 kHz / 24 kHz → 16 kHz 変換時のエイリアシング（折り返し雑音）を抑制する。
 * AudioWorklet 内でもゼロアロケーションで動かせるよう、固定長リング履歴を内部保持する。
 */
export class LpfDownsampler {
  readonly inputRate: number;
  readonly outputRate: number;
  private readonly ratio: number;
  private readonly taps: Float32Array;
  private readonly halfTaps: number;
  private readonly history: Float32Array;
  private phase = 0;

  constructor(inputRate: number, outputRate = 16_000, numTaps = 31) {
    if (inputRate <= 0 || outputRate <= 0) {
      throw new RangeError('Sample rates must be positive');
    }
    this.inputRate = inputRate;
    this.outputRate = outputRate;
    this.ratio = inputRate / outputRate;

    // 奇数タップのブラックマン窓付き Sinc ローパスフィルタ（カットオフ: 0.45 * outputRate）
    const oddTaps = numTaps % 2 === 0 ? numTaps + 1 : numTaps;
    this.halfTaps = (oddTaps - 1) / 2;
    this.taps = new Float32Array(oddTaps);
    this.history = new Float32Array(oddTaps);

    const cutoff = Math.min(0.45 * (outputRate / inputRate), 0.49);
    let sum = 0;
    for (let i = 0; i < oddTaps; i++) {
      const n = i - this.halfTaps;
      const sinc = n === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * n) / (Math.PI * n);
      // Blackman window
      const w =
        0.42 -
        0.5 * Math.cos((2 * Math.PI * i) / (oddTaps - 1)) +
        0.08 * Math.cos((4 * Math.PI * i) / (oddTaps - 1));
      this.taps[i] = sinc * w;
      sum += this.taps[i]!;
    }
    for (let i = 0; i < oddTaps; i++) {
      this.taps[i] = this.taps[i]! / sum;
    }
  }

  /**
   * 入力サンプル列をフィルタリング＋ダウンサンプリングし、出力バッファへ書き込む。
   * 書き込んだサンプル数を返す。
   */
  processInto(input: Float32Array, out: Float32Array, outOffset = 0): number {
    if (this.inputRate === this.outputRate) {
      const count = Math.min(input.length, out.length - outOffset);
      out.set(input.subarray(0, count), outOffset);
      return count;
    }

    const tapLen = this.taps.length;
    let written = 0;

    for (let i = 0; i < input.length; i++) {
      // 履歴をシフトして最新サンプルを追加（tapLen <= 31 なので十分高速）
      this.history.copyWithin(0, 1);
      this.history[tapLen - 1] = input[i]!;

      // LPF 畳み込みをダウンサンプリング発火タイミングでのみ計算
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        if (outOffset + written < out.length) {
          let acc = 0;
          for (let k = 0; k < tapLen; k++) {
            acc += this.history[k]! * this.taps[k]!;
          }
          out[outOffset + written] = acc;
          written++;
        }
      }
    }

    return written;
  }

  /**
   * バッチ変換用ヘルパー（テスト・合成音声リサンプリング向け）。
   */
  processBatch(input: Float32Array): Float32Array {
    const estLen = Math.ceil(input.length / this.ratio) + 2;
    const out = new Float32Array(estLen);
    const count = this.processInto(input, out, 0);
    return out.subarray(0, count);
  }

  reset(): void {
    this.history.fill(0);
    this.phase = 0;
  }
}

export function float32ToInt16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]!));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}
