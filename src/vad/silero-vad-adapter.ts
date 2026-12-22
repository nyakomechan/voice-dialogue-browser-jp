export const SILERO_V5_SAMPLE_RATE = 16_000;
export const SILERO_V5_FRAME_SAMPLES = 512;   // 32 ms @ 16 kHz
export const SILERO_V5_CONTEXT_SAMPLES = 64;  // 4 ms @ 16 kHz (直前フレーム末尾)
export const SILERO_V5_INPUT_SAMPLES = SILERO_V5_CONTEXT_SAMPLES + SILERO_V5_FRAME_SAMPLES; // 576
export const SILERO_V5_STATE_LENGTH = 2 * 1 * 128; // [2, 1, 128] = 256 floats

/**
 * Silero VAD v5 Wasm モジュールが公開すべき最小推論カーネル契約。
 * rust/silero-vad-wasm の wasm-bindgen 出力（SileroVadV5）がこれを実装する。
 */
export interface SileroVadV5Kernel {
  /**
   * 576 サンプル（context 64 + frame 512）と現在 state（256 floats）から
   * 発話確率 [0, 1] を返し、次フレーム用 state を書き戻す。
   */
  infer(input576: Float32Array, state256: Float32Array): number;
  reset?(): void;
}

/**
 * Silero VAD v5 の 64 サンプル context 連結と state [2, 1, 128] 引き回しを管理するアダプタ。
 * 推論ごとに Float32Array を確保せず固定バッファを再利用する。
 */
export class SileroVadV5Adapter {
  private readonly kernel: SileroVadV5Kernel;
  private readonly context = new Float32Array(SILERO_V5_CONTEXT_SAMPLES);
  private readonly inputBuffer = new Float32Array(SILERO_V5_INPUT_SAMPLES);
  private readonly state = new Float32Array(SILERO_V5_STATE_LENGTH);

  constructor(kernel: SileroVadV5Kernel) {
    this.kernel = kernel;
  }

  /**
   * 16 kHz の 512 サンプルフレームを処理し、発話確率 [0, 1] を返す。
   */
  processFrame(frame512: Float32Array): number {
    if (frame512.length !== SILERO_V5_FRAME_SAMPLES) {
      throw new RangeError(
        `Silero VAD v5 requires exactly ${SILERO_V5_FRAME_SAMPLES} samples, got ${frame512.length}`,
      );
    }

    // [context(64), frame(512)] -> inputBuffer(576)
    this.inputBuffer.set(this.context, 0);
    this.inputBuffer.set(frame512, SILERO_V5_CONTEXT_SAMPLES);

    const probability = this.kernel.infer(this.inputBuffer, this.state);

    // 今回フレーム末尾 64 サンプルを次回の context に保存
    this.context.set(
      frame512.subarray(SILERO_V5_FRAME_SAMPLES - SILERO_V5_CONTEXT_SAMPLES),
      0,
    );

    return probability;
  }

  /**
   * 通話再開時・新規セッション開始時のみ呼ぶ。
   * Barge-in 時は割り込み発話の先頭文脈を失うため呼ばないこと。
   */
  reset(): void {
    this.context.fill(0);
    this.inputBuffer.fill(0);
    this.state.fill(0);
    this.kernel.reset?.();
  }
}
