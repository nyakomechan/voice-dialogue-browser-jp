/// <reference lib="webworker" />
import { Rnnoise16kProcessor } from '../audio/rnnoise-processor';
import type { NoiseSuppressionMode } from '../types/config';
import type { VadAudioFrameMessage, VadInbound, VadOutbound, VadPortMessage } from '../types/messages';
import { SileroOrtV5Kernel } from '../vad/silero-ort-kernel';
import { VadSegmenter } from '../vad/vad-segmenter';

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let kernel: SileroOrtV5Kernel | null = null;
let segmenter: VadSegmenter | null = null;
let rnnoise: Rnnoise16kProcessor | null = null;
let noiseSuppressionMode: NoiseSuppressionMode = 'both';
let audioPort: MessagePort | null = null;
let inferQueue: Promise<void> = Promise.resolve();

function postOut(msg: VadOutbound, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    ctx.postMessage(msg, transfer);
  } else {
    ctx.postMessage(msg);
  }
}

function closeAudioPort(): void {
  if (audioPort) {
    audioPort.onmessage = null;
    audioPort.close();
    audioPort = null;
  }
}

async function ensureRnnoiseLoaded(): Promise<void> {
  if (rnnoise) return;
  rnnoise = await Rnnoise16kProcessor.create();
}

function handleAudioFrame(msg: VadAudioFrameMessage): void {
  if (!kernel || !segmenter) return;

  // 非同期 Wasm 推論を直列実行し、例外が起きても .catch() でキューを回復させる
  inferQueue = inferQueue
    .then(async () => {
      if (!kernel || !segmenter) return;

      let vadFrame = msg.pcm16k;
      let asrFrame = msg.pcm16k;

      if (noiseSuppressionMode !== 'off' && rnnoise) {
        const denoised = rnnoise.process16kFrame(msg.pcm16k);
        vadFrame = denoised;
        if (noiseSuppressionMode === 'both') {
          asrFrame = denoised;
        }
      }

      const prob = await kernel.processFrame(vadFrame);
      const events = segmenter.pushFrame(asrFrame, prob, msg.timestampMs);

      // 処理済みバッファを Worklet のプールへ返却（ゼロアロケーション）
      if (audioPort) {
        const ret: VadPortMessage = { type: 'return_buffer', pcm16k: msg.pcm16k };
        audioPort.postMessage(ret, [msg.pcm16k.buffer]);
      }

      for (const ev of events) {
        if (ev.type === 'speech_segment') {
          postOut(ev, [ev.pcmInt16.buffer]);
        } else {
          postOut(ev);
        }
      }
    })
    .catch((err) => {
      postOut({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    });
}

ctx.addEventListener('message', async (ev: MessageEvent<VadInbound>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'init') {
      await inferQueue;
      closeAudioPort();
      if (kernel) {
        await kernel.dispose();
        kernel = null;
      }
      if (rnnoise) {
        rnnoise.destroy();
        rnnoise = null;
      }

      noiseSuppressionMode = msg.noiseSuppressionMode ?? 'both';
      const wasmBaseUrl = new URL('.', msg.wasmUrl).href;
      const [createdKernel] = await Promise.all([
        SileroOrtV5Kernel.create(msg.wasmUrl, wasmBaseUrl),
        noiseSuppressionMode !== 'off' ? ensureRnnoiseLoaded() : Promise.resolve(),
      ]);

      kernel = createdKernel;
      segmenter = new VadSegmenter(msg.config);
      audioPort = msg.audioPort;
      audioPort.onmessage = (audioEv: MessageEvent<VadPortMessage>) => {
        if (audioEv.data?.type === 'audio_frame') {
          handleAudioFrame(audioEv.data);
        }
      };
      audioPort.start();
      postOut({ type: 'initialized', rnnoiseEnabled: rnnoise !== null });
    } else if (msg.type === 'update_config') {
      segmenter?.updateConfig(msg.config);
    } else if (msg.type === 'set_noise_suppression') {
      await inferQueue;
      noiseSuppressionMode = msg.mode;
      if (noiseSuppressionMode !== 'off') {
        await ensureRnnoiseLoaded();
        rnnoise?.reset();
      }
    } else if (msg.type === 'set_speaking') {
      segmenter?.setSpeaking(msg.isSpeaking);
    } else if (msg.type === 'flush') {
      await inferQueue;
      const tail = segmenter?.flushIfActive();
      if (tail && tail.type === 'speech_segment') {
        postOut(tail, [tail.pcmInt16.buffer]);
      }
      postOut({ type: 'flushed' });
    } else if (msg.type === 'reset_state') {
      await inferQueue;
      kernel?.reset();
      rnnoise?.reset();
      segmenter?.reset();
    }
  } catch (err) {
    postOut({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

postOut({ type: 'ready' });
