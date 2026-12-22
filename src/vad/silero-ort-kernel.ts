import * as ort from 'onnxruntime-web/wasm';
import {
  SILERO_V5_CONTEXT_SAMPLES,
  SILERO_V5_FRAME_SAMPLES,
  SILERO_V5_INPUT_SAMPLES,
  SILERO_V5_SAMPLE_RATE,
  SILERO_V5_STATE_LENGTH,
} from './silero-vad-adapter';

/**
 * Silero VAD v5 を onnxruntime-web/wasm のシングルスレッド Wasm バックエンドで実行するカーネル。
 * - COOP/COEP ヘッダ不要（numThreads = 1）
 * - JSEP/WebGPU なしの軽量 15 MB バイナリを明示指定（29 MB の .jsep.wasm ロードを回避）
 * - 毎フレーム ORT 出力テンソルを dispose() し、Wasm メモリリークを防ぐ
 */
export class SileroOrtV5Kernel {
  private readonly session: ort.InferenceSession;
  private readonly context = new Float32Array(SILERO_V5_CONTEXT_SAMPLES);
  private readonly inputBuffer = new Float32Array(SILERO_V5_INPUT_SAMPLES);
  private state = new Float32Array(SILERO_V5_STATE_LENGTH);
  private readonly srTensor: ort.Tensor;
  private disposed = false;

  private constructor(session: ort.InferenceSession) {
    this.session = session;
    this.srTensor = new ort.Tensor('int64', BigInt64Array.from([BigInt(SILERO_V5_SAMPLE_RATE)]), [1]);
  }

  static async create(modelUrl: string, wasmBasePath = '/wasm/'): Promise<SileroOrtV5Kernel> {
    const normalizedBase = wasmBasePath.endsWith('/') ? wasmBasePath : `${wasmBasePath}/`;

    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
    ort.env.wasm.wasmPaths = {
      mjs: `${normalizedBase}ort-wasm-simd-threaded.mjs`,
      wasm: `${normalizedBase}ort-wasm-simd-threaded.wasm`,
    };

    const resp = await fetch(modelUrl);
    if (!resp.ok) {
      throw new Error(`Failed to fetch Silero VAD v5 model from ${modelUrl}: HTTP ${resp.status}`);
    }
    const modelBytes = new Uint8Array(await resp.arrayBuffer());

    const session = await ort.InferenceSession.create(modelBytes, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });

    return new SileroOrtV5Kernel(session);
  }

  async processFrame(frame512: Float32Array): Promise<number> {
    if (this.disposed) {
      throw new Error('SileroOrtV5Kernel has been disposed');
    }
    if (frame512.length !== SILERO_V5_FRAME_SAMPLES) {
      throw new RangeError(`Expected ${SILERO_V5_FRAME_SAMPLES} samples, got ${frame512.length}`);
    }

    // [context(64), frame(512)] -> 576 samples
    this.inputBuffer.set(this.context, 0);
    this.inputBuffer.set(frame512, SILERO_V5_CONTEXT_SAMPLES);

    const inputTensor = new ort.Tensor('float32', this.inputBuffer, [1, SILERO_V5_INPUT_SAMPLES]);
    const stateTensor = new ort.Tensor('float32', this.state, [2, 1, 128]);

    let out: ort.InferenceSession.OnnxValueMapType | null = null;
    try {
      out = await this.session.run({
        input: inputTensor,
        state: stateTensor,
        sr: this.srTensor,
      });

      const outputTensor = out['output'];
      const stateNTensor = out['stateN'];
      const outputData = outputTensor?.data as Float32Array | undefined;
      const stateNData = stateNTensor?.data as Float32Array | undefined;

      if (!outputData || !stateNData) {
        throw new Error('Unexpected Silero VAD v5 output tensor names');
      }

      const probability = outputData[0] ?? 0;
      this.state.set(stateNData);
      this.context.set(
        frame512.subarray(SILERO_V5_FRAME_SAMPLES - SILERO_V5_CONTEXT_SAMPLES),
        0,
      );

      return probability;
    } finally {
      inputTensor.dispose();
      stateTensor.dispose();
      if (out) {
        for (const tensor of Object.values(out)) {
          tensor.dispose();
        }
      }
    }
  }

  reset(): void {
    this.context.fill(0);
    this.inputBuffer.fill(0);
    this.state.fill(0);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.srTensor.dispose();
    await this.session.release();
  }
}
