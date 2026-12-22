import { Rnnoise, type DenoiseState } from '@shiguredo/rnnoise-wasm';
import { LpfDownsampler } from './resampler';

export interface RnnoiseFrameKernel {
  readonly frameSize: number;
  processFrame(framePcm16Scale: Float32Array): number;
  reset(): void;
  destroy(): void;
}

const PCM16_SCALE = 32768;
const INV_PCM16_SCALE = 1 / 32768;

/**
 * 16 kHz Float32 ([-1, 1]) フレームを受け取り、内部で 48 kHz（3倍アップサンプリング）へ変換して
 * RNNoise (480 samples = 10ms @ 48kHz, 16-bit PCM スケール) を適用し、
 * LPF 付き 3:1 デシメーションで同じサンプル長の 16 kHz Float32 フレームを返すプロセッサ。
 *
 * - 既存の 16 kHz / 512 samples パイプライン（Worklet・VAD・テストハーネス）と 1:1 互換
 * - 初回のみ 480-sample ブロック端数（最大 10ms）分がゼロパディングされるが、以降は連続出力
 */
export class Rnnoise16kProcessor {
  private readonly kernel: RnnoiseFrameKernel;
  private readonly frameSize48k: number;
  private readonly downsampler: LpfDownsampler;

  private readonly inBuf48k: Float32Array;
  private inLen48k = 0;

  private readonly outRing16k: Float32Array;
  private outReadPos = 0;
  private outLen = 0;

  private readonly workFrame48k: Float32Array;
  private readonly tempDown16k: Float32Array;
  private prevSample16k = 0;
  private destroyed = false;

  constructor(kernel: RnnoiseFrameKernel) {
    this.kernel = kernel;
    this.frameSize48k = kernel.frameSize;
    this.downsampler = new LpfDownsampler(48_000, 16_000, 31);

    // 512 * 3 = 1536 + 端数 480 を余裕をもって収めるサイズ
    this.inBuf48k = new Float32Array(this.frameSize48k * 8);
    this.outRing16k = new Float32Array(4096);
    this.workFrame48k = new Float32Array(this.frameSize48k);
    this.tempDown16k = new Float32Array(Math.ceil(this.frameSize48k / 3) + 16);
  }

  static async create(): Promise<Rnnoise16kProcessor> {
    const rnnoise = await Rnnoise.load();
    let state: DenoiseState | null = rnnoise.createDenoiseState();

    const kernel: RnnoiseFrameKernel = {
      frameSize: rnnoise.frameSize,
      processFrame: (frame) => {
        if (!state) throw new Error('RNNoise DenoiseState has been destroyed');
        return state.processFrame(frame);
      },
      reset: () => {
        if (state) {
          state.destroy();
        }
        state = rnnoise.createDenoiseState();
      },
      destroy: () => {
        if (state) {
          state.destroy();
          state = null;
        }
      },
    };

    return new Rnnoise16kProcessor(kernel);
  }

  /**
   * 16 kHz Float32 フレーム（例: 512 samples）に RNNoise を適用し、同じ長さの 16 kHz Float32Array を返す。
   */
  process16kFrame(input16k: Float32Array): Float32Array {
    if (this.destroyed) {
      throw new Error('Rnnoise16kProcessor has been destroyed');
    }

    const n = input16k.length;
    if (n === 0) return new Float32Array(0);

    // 1. 16 kHz -> 48 kHz 整数比 3:1 線形補間アップサンプリング（[-1, 1] -> [-32768, 32767]）
    let prev = this.prevSample16k;
    for (let i = 0; i < n; i++) {
      const curr = input16k[i]!;
      const s0 = prev + (curr - prev) * (1 / 3);
      const s1 = prev + (curr - prev) * (2 / 3);
      const s2 = curr;
      prev = curr;

      // inBuf48k に 3 サンプル追記（満杯前に必ず 480 単位で消費する）
      this.inBuf48k[this.inLen48k++] = s0 * PCM16_SCALE;
      this.inBuf48k[this.inLen48k++] = s1 * PCM16_SCALE;
      this.inBuf48k[this.inLen48k++] = s2 * PCM16_SCALE;

      if (this.inLen48k >= this.frameSize48k) {
        this.drain48kBlocks();
      }
    }
    this.prevSample16k = prev;

    // 2. 出力リングから入力と同じサンプル数だけ取り出す（初回端数分は先頭ゼロ埋め）
    const out = new Float32Array(n);
    const available = Math.min(n, this.outLen);
    const pad = n - available;
    for (let i = 0; i < available; i++) {
      out[pad + i] = this.outRing16k[this.outReadPos]!;
      this.outReadPos = (this.outReadPos + 1) % this.outRing16k.length;
    }
    this.outLen -= available;
    return out;
  }

  reset(): void {
    if (this.destroyed) return;
    this.inLen48k = 0;
    this.outReadPos = 0;
    this.outLen = 0;
    this.prevSample16k = 0;
    this.downsampler.reset();
    this.kernel.reset();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.kernel.destroy();
  }

  private drain48kBlocks(): void {
    const fs = this.frameSize48k;
    let offset = 0;

    while (this.inLen48k - offset >= fs) {
      this.workFrame48k.set(this.inBuf48k.subarray(offset, offset + fs));
      offset += fs;

      // RNNoise in-place 処理（16-bit PCM スケール）
      this.kernel.processFrame(this.workFrame48k);

      // [-32768, 32767] -> [-1, 1] に戻しつつクリップ防止
      for (let i = 0; i < fs; i++) {
        let v = this.workFrame48k[i]! * INV_PCM16_SCALE;
        if (v > 1) v = 1;
        else if (v < -1) v = -1;
        this.workFrame48k[i] = v;
      }

      // 48 kHz -> 16 kHz LPF デシメーション
      const written16k = this.downsampler.processInto(this.workFrame48k, this.tempDown16k, 0);
      this.pushOut16k(this.tempDown16k, written16k);
    }

    if (offset > 0) {
      const rem = this.inLen48k - offset;
      if (rem > 0) {
        this.inBuf48k.copyWithin(0, offset, this.inLen48k);
      }
      this.inLen48k = rem;
    }
  }

  private pushOut16k(src: Float32Array, count: number): void {
    const cap = this.outRing16k.length;
    let writePos = (this.outReadPos + this.outLen) % cap;
    for (let i = 0; i < count; i++) {
      this.outRing16k[writePos] = src[i]!;
      writePos = (writePos + 1) % cap;
      if (this.outLen < cap) {
        this.outLen++;
      } else {
        this.outReadPos = (this.outReadPos + 1) % cap;
      }
    }
  }
}
