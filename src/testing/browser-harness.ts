import { DEFAULT_VAD_CONFIG } from '../types/config';
import type {
  AsrInbound,
  AsrOutbound,
  TtsInbound,
  TtsOutbound,
  VadInbound,
  VadOutbound,
  VadPortMessage,
} from '../types/messages';
import { WorkerBridge } from '../core/worker-bridge';
import { SILERO_V5_FRAME_SAMPLES } from '../vad/silero-vad-adapter';
import { generateSyntheticDialogue16k, type SynthesizeSpeechFn } from './synthetic-dialogue';

interface SegmentReport {
  index: number;
  reason: 'end_of_speech' | 'soft_split' | 'hard_split';
  durationMs: number;
  asrText: string;
  asrKana: string;
  asrInferMs: number;
  asrRtfx: number;
  ttsInferMs?: number;
  ttsRtfx?: number;
  ttsSamples?: number;
  ttsDrained?: boolean;
}

export interface BrowserBenchReport {
  status: 'ok' | 'error';
  crossOriginIsolated: boolean;
  wasmBuild?: 'relaxed' | 'simd';
  asrMemoryMB?: number;
  ttsMemoryMB?: number;
  ttsWarmupMs?: number;
  syntheticDurationMs?: number;
  syntheticTimeline?: Array<{ label: string; kind: string; startMs: number; endMs: number; text?: string }>;
  vadSpeechStartCount: number;
  segments: SegmentReport[];
  assertions: {
    passed: boolean;
    expectedMinSegments: number;
    actualSegments: number;
    allSegmentsTranscribed: boolean;
    allTtsDrained: boolean;
    notes: string[];
  };
  errors: string[];
  totalElapsedMs: number;
}

declare global {
  interface Window {
    __BENCH_RESULT__?: BrowserBenchReport;
  }
}

const logEl = document.getElementById('log');
function log(msg: string): void {
  if (logEl) {
    logEl.textContent += `${msg}\n`;
  }
  console.log('[harness]', msg);
}

async function runHarness(): Promise<void> {
  const tStart = performance.now();
  const report: BrowserBenchReport = {
    status: 'ok',
    crossOriginIsolated: window.crossOriginIsolated,
    vadSpeechStartCount: 0,
    segments: [],
    assertions: {
      passed: false,
      expectedMinSegments: 4, // ケース1(結合1) + ケース2(分割2) + ケース3(結合1) = 4セグメント想定
      actualSegments: 0,
      allSegmentsTranscribed: false,
      allTtsDrained: false,
      notes: [],
    },
    errors: [],
    totalElapsedMs: 0,
  };

  let vadBridge: WorkerBridge<VadInbound, VadOutbound> | null = null;
  let asrBridge: WorkerBridge<AsrInbound, AsrOutbound> | null = null;
  let ttsBridge: WorkerBridge<TtsInbound, TtsOutbound> | null = null;

  try {
    log('1. Spawning VAD / ASR / TTS Workers...');
    vadBridge = new WorkerBridge<VadInbound, VadOutbound>(
      new Worker(new URL('../workers/vad.worker.ts', import.meta.url), { type: 'module' }),
      30_000,
    );
    asrBridge = new WorkerBridge<AsrInbound, AsrOutbound>(
      new Worker(new URL('../workers/asr.worker.ts', import.meta.url), { type: 'module' }),
      30_000,
    );
    ttsBridge = new WorkerBridge<TtsInbound, TtsOutbound>(
      new Worker(new URL('../workers/tts.worker.ts', import.meta.url), { type: 'module' }),
      30_000,
    );

    await Promise.all([
      vadBridge.waitUntilReady(),
      asrBridge.waitUntilReady(),
      ttsBridge.waitUntilReady(),
    ]);
    log('All workers ready.');

    const channel = new MessageChannel();

    const vadInitDone = new Promise<void>((resolve, reject) => {
      vadBridge!.onMessage((m) => {
        if (m.type === 'initialized') resolve();
        if (m.type === 'error') reject(new Error(`VAD init error: ${m.message}`));
      });
    });
    const asrInitDone = new Promise<void>((resolve, reject) => {
      asrBridge!.onMessage((m) => {
        if (m.type === 'initialized') {
          report.wasmBuild = m.wasmBuild;
          report.asrMemoryMB = m.memoryMB;
          resolve();
        }
        if (m.type === 'error') reject(new Error(`ASR init error: ${m.message}`));
      });
    });
    const ttsInitDone = new Promise<void>((resolve, reject) => {
      ttsBridge!.onMessage((m) => {
        if (m.type === 'initialized') {
          report.ttsWarmupMs = m.warmupMs;
          report.ttsMemoryMB = m.memoryMB;
          resolve();
        }
        if (m.type === 'error') reject(new Error(`TTS init error: ${m.message}`));
      });
    });

    vadBridge.post(
      {
        type: 'init',
        wasmUrl: new URL(`${import.meta.env.BASE_URL}wasm/silero_vad_v5.onnx`, window.location.href).href,
        config: DEFAULT_VAD_CONFIG,
        audioPort: channel.port2,
      },
      [channel.port2],
    );
    asrBridge.post({ type: 'init', modelId: 'chibi-asr' });
    ttsBridge.post({ type: 'init', modelId: 'chibi-tts', voice: 'mio' });

    await Promise.all([vadInitDone, asrInitDone, ttsInitDone]);
    log(
      `Workers initialized. build=${report.wasmBuild}, ASR=${report.asrMemoryMB}MB, TTS=${report.ttsMemoryMB}MB, warmup=${report.ttsWarmupMs}ms`,
    );

    // 2. 既存 TTS Worker を使って合成音声を生成（メインスレッド二重ロード回避）
    log('2. Synthesizing human-like filler + pause dialogue via TTS Worker (yamato)...');
    let synthTurnId = 10_000;
    const synthesizeViaWorker: SynthesizeSpeechFn = (text, voice) => {
      const id = ++synthTurnId;
      return new Promise((resolve, reject) => {
        const unsub = ttsBridge!.onMessage((m) => {
          if (m.type === 'chunk' && m.turnId === id) {
            unsub();
            resolve({ pcm: m.pcm24k, sampleRate: m.sampleRate });
          } else if (m.type === 'error' && m.turnId === id) {
            unsub();
            reject(new Error(m.message));
          }
        });
        ttsBridge!.post({ type: 'speak', turnId: id, seq: 0, text, voice });
      });
    };

    const synth = await generateSyntheticDialogue16k(synthesizeViaWorker);
    report.syntheticDurationMs = synth.totalDurationMs;
    report.syntheticTimeline = synth.timeline;
    log(`Synthesized ${synth.totalDurationMs}ms of 16kHz dialogue.`);

    // 3. VAD -> ASR -> TTS ループバック配線
    let turnCounter = 0;
    const pendingTurns = new Map<number, Promise<void>>();
    const pendingResolvers = new Map<number, () => void>();
    const segByTurn = new Map<number, SegmentReport>();

    const vadFlushed = new Promise<void>((resolve) => {
      vadBridge!.onMessage((m) => {
        if (m.type === 'flushed') resolve();
      });
    });

    vadBridge.onMessage((m) => {
      if (m.type === 'speech_start') {
        report.vadSpeechStartCount++;
        log(`[VAD] speech_start @ ${Math.round(m.timestampMs)}ms`);
      } else if (m.type === 'speech_segment') {
        const turnId = ++turnCounter;
        const seg: SegmentReport = {
          index: turnId,
          reason: m.reason,
          durationMs: m.durationMs,
          asrText: '',
          asrKana: '',
          asrInferMs: 0,
          asrRtfx: 0,
        };
        report.segments.push(seg);
        segByTurn.set(turnId, seg);

        const p = new Promise<void>((resolve) => {
          pendingResolvers.set(turnId, resolve);
        });
        pendingTurns.set(turnId, p);

        log(`[VAD] speech_segment #${turnId} (${m.reason}, ${m.durationMs}ms) -> ASR`);
        asrBridge!.post({ type: 'recognize', turnId, pcmInt16: m.pcmInt16 }, [m.pcmInt16.buffer]);
      } else if (m.type === 'error') {
        report.errors.push(`VAD: ${m.message}`);
      }
    });

    asrBridge.onMessage((m) => {
      if (m.type === 'result') {
        const seg = segByTurn.get(m.turnId);
        if (seg) {
          seg.asrText = m.result.text;
          seg.asrKana = m.result.kana;
          seg.asrInferMs = m.result.inferTimeMs;
          seg.asrRtfx = m.result.rtfx;
        }
        log(
          `[ASR #${m.turnId}] "${m.result.text}" (${m.result.kana}) [${m.result.inferTimeMs}ms, RTFx=${m.result.rtfx}]`,
        );
        if (m.result.text.length > 0) {
          ttsBridge!.post({ type: 'speak', turnId: m.turnId, seq: 0, text: m.result.text, voice: 'mio' });
        } else {
          pendingResolvers.get(m.turnId)?.();
        }
      } else if (m.type === 'error') {
        report.errors.push(`ASR: ${m.message}`);
        if (m.turnId !== undefined) pendingResolvers.get(m.turnId)?.();
      }
    });

    ttsBridge.onMessage((m) => {
      if ('turnId' in m && m.turnId !== undefined && m.turnId >= 10_000) return; // 合成ステップの残余メッセージは無視
      if (m.type === 'chunk') {
        const seg = segByTurn.get(m.turnId);
        if (seg) {
          seg.ttsInferMs = m.inferTimeMs;
          seg.ttsRtfx = m.rtfx;
          seg.ttsSamples = m.pcm24k.length;
        }
        log(`[TTS #${m.turnId}] synthesized ${m.pcm24k.length} samples [${m.inferTimeMs}ms, RTFx=${m.rtfx}]`);
      } else if (m.type === 'turn_drained') {
        const seg = segByTurn.get(m.turnId);
        if (seg) seg.ttsDrained = true;
        pendingResolvers.get(m.turnId)?.();
      } else if (m.type === 'error') {
        report.errors.push(`TTS: ${m.message}`);
        if (m.turnId !== undefined) pendingResolvers.get(m.turnId)?.();
      }
    });

    // 4. 512サンプルフレームを MessageChannel 直結で投入
    log('3. Streaming 512-sample frames into VAD Worker via MessageChannel...');
    const totalFrames = Math.floor(synth.pcm16k.length / SILERO_V5_FRAME_SAMPLES);
    for (let f = 0; f < totalFrames; f++) {
      const start = f * SILERO_V5_FRAME_SAMPLES;
      const frame = new Float32Array(SILERO_V5_FRAME_SAMPLES);
      frame.set(synth.pcm16k.subarray(start, start + SILERO_V5_FRAME_SAMPLES));
      const msg: VadPortMessage = {
        type: 'audio_frame',
        pcm16k: frame,
        timestampMs: f * 32,
      };
      channel.port1.postMessage(msg, [frame.buffer]);
      if (f % 16 === 0) {
        await new Promise<void>((r) => setTimeout(r, 2));
      }
    }

    // 決定的な flush ハンドシェイクで全 VAD フレーム消化を待機
    vadBridge.post({ type: 'flush' });
    await vadFlushed;
    await Promise.all(pendingTurns.values());

    // 5. 自動アサーション
    report.assertions.actualSegments = report.segments.length;
    report.assertions.allSegmentsTranscribed =
      report.segments.length > 0 && report.segments.every((s) => s.asrText.length > 0);
    report.assertions.allTtsDrained =
      report.segments.length > 0 && report.segments.every((s) => s.ttsDrained === true);

    if (report.segments.length < report.assertions.expectedMinSegments) {
      report.assertions.notes.push(
        `Expected >= ${report.assertions.expectedMinSegments} segments, got ${report.segments.length}`,
      );
    }
    report.assertions.passed =
      report.errors.length === 0 &&
      report.segments.length >= report.assertions.expectedMinSegments &&
      report.assertions.allSegmentsTranscribed &&
      report.assertions.allTtsDrained;
  } catch (err) {
    report.status = 'error';
    report.errors.push(err instanceof Error ? err.message : String(err));
  } finally {
    vadBridge?.terminate();
    asrBridge?.terminate();
    ttsBridge?.terminate();
    report.totalElapsedMs = Math.round(performance.now() - tStart);
    window.__BENCH_RESULT__ = report;
    log('=== DONE ===');
    log(JSON.stringify(report, null, 2));
  }
}

void runHarness();
