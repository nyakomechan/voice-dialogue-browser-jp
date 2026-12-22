/// <reference lib="webworker" />
import { build as wasmBuild, memoryMB } from 'chibi-runtime';
import { load as loadAsr, runtime as asrRuntime } from 'chibi-runtime/asr';
import { normalizeSpeechRms } from '../audio/rms-normalizer';
import type { AsrInbound, AsrOutbound } from '../types/messages';

const ctx = self as unknown as DedicatedWorkerGlobalScope;

type RecognizerInstance = Awaited<ReturnType<typeof loadAsr>>;
let recognizer: RecognizerInstance | null = null;

function postOut(msg: AsrOutbound): void {
  ctx.postMessage(msg);
}

ctx.addEventListener('message', async (ev: MessageEvent<AsrInbound>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'init') {
      recognizer = await loadAsr(msg.modelId, {
        base: msg.baseUrl,
        progress: (fraction) => {
          postOut({ type: 'load_progress', fraction });
        },
      });
      const mod = await asrRuntime();
      postOut({
        type: 'initialized',
        wasmBuild,
        memoryMB: Number(memoryMB(mod).toFixed(1)),
      });
    } else if (msg.type === 'recognize') {
      if (!recognizer) {
        throw new Error('ASR recognizer not initialized');
      }
      const { samples } = normalizeSpeechRms(msg.pcmInt16);
      const audioDurationMs = Math.round((samples.length / 16_000) * 1000);

      const t0 = performance.now();
      const raw = JSON.parse(recognizer.recognize(samples)) as {
        sel?: string;
        ctc?: string;
        kana?: string;
      };
      const inferTimeMs = performance.now() - t0;

      const text = (raw.sel && raw.sel.trim().length > 0 ? raw.sel : raw.ctc ?? '').trim();
      const kana = (raw.kana ?? '').trim();
      const rtfx = inferTimeMs > 0 ? audioDurationMs / inferTimeMs : 0;

      postOut({
        type: 'result',
        turnId: msg.turnId,
        result: {
          text,
          kana,
          audioDurationMs,
          inferTimeMs: Number(inferTimeMs.toFixed(1)),
          rtfx: Number(rtfx.toFixed(2)),
        },
      });
    }
  } catch (err) {
    postOut({
      type: 'error',
      turnId: msg.type === 'recognize' ? msg.turnId : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

postOut({ type: 'ready' });
