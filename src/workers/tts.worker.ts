/// <reference lib="webworker" />
import { build as wasmBuild, memoryMB } from 'chibi-runtime';
import { load as loadTts, runtime as ttsRuntime } from 'chibi-runtime/tts';
import type { ModelConfig } from '../types/config';
import type { TtsInbound, TtsOutbound } from '../types/messages';

const ctx = self as unknown as DedicatedWorkerGlobalScope;

type SpeakerInstance = Awaited<ReturnType<typeof loadTts>>;
let speaker: SpeakerInstance | null = null;
let defaultVoice: ModelConfig['ttsVoice'] = 'mio';

interface QueueItem {
  turnId: number;
  seq: number;
  text: string;
  voice?: ModelConfig['ttsVoice'];
}

const queue: QueueItem[] = [];
let processing = false;
let cancelledTurnId = -1;

function postOut(msg: TtsOutbound, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    ctx.postMessage(msg, transfer);
  } else {
    ctx.postMessage(msg);
  }
}

async function processQueue(): Promise<void> {
  if (processing) return;
  processing = true;
  let currentItem: QueueItem | undefined;

  try {
    while (queue.length > 0) {
      currentItem = queue.shift()!;
      if (currentItem.turnId <= cancelledTurnId) {
        currentItem = undefined;
        continue;
      }
      if (!speaker) throw new Error('TTS speaker not initialized');

      const trimmed = currentItem.text.trim();
      if (trimmed.length > 0) {
        const t0 = performance.now();
        // speed: 1 固定（倍速指定による読み飛ばし防止）
        const { audio, sampleRate } = speaker.speak(trimmed, {
          voice: currentItem.voice ?? defaultVoice,
          speed: 1,
        });
        const inferTimeMs = performance.now() - t0;

        if (currentItem.turnId <= cancelledTurnId) {
          currentItem = undefined;
          continue;
        }

        const pcmCopy = new Float32Array(audio);
        const audioDurationMs = (pcmCopy.length / sampleRate) * 1000;
        const rtfx = inferTimeMs > 0 ? audioDurationMs / inferTimeMs : 0;

        postOut(
          {
            type: 'chunk',
            turnId: currentItem.turnId,
            seq: currentItem.seq,
            pcm24k: pcmCopy,
            sampleRate,
            inferTimeMs: Number(inferTimeMs.toFixed(1)),
            rtfx: Number(rtfx.toFixed(2)),
          },
          [pcmCopy.buffer],
        );
      }

      const finishedTurnId = currentItem.turnId;
      currentItem = undefined;

      // 文間でイベントループへ制御を戻し、cancel / 追加 speak を取り込めるようにする
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      // 同一 turnId の残キューがなくキャンセルもされていなければ turn_drained を通知
      const hasMoreForTurn = queue.some((q) => q.turnId === finishedTurnId);
      if (!hasMoreForTurn && finishedTurnId > cancelledTurnId) {
        postOut({ type: 'turn_drained', turnId: finishedTurnId });
      }
    }
  } catch (err) {
    postOut({
      type: 'error',
      turnId: currentItem?.turnId,
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    processing = false;
  }
}

ctx.addEventListener('message', async (ev: MessageEvent<TtsInbound>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'init') {
      defaultVoice = msg.voice;
      speaker = await loadTts(msg.modelId, {
        base: msg.baseUrl,
        progress: (fraction) => {
          postOut({ type: 'load_progress', fraction });
        },
      });

      const tWarm = performance.now();
      speaker.speak('こんにちは。', { voice: defaultVoice, speed: 1 });
      const warmupMs = Number((performance.now() - tWarm).toFixed(1));

      const mod = await ttsRuntime();
      postOut({
        type: 'initialized',
        warmupMs,
        wasmBuild,
        memoryMB: Number(memoryMB(mod).toFixed(1)),
      });
    } else if (msg.type === 'speak') {
      if (msg.turnId <= cancelledTurnId) return;
      queue.push({ turnId: msg.turnId, seq: msg.seq, text: msg.text, voice: msg.voice });
      void processQueue();
    } else if (msg.type === 'cancel') {
      cancelledTurnId = Math.max(cancelledTurnId, msg.turnId);
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i]!.turnId <= cancelledTurnId) {
          queue.splice(i, 1);
        }
      }
    }
  } catch (err) {
    postOut({
      type: 'error',
      turnId: msg.type === 'speak' ? msg.turnId : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

postOut({ type: 'ready' });
