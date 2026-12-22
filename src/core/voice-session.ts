import captureWorkletUrl from '../audio/capture-worklet.ts?worker&url';
import { AudioPlayer } from '../audio/audio-player';
import { MicManager } from '../audio/mic-manager';
import {
  DEFAULT_VAD_CONFIG,
  type AsrInbound,
  type AsrOutbound,
  type AsrResult,
  type AudioProfileMode,
  type DialogueError,
  type DialogueState,
  type RuntimeDiagnostics,
  type TtsInbound,
  type TtsOutbound,
  type TurnMetrics,
  type VadInbound,
  type VadOutbound,
  type WorkletInbound,
  type WorkletOutbound,
} from '../types';
import { streamChatCompletion } from '../llm/openai-client';
import type { UserSettings } from '../ui/settings-store';
import {
  DialogueEngine,
  type AsrPort,
  type LlmStreamFn,
  type TtsPort,
  type VadPort,
} from './dialogue-engine';
import { WakeLockManager } from './wake-lock';
import { WorkerBridge } from './worker-bridge';

export interface VoiceSessionCallbacks {
  onStateChange?: (next: DialogueState, prev: DialogueState) => void;
  onLoadProgress?: (info: { asr: number; tts: number; label: string }) => void;
  onDiagnostics?: (diag: RuntimeDiagnostics & { ttsWarmupMs?: number; inputSampleRate?: number; rnnoiseEnabled?: boolean }) => void;
  onMicLevel?: (rmsDbfs: number) => void;
  onUserTranscript?: (turnId: number, result: AsrResult, combinedWithFiller: boolean) => void;
  onAssistantDelta?: (turnId: number, delta: string, fullText: string) => void;
  onAssistantDone?: (turnId: number, fullText: string, interrupted: boolean) => void;
  onMetrics?: (metrics: TurnMetrics) => void;
  onFillerHeld?: (result: AsrResult) => void;
  onMicReconnectNeeded?: (reason: string) => void;
  onMicRecovered?: () => void;
  onError?: (error: DialogueError) => void;
}

/**
 * オウム返し（Step 0 実機ベンチ）用のダミー LLM ストリーム。
 * "[音声認識] テキスト: <text> / 読み: <kana>" から <text> を抽出してそのまま返す。
 */
const ECHO_LLM_STREAM: LlmStreamFn = async function* (messages) {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const match = lastUser.match(/\[音声認識\]\s*テキスト:\s*([\s\S]*?)\s*\/\s*読み:/);
  const text = (match?.[1] ?? lastUser).trim();
  if (text.length > 0) {
    yield text;
  }
};

/**
 * AudioContext / CaptureWorklet / MessageChannel / 3 Workers / MicManager /
 * WakeLockManager / DialogueEngine を統合管理する通話セッションオーケストレーター。
 */
export class VoiceSession {
  private readonly callbacks: VoiceSessionCallbacks;
  private readonly wakeLock = new WakeLockManager();
  private readonly mic: MicManager;

  private settings: UserSettings;
  private running = false;
  private starting = false;
  private disposed = false;
  private workersReady = false;
  private sessionGen = 0;
  private lastState: DialogueState = 'IDLE';

  private audioCtx: AudioContext | null = null;
  private workletModuleLoaded = false;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private player: AudioPlayer | null = null;

  private vadBridge: WorkerBridge<VadInbound, VadOutbound> | null = null;
  private asrBridge: WorkerBridge<AsrInbound, AsrOutbound> | null = null;
  private ttsBridge: WorkerBridge<TtsInbound, TtsOutbound> | null = null;
  private engine: DialogueEngine | null = null;

  private unbindVisibility: (() => void) | null = null;
  private asrLoadFraction = 0;
  private ttsLoadFraction = 0;
  private diag: RuntimeDiagnostics & {
    ttsWarmupMs?: number;
    inputSampleRate?: number;
    rnnoiseEnabled?: boolean;
  } = {
    wasmBuild: 'simd',
  };

  constructor(initialSettings: UserSettings, callbacks: VoiceSessionCallbacks = {}) {
    this.settings = { ...initialSettings };
    this.callbacks = callbacks;

    this.mic = new MicManager({
      callbacks: {
        onTrackEnded: () => {
          if (!this.running) return;
          this.setWorkletEnabled(false);
          this.engine?.suspend();
          this.callbacks.onMicReconnectNeeded?.(
            'マイク接続が切断されました（Bluetooth 切替または OS による中断）。「マイク再接続」を押してください。',
          );
        },
        onTrackMuted: () => {
          if (!this.running) return;
          this.callbacks.onMicReconnectNeeded?.(
            'マイクが一時ミュートされました。音が戻らない場合は「マイク再接続」を押してください。',
          );
        },
        onTrackUnmuted: () => {
          if (!this.running) return;
          this.callbacks.onMicRecovered?.();
        },
      },
    });
  }

  get isRunning(): boolean {
    return this.running || this.starting;
  }

  get currentState(): DialogueState {
    return this.engine?.currentState ?? this.lastState;
  }

  private emitState(next: DialogueState): void {
    if (this.lastState === next) return;
    const prev = this.lastState;
    this.lastState = next;
    this.callbacks.onStateChange?.(next, prev);
  }

  updateSettings(next: UserSettings): void {
    const prevProfile = this.settings.audioProfile;
    const prevNs = this.settings.noiseSuppressionMode;
    this.settings = { ...next };

    this.engine?.updateConfig({
      llmConfig: {
        endpointUrl: next.endpointUrl,
        apiKey: next.apiKey,
        model: next.model,
        systemPrompt: next.systemPrompt,
      },
      bargeInEnabled: next.bargeInEnabled,
      fillerHoldMs: next.fillerHoldMs,
    });

    if (this.workersReady && this.vadBridge && prevNs !== next.noiseSuppressionMode) {
      this.vadBridge.post({
        type: 'set_noise_suppression',
        mode: next.noiseSuppressionMode,
      });
      this.diag.rnnoiseEnabled = next.noiseSuppressionMode !== 'off';
      this.callbacks.onDiagnostics?.({ ...this.diag });
    }

    if (this.running && prevProfile !== next.audioProfile) {
      void this.switchAudioProfile(next.audioProfile);
    }
  }

  clearHistory(): void {
    this.engine?.clearHistory();
  }

  async start(): Promise<void> {
    if (this.running || this.starting || this.disposed) return;

    this.starting = true;
    const gen = ++this.sessionGen;

    try {
      // 1. ユーザー操作コンテキスト内で AudioContext を生成・resume（Firefox 互換のため既定レート）
      if (!this.audioCtx) {
        this.audioCtx = new AudioContext();
        this.workletModuleLoaded = false;
        this.player = new AudioPlayer(this.audioCtx);
      }
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
      if (gen !== this.sessionGen || this.disposed) return;

      // 2. マイク取得（許可ダイアログ）
      let stream: MediaStream;
      try {
        stream = await this.mic.start(this.settings.audioProfile);
      } catch (err) {
        if (gen !== this.sessionGen || this.disposed) return;
        this.callbacks.onError?.({
          code: 'MIC_PERMISSION_DENIED',
          message: err instanceof Error ? err.message : 'マイクの取得に失敗しました',
          recoverable: true,
        });
        throw err;
      }

      if (gen !== this.sessionGen || this.disposed) {
        this.mic.stop();
        return;
      }

      // 3. 初回のみ Workers + AudioWorklet + DialogueEngine を初期化
      if (!this.workersReady) {
        this.emitState('LOADING');
        try {
          await this.initializePipeline(gen);
        } catch (err) {
          this.mic.stop();
          this.cleanupPipeline();
          if (gen !== this.sessionGen || this.disposed) return;
          this.callbacks.onError?.({
            code: 'MODEL_LOAD_FAILED',
            message: err instanceof Error ? err.message : 'モデルまたは Worker の初期化に失敗しました',
            recoverable: true,
          });
          this.emitState('ERROR');
          throw err;
        }
      }

      if (gen !== this.sessionGen || this.disposed) {
        this.mic.stop();
        return;
      }

      // 4. マイクストリームを AudioWorklet に接続（スピーカーへは直結しない）
      this.attachMicStreamToWorklet(stream);
      this.setWorkletEnabled(true);

      // 5. Wake Lock & visibilitychange 監視開始
      await this.wakeLock.acquire();
      if (gen !== this.sessionGen || this.disposed) {
        this.setWorkletEnabled(false);
        this.disconnectSourceNode();
        this.mic.stop();
        await this.wakeLock.release();
        return;
      }

      this.unbindVisibility?.();
      this.unbindVisibility = this.wakeLock.bindVisibilityLifecycle({
        onHidden: () => {
          if (!this.running || gen !== this.sessionGen) return;
          this.setWorkletEnabled(false);
          this.engine?.suspend();
        },
        onVisible: () => {
          if (!this.running || gen !== this.sessionGen) return;
          void this.handleVisibilityVisible(gen);
        },
      });

      this.running = true;
      this.engine?.start();
    } finally {
      if (gen === this.sessionGen) {
        this.starting = false;
      }
    }
  }

  async switchAudioProfile(profile: AudioProfileMode): Promise<void> {
    this.settings.audioProfile = profile;
    if (!this.running) return;
    const gen = this.sessionGen;
    try {
      this.setWorkletEnabled(false);
      const stream = await this.mic.switchProfile(profile);
      if (!this.running || gen !== this.sessionGen || document.visibilityState === 'hidden') {
        if (!this.running || gen !== this.sessionGen) {
          this.mic.stop();
        }
        return;
      }
      this.attachMicStreamToWorklet(stream);
      this.setWorkletEnabled(true);
    } catch (err) {
      if (!this.running || gen !== this.sessionGen) return;
      this.engine?.suspend();
      this.callbacks.onMicReconnectNeeded?.(
        `プロファイル切替に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async reconnectMic(): Promise<void> {
    if (!this.running || !this.audioCtx || !this.workletNode) return;
    const gen = this.sessionGen;
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }
    if (!this.running || gen !== this.sessionGen) return;

    const stream = await this.mic.reconnect();
    if (!this.running || gen !== this.sessionGen) {
      this.mic.stop();
      return;
    }

    this.attachMicStreamToWorklet(stream);
    this.setWorkletEnabled(true);
    await this.wakeLock.acquire();
    if (!this.running || gen !== this.sessionGen) return;
    this.engine?.resume();
  }

  async stop(): Promise<void> {
    const wasActive = this.running || this.starting;
    this.sessionGen++;
    this.running = false;
    this.starting = false;
    this.unbindVisibility?.();
    this.unbindVisibility = null;
    this.setWorkletEnabled(false);
    this.engine?.stop();
    this.disconnectSourceNode();
    this.mic.stop();
    await this.wakeLock.release();
    if (wasActive && !this.engine) {
      this.emitState('IDLE');
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
    this.cleanupPipeline();
    if (this.audioCtx) {
      await this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
      this.workletModuleLoaded = false;
    }
    this.player = null;
  }

  private cleanupPipeline(): void {
    this.disconnectSourceNode();
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      try {
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    this.engine?.dispose();
    this.engine = null;
    this.vadBridge?.terminate();
    this.asrBridge?.terminate();
    this.ttsBridge?.terminate();
    this.vadBridge = null;
    this.asrBridge = null;
    this.ttsBridge = null;
    this.workersReady = false;
  }

  private async handleVisibilityVisible(gen: number): Promise<void> {
    if (!this.running || gen !== this.sessionGen || !this.audioCtx) return;
    try {
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
    } catch {
      if (!this.running || gen !== this.sessionGen) return;
      this.callbacks.onMicReconnectNeeded?.(
        'オーディオ再生の再開にユーザー操作が必要です。「マイク再接続」を押してください。',
      );
      return;
    }

    if (!this.running || gen !== this.sessionGen || document.visibilityState !== 'visible') {
      return;
    }

    if (!this.mic.isTrackLive()) {
      this.callbacks.onMicReconnectNeeded?.(
        'バックグラウンド移行中にマイクが停止しました。「マイク再接続」を押してください。',
      );
      return;
    }

    this.setWorkletEnabled(true);
    this.engine?.resume();
  }

  private async initializePipeline(gen: number): Promise<void> {
    if (!this.audioCtx || !this.player) {
      throw new Error('AudioContext is not initialized');
    }

    this.asrLoadFraction = 0;
    this.ttsLoadFraction = 0;
    this.callbacks.onLoadProgress?.({ asr: 0, tts: 0, label: 'Worker とモデルを初期化中...' });

    // 1. AudioWorklet モジュール登録（同一 AudioContext に対して 1 回のみ）
    if (!this.workletModuleLoaded) {
      await this.audioCtx.audioWorklet.addModule(captureWorkletUrl);
      this.workletModuleLoaded = true;
    }
    if (gen !== this.sessionGen || this.disposed) {
      throw new Error('初期化がキャンセルされました');
    }

    const workletNode = new AudioWorkletNode(this.audioCtx, 'capture-worklet-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
    });
    workletNode.port.onmessage = (ev: MessageEvent<WorkletOutbound>) => {
      const msg = ev.data;
      if (msg.type === 'ready') {
        this.diag.inputSampleRate = msg.inputSampleRate;
        this.callbacks.onDiagnostics?.({ ...this.diag });
      } else if (msg.type === 'level') {
        this.callbacks.onMicLevel?.(msg.rmsDbfs);
      }
    };
    this.workletNode = workletNode;

    // 2. 3 Workers 起動と ready ハンドシェイク
    const vadBridge = new WorkerBridge<VadInbound, VadOutbound>(
      new Worker(new URL('../workers/vad.worker.ts', import.meta.url), { type: 'module' }),
      30_000,
    );
    const asrBridge = new WorkerBridge<AsrInbound, AsrOutbound>(
      new Worker(new URL('../workers/asr.worker.ts', import.meta.url), { type: 'module' }),
      30_000,
    );
    const ttsBridge = new WorkerBridge<TtsInbound, TtsOutbound>(
      new Worker(new URL('../workers/tts.worker.ts', import.meta.url), { type: 'module' }),
      30_000,
    );

    this.vadBridge = vadBridge;
    this.asrBridge = asrBridge;
    this.ttsBridge = ttsBridge;

    await Promise.all([
      vadBridge.waitUntilReady(),
      asrBridge.waitUntilReady(),
      ttsBridge.waitUntilReady(),
    ]);

    if (gen !== this.sessionGen || this.disposed) {
      throw new Error('初期化がキャンセルされました');
    }

    // 3. AudioWorklet <-> VAD Worker 1:1 MessageChannel 直結
    const channel = new MessageChannel();
    const attachMsg: WorkletInbound = { type: 'attach_vad_port', port: channel.port1 };
    workletNode.port.postMessage(attachMsg, [channel.port1]);

    const initCleanups: Array<() => void> = [];

    const vadInit = new Promise<void>((resolve, reject) => {
      initCleanups.push(
        vadBridge.onMessage((m) => {
          if (m.type === 'initialized') {
            this.diag.rnnoiseEnabled = m.rnnoiseEnabled;
            resolve();
          } else if (m.type === 'error') {
            reject(new Error(`VAD init failed: ${m.message}`));
          }
        }),
        vadBridge.onError((err) => reject(new Error(`VAD worker error: ${err.message}`))),
      );
    });

    const asrInit = new Promise<void>((resolve, reject) => {
      initCleanups.push(
        asrBridge.onMessage((m) => {
          if (m.type === 'load_progress') {
            this.asrLoadFraction = m.fraction;
            this.callbacks.onLoadProgress?.({
              asr: this.asrLoadFraction,
              tts: this.ttsLoadFraction,
              label: '音声認識 (chibi-asr) モデルをダウンロード中...',
            });
          } else if (m.type === 'initialized') {
            this.asrLoadFraction = 1;
            this.diag.wasmBuild = m.wasmBuild;
            this.diag.asrMemoryMB = m.memoryMB;
            this.callbacks.onLoadProgress?.({
              asr: 1,
              tts: this.ttsLoadFraction,
              label: 'モデル読み込み中...',
            });
            resolve();
          } else if (m.type === 'error') {
            reject(new Error(`ASR init failed: ${m.message}`));
          }
        }),
        asrBridge.onError((err) => reject(new Error(`ASR worker error: ${err.message}`))),
      );
    });

    const ttsInit = new Promise<void>((resolve, reject) => {
      initCleanups.push(
        ttsBridge.onMessage((m) => {
          if (m.type === 'load_progress') {
            this.ttsLoadFraction = m.fraction;
            this.callbacks.onLoadProgress?.({
              asr: this.asrLoadFraction,
              tts: this.ttsLoadFraction,
              label: '音声合成 (chibi-tts) モデルをダウンロード中...',
            });
          } else if (m.type === 'initialized') {
            this.ttsLoadFraction = 1;
            this.diag.wasmBuild = m.wasmBuild;
            this.diag.ttsMemoryMB = m.memoryMB;
            this.diag.ttsWarmupMs = m.warmupMs;
            this.callbacks.onLoadProgress?.({
              asr: this.asrLoadFraction,
              tts: 1,
              label: 'モデル準備完了',
            });
            resolve();
          } else if (m.type === 'error') {
            reject(new Error(`TTS init failed: ${m.message}`));
          }
        }),
        ttsBridge.onError((err) => reject(new Error(`TTS worker error: ${err.message}`))),
      );
    });

    vadBridge.post(
      {
        type: 'init',
        wasmUrl: new URL(`${import.meta.env.BASE_URL}wasm/silero_vad_v5.onnx`, window.location.href).href,
        config: DEFAULT_VAD_CONFIG,
        audioPort: channel.port2,
        noiseSuppressionMode: this.settings.noiseSuppressionMode,
      },
      [channel.port2],
    );
    asrBridge.post({ type: 'init', modelId: 'chibi-asr' });
    ttsBridge.post({ type: 'init', modelId: 'chibi-tts', voice: this.settings.ttsVoice });

    try {
      await Promise.all([vadInit, asrInit, ttsInit]);
    } finally {
      for (const unsub of initCleanups) unsub();
    }

    if (gen !== this.sessionGen || this.disposed) {
      throw new Error('初期化がキャンセルされました');
    }

    this.callbacks.onDiagnostics?.({ ...this.diag });

    // 4. DialogueEngine 構築（話者切替・オウム返しモードをリアルタイム反映）
    const vadPort: VadPort = {
      onMessage: (l) => vadBridge.onMessage(l),
      setSpeaking: (isSpeaking) => vadBridge.post({ type: 'set_speaking', isSpeaking }),
      resetState: () => vadBridge.post({ type: 'reset_state' }),
    };
    const asrPort: AsrPort = {
      onMessage: (l) => asrBridge.onMessage(l),
      recognize: (turnId, pcmInt16) =>
        asrBridge.post({ type: 'recognize', turnId, pcmInt16 }, [pcmInt16.buffer]),
    };
    const ttsPort: TtsPort = {
      onMessage: (l) => ttsBridge.onMessage(l),
      speak: (turnId, seq, text) =>
        ttsBridge.post({ type: 'speak', turnId, seq, text, voice: this.settings.ttsVoice }),
      cancel: (turnId) => ttsBridge.post({ type: 'cancel', turnId }),
    };

    const dynamicLlmStream: LlmStreamFn = (messages, config, signal) => {
      if (this.settings.mode === 'echo') {
        return ECHO_LLM_STREAM(messages, config, signal);
      }
      return streamChatCompletion({ messages, config, signal });
    };

    this.engine = new DialogueEngine({
      vad: vadPort,
      asr: asrPort,
      tts: ttsPort,
      player: this.player,
      llmConfig: {
        endpointUrl: this.settings.endpointUrl,
        apiKey: this.settings.apiKey,
        model: this.settings.model,
        systemPrompt: this.settings.systemPrompt,
      },
      bargeInEnabled: this.settings.bargeInEnabled,
      fillerHoldMs: this.settings.fillerHoldMs,
      llmStreamFn: dynamicLlmStream,
      callbacks: {
        onStateChange: (next) => this.emitState(next),
        onUserTranscript: (turnId, result, combined) =>
          this.callbacks.onUserTranscript?.(turnId, result, combined),
        onAssistantDelta: (turnId, delta, full) =>
          this.callbacks.onAssistantDelta?.(turnId, delta, full),
        onAssistantDone: (turnId, full, interrupted) =>
          this.callbacks.onAssistantDone?.(turnId, full, interrupted),
        onMetrics: (m) => this.callbacks.onMetrics?.(m),
        onFillerHeld: (r) => this.callbacks.onFillerHeld?.(r),
        onError: (e) => this.callbacks.onError?.(e),
      },
    });

    this.workersReady = true;
  }

  private attachMicStreamToWorklet(stream: MediaStream): void {
    if (!this.audioCtx || !this.workletNode) return;
    this.disconnectSourceNode();
    this.sourceNode = this.audioCtx.createMediaStreamSource(stream);
    this.sourceNode.connect(this.workletNode);
  }

  private disconnectSourceNode(): void {
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }
  }

  private setWorkletEnabled(enabled: boolean): void {
    if (!this.workletNode) return;
    const msg: WorkletInbound = { type: 'set_enabled', enabled };
    this.workletNode.port.postMessage(msg);
  }
}
