import { LpfDownsampler } from './resampler';
import type { VadPortMessage, WorkletInbound, WorkletOutbound } from '../types/messages';

const FRAME_SAMPLES_16K = 512; // 32 ms @ 16 kHz
const BUFFER_POOL_SIZE = 8;

/**
 * AudioWorkletProcessor:
 * - デバイス既定レート（48 kHz 等）の入力を LPF 付きで 16 kHz にダウンサンプリング
 * - MessageChannel で VAD Worker へ 1:1 直結送信（メインスレッドをバイパス）
 * - 固定長バッファプール＋VAD Worker からの return_buffer 返却でゼロアロケーションを維持
 */
class CaptureWorkletProcessor extends AudioWorkletProcessor {
  private readonly resampler: LpfDownsampler;
  private readonly accum = new Float32Array(FRAME_SAMPLES_16K);
  private readonly tempOut = new Float32Array(256);
  private readonly bufferPool: Float32Array[] = [];
  private accumOffset = 0;
  private vadPort: MessagePort | null = null;
  private enabled = true;
  private levelFrameCounter = 0;

  constructor() {
    super();
    this.resampler = new LpfDownsampler(sampleRate, 16_000, 31);
    for (let i = 0; i < BUFFER_POOL_SIZE; i++) {
      this.bufferPool.push(new Float32Array(FRAME_SAMPLES_16K));
    }

    this.port.onmessage = (ev: MessageEvent<WorkletInbound>) => {
      const msg = ev.data;
      if (msg.type === 'attach_vad_port') {
        if (this.vadPort) {
          this.vadPort.onmessage = null;
          this.vadPort.close();
        }
        this.vadPort = msg.port;
        this.vadPort.onmessage = (portEv: MessageEvent<VadPortMessage>) => {
          if (
            portEv.data?.type === 'return_buffer' &&
            portEv.data.pcm16k.length === FRAME_SAMPLES_16K &&
            this.bufferPool.length < BUFFER_POOL_SIZE * 2
          ) {
            this.bufferPool.push(portEv.data.pcm16k);
          }
        };
        this.vadPort.start();
      } else if (msg.type === 'set_enabled') {
        this.enabled = msg.enabled;
        if (!msg.enabled) {
          this.accumOffset = 0;
          this.resampler.reset();
        }
      }
    };

    const readyMsg: WorkletOutbound = { type: 'ready', inputSampleRate: sampleRate };
    this.port.postMessage(readyMsg);
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.enabled) return true;
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;

    const written = this.resampler.processInto(channel, this.tempOut, 0);

    for (let i = 0; i < written; i++) {
      this.accum[this.accumOffset++] = this.tempOut[i]!;
      if (this.accumOffset === FRAME_SAMPLES_16K) {
        if (this.vadPort) {
          const frame = this.bufferPool.pop() ?? new Float32Array(FRAME_SAMPLES_16K);
          frame.set(this.accum);
          const msg: VadPortMessage = {
            type: 'audio_frame',
            pcm16k: frame,
            timestampMs: currentTime * 1000,
          };
          this.vadPort.postMessage(msg, [frame.buffer]);
        }

        // UI レベルメータ（約 96 ms 間隔に間引き）
        this.levelFrameCounter++;
        if (this.levelFrameCounter >= 3) {
          this.levelFrameCounter = 0;
          let sumSq = 0;
          for (let j = 0; j < FRAME_SAMPLES_16K; j++) {
            const v = this.accum[j]!;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / FRAME_SAMPLES_16K);
          const rmsDbfs = rms > 1e-9 ? 20 * Math.log10(rms) : -100;
          const lvl: WorkletOutbound = { type: 'level', rmsDbfs };
          this.port.postMessage(lvl);
        }

        this.accumOffset = 0;
      }
    }

    return true;
  }
}

registerProcessor('capture-worklet-processor', CaptureWorkletProcessor);
