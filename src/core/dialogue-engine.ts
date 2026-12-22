import { streamChatCompletion } from '../llm/openai-client';
import { SentenceSplitter } from '../llm/sentence-splitter';
import { sanitizeForTts } from '../llm/tts-sanitizer';
import type {
  AsrInbound,
  AsrOutbound,
  AsrResult,
  ChatMessage,
  DialogueError,
  DialogueState,
  LlmConfig,
  TtsInbound,
  TtsOutbound,
  TurnMetrics,
  VadInbound,
  VadOutbound,
} from '../types';
import type { WorkerBridge } from './worker-bridge';

export interface VadPort {
  onMessage(listener: (msg: VadOutbound) => void): () => void;
  setSpeaking(isSpeaking: boolean): void;
  resetState(): void;
}

export interface AsrPort {
  onMessage(listener: (msg: AsrOutbound) => void): () => void;
  recognize(turnId: number, pcmInt16: Int16Array): void;
}

export interface TtsPort {
  onMessage(listener: (msg: TtsOutbound) => void): () => void;
  speak(turnId: number, seq: number, text: string): void;
  cancel(turnId: number): void;
}

export interface AudioPlayerPort {
  enqueuePcm(pcm: Float32Array, sampleRate?: number): void;
  stopWithFade(fadeMs?: number): void;
  onDrain(cb: () => void): void;
  readonly isPlaying: boolean;
}

export type LlmStreamFn = (
  messages: ChatMessage[],
  config: LlmConfig,
  signal: AbortSignal,
) => AsyncIterable<string>;

export interface DialogueEngineCallbacks {
  onStateChange?: (next: DialogueState, prev: DialogueState) => void;
  onUserTranscript?: (turnId: number, result: AsrResult, combinedWithFiller: boolean) => void;
  onAssistantDelta?: (turnId: number, delta: string, fullText: string) => void;
  onAssistantDone?: (turnId: number, fullText: string, interrupted: boolean) => void;
  onMetrics?: (metrics: TurnMetrics) => void;
  onError?: (error: DialogueError) => void;
  onFillerHeld?: (result: AsrResult) => void;
}

export interface DialogueEngineOptions {
  vad: VadPort;
  asr: AsrPort;
  tts: TtsPort;
  player: AudioPlayerPort;
  llmConfig: LlmConfig;
  bargeInEnabled?: boolean;
  /** フィラー単独発話の保留時間（ms）。0 で無効。既定 1200 ms。 */
  fillerHoldMs?: number;
  /** 会話履歴の最大メッセージ数（system プロンプト除く）。既定 20。 */
  maxHistoryMessages?: number;
  /** テスト用 DI: LLM ストリーム関数（省略時は streamChatCompletion を使用）。 */
  llmStreamFn?: LlmStreamFn;
  /** テスト用 DI: 現在時刻（ms）。 */
  now?: () => number;
  callbacks?: DialogueEngineCallbacks;
}

/**
 * 既存の WorkerBridge インスタンス群から DialogueEngine 用のポート群を生成する。
 */
export function createDialoguePortsFromBridges(bridges: {
  vad: WorkerBridge<VadInbound, VadOutbound>;
  asr: WorkerBridge<AsrInbound, AsrOutbound>;
  tts: WorkerBridge<TtsInbound, TtsOutbound>;
}): { vad: VadPort; asr: AsrPort; tts: TtsPort } {
  return {
    vad: {
      onMessage: (listener) => bridges.vad.onMessage(listener),
      setSpeaking: (isSpeaking) => bridges.vad.post({ type: 'set_speaking', isSpeaking }),
      resetState: () => bridges.vad.post({ type: 'reset_state' }),
    },
    asr: {
      onMessage: (listener) => bridges.asr.onMessage(listener),
      recognize: (turnId, pcmInt16) =>
        bridges.asr.post({ type: 'recognize', turnId, pcmInt16 }, [pcmInt16.buffer]),
    },
    tts: {
      onMessage: (listener) => bridges.tts.onMessage(listener),
      speak: (turnId, seq, text) => bridges.tts.post({ type: 'speak', turnId, seq, text }),
      cancel: (turnId) => bridges.tts.post({ type: 'cancel', turnId }),
    },
  };
}

/**
 * 単独フィラー判定用パターン（句読点・空白を除いた正規化後）。
 * Step 0 実測で観測された「あえっと」「んー」「あー」「えっと」「あのー」「そのー」等を網羅する。
 */
const FILLER_TOKENS_HIRA = [
  'んー',
  'ん',
  'あー',
  'あ',
  'えー',
  'えーと',
  'えっと',
  'えと',
  'あのー',
  'あの',
  'そのー',
  'その',
  'うーん',
  'うん',
  'うー',
  'まあ',
  'まー',
  'ええと',
  'えーっと',
];

const FILLER_TOKENS_KANA = [
  'ンー',
  'ン',
  'アー',
  'ア',
  'エー',
  'エート',
  'エット',
  'エト',
  'アノー',
  'アノ',
  'ソノー',
  'ソノ',
  'ウーン',
  'ウン',
  'ウー',
  'マア',
  'マー',
  'エエト',
  'エーット',
];

const FILLER_HIRA_RE = new RegExp(`^(?:${FILLER_TOKENS_HIRA.join('|')}){1,3}$`);
const FILLER_KANA_RE = new RegExp(`^(?:${FILLER_TOKENS_KANA.join('|')}){1,3}$`);
const STRIP_PUNCT_RE = /[\s\u3000、。,.!?！？…・ー～~]+/g;
const STRIP_LIGHT_PUNCT_RE = /[\s\u3000、。,.!?！？…・]+/g;

/**
 * 音声認識結果がフィラー単独の短い発話かどうかを判定する。
 */
export function isFillerOnlyUtterance(text: string, kana = ''): boolean {
  const cleanText = text.replace(STRIP_LIGHT_PUNCT_RE, '');
  const cleanKana = kana.replace(STRIP_LIGHT_PUNCT_RE, '');

  if (cleanText.length === 0 && cleanKana.length === 0) {
    return false;
  }

  if (cleanText.length > 10 || cleanKana.length > 12) {
    return false;
  }

  if (cleanText.length > 0 && FILLER_HIRA_RE.test(cleanText)) {
    return true;
  }
  if (cleanKana.length > 0 && FILLER_KANA_RE.test(cleanKana)) {
    return true;
  }

  const bareText = text.replace(STRIP_PUNCT_RE, '');
  const bareKana = kana.replace(STRIP_PUNCT_RE, '');
  if (bareText.length > 0 && bareText.length <= 6 && FILLER_HIRA_RE.test(bareText)) {
    return true;
  }
  if (bareKana.length > 0 && bareKana.length <= 8 && FILLER_KANA_RE.test(bareKana)) {
    return true;
  }

  return false;
}

export function formatAsrForLlm(text: string, kana: string): string {
  return `[音声認識] テキスト: ${text} / 読み: ${kana}`;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted'))
  );
}

interface PendingFiller {
  text: string;
  kana: string;
  vadEndAt: number;
}

export class DialogueEngine {
  private readonly vad: VadPort;
  private readonly asr: AsrPort;
  private readonly tts: TtsPort;
  private readonly player: AudioPlayerPort;
  private readonly llmStreamFn: LlmStreamFn;
  private readonly now: () => number;
  private readonly callbacks: DialogueEngineCallbacks;
  private readonly maxHistoryMessages: number;

  private llmConfig: LlmConfig;
  private bargeInEnabled: boolean;
  private fillerHoldMs: number;

  private state: DialogueState = 'IDLE';
  private activeTurnId = 0;
  private history: ChatMessage[] = [];

  private llmAbortController: AbortController | null = null;
  private llmStreamDone = true;
  private ttsSentenceCount = 0;
  private ttsTurnDrained = true;
  private assistantTurnCommitted = true;
  private pendingUserMessage: ChatMessage | null = null;
  private currentAssistantText = '';
  private currentMetrics: TurnMetrics | null = null;

  private pendingFiller: PendingFiller | null = null;
  private fillerTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly unsubscribes: Array<() => void> = [];
  private disposed = false;

  constructor(options: DialogueEngineOptions) {
    this.vad = options.vad;
    this.asr = options.asr;
    this.tts = options.tts;
    this.player = options.player;
    this.llmConfig = { ...options.llmConfig };
    this.bargeInEnabled = options.bargeInEnabled ?? true;
    this.fillerHoldMs = options.fillerHoldMs ?? 1_200;
    this.maxHistoryMessages = options.maxHistoryMessages ?? 20;
    this.llmStreamFn =
      options.llmStreamFn ??
      ((messages, config, signal) => streamChatCompletion({ messages, config, signal }));
    this.now = options.now ?? (() => performance.now());
    this.callbacks = options.callbacks ?? {};

    this.unsubscribes.push(
      this.vad.onMessage((msg) => this.handleVadMessage(msg)),
      this.asr.onMessage((msg) => this.handleAsrMessage(msg)),
      this.tts.onMessage((msg) => this.handleTtsMessage(msg)),
    );

    this.player.onDrain(() => {
      this.maybeFinishSpeaking();
    });
  }

  get currentState(): DialogueState {
    return this.state;
  }

  get currentTurnId(): number {
    return this.activeTurnId;
  }

  get conversationHistory(): readonly ChatMessage[] {
    return this.history;
  }

  updateConfig(patch: {
    llmConfig?: Partial<LlmConfig>;
    bargeInEnabled?: boolean;
    fillerHoldMs?: number;
  }): void {
    if (patch.llmConfig) {
      this.llmConfig = { ...this.llmConfig, ...patch.llmConfig };
    }
    if (patch.bargeInEnabled !== undefined) {
      this.bargeInEnabled = patch.bargeInEnabled;
    }
    if (patch.fillerHoldMs !== undefined) {
      this.fillerHoldMs = patch.fillerHoldMs;
    }
  }

  clearHistory(): void {
    this.history = [];
  }

  setLoading(): void {
    this.transitionTo('LOADING');
  }

  start(): void {
    if (this.disposed) return;
    this.clearPendingFiller();
    this.vad.resetState();
    this.vad.setSpeaking(false);
    this.transitionTo('LISTENING');
  }

  /**
   * 画面非表示・マイク切断時などの安全中断（SUSPENDED へ遷移）。
   */
  suspend(): void {
    if (this.disposed) return;
    this.clearPendingFiller();
    const cancelledTurn = this.activeTurnId;
    this.activeTurnId++;
    this.abortActiveLlm();
    this.player.stopWithFade(20);
    this.tts.cancel(cancelledTurn);
    this.vad.setSpeaking(false);
    this.resetTurnPlaybackFlags();
    this.transitionTo('SUSPENDED');
  }

  /**
   * SUSPENDED / ERROR からの復帰。
   */
  resume(): void {
    if (this.disposed) return;
    this.clearPendingFiller();
    this.vad.resetState();
    this.vad.setSpeaking(false);
    this.transitionTo('LISTENING');
  }

  stop(): void {
    if (this.disposed) return;
    this.clearPendingFiller();
    const cancelledTurn = this.activeTurnId;
    this.activeTurnId++;
    this.abortActiveLlm();
    this.player.stopWithFade(20);
    this.tts.cancel(cancelledTurn);
    this.vad.setSpeaking(false);
    this.resetTurnPlaybackFlags();
    this.transitionTo('IDLE');
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
    for (const unsub of this.unsubscribes) {
      unsub();
    }
    this.unsubscribes.length = 0;
  }

  private transitionTo(next: DialogueState): void {
    if (this.state === next) return;
    const prev = this.state;
    this.state = next;
    this.callbacks.onStateChange?.(next, prev);
  }

  private abortActiveLlm(): void {
    if (this.llmAbortController) {
      this.llmAbortController.abort();
      this.llmAbortController = null;
    }
  }

  private resetTurnPlaybackFlags(): void {
    this.llmStreamDone = true;
    this.ttsSentenceCount = 0;
    this.ttsTurnDrained = true;
    this.assistantTurnCommitted = true;
    this.pendingUserMessage = null;
    this.currentAssistantText = '';
  }

  private clearPendingFiller(): void {
    if (this.fillerTimer !== null) {
      clearTimeout(this.fillerTimer);
      this.fillerTimer = null;
    }
    this.pendingFiller = null;
  }

  private scheduleFillerExpiry(timeoutMs: number): void {
    if (this.fillerTimer !== null) {
      clearTimeout(this.fillerTimer);
      this.fillerTimer = null;
    }
    if (!this.pendingFiller) return;
    this.fillerTimer = setTimeout(() => {
      this.fillerTimer = null;
      this.pendingFiller = null;
    }, timeoutMs);
  }

  private pauseFillerTimerWithSafetyNet(): void {
    if (!this.pendingFiller) return;
    // speech_start 後にノイズ棄却等で speech_segment が来ない場合に備え、安全上限タイマーを張る
    const safetyMs = Math.max(this.fillerHoldMs * 3, 5_000);
    this.scheduleFillerExpiry(safetyMs);
  }

  // ============================================================
  // VAD Event Handling
  // ============================================================
  private handleVadMessage(msg: VadOutbound): void {
    if (this.disposed) return;

    if (msg.type === 'error') {
      this.emitError('WORKER_CRASHED', `VAD error: ${msg.message}`, true);
      return;
    }

    if (msg.type === 'speech_start') {
      // フィラー保留中に次の発話が始まったら、発話中に消えないよう安全上限タイマーへ延長
      if (this.pendingFiller) {
        this.pauseFillerTimerWithSafetyNet();
      }
      return;
    }

    if (msg.type === 'barge_in') {
      if (this.state === 'SPEAKING' && this.bargeInEnabled) {
        this.executeBargeIn();
      }
      return;
    }

    if (msg.type === 'speech_segment') {
      if (
        this.state === 'IDLE' ||
        this.state === 'LOADING' ||
        this.state === 'SUSPENDED' ||
        this.state === 'ERROR'
      ) {
        return;
      }

      // 半二重モード（bargeInEnabled === false）時は SPEAKING 中の割り込みを無視
      if (this.state === 'SPEAKING' && !this.bargeInEnabled) {
        return;
      }

      if (this.state === 'SPEAKING') {
        this.executeBargeIn();
      } else if (this.state === 'THINKING') {
        // THINKING 中に新しい発話が届いたら、先に activeTurnId を進めてから進行中ターンを中断
        const cancelledTurn = this.activeTurnId;
        this.activeTurnId++;
        this.abortActiveLlm();
        this.player.stopWithFade(20);
        this.tts.cancel(cancelledTurn);
        this.resetTurnPlaybackFlags();
      }

      if (this.pendingFiller) {
        this.pauseFillerTimerWithSafetyNet();
      }

      this.activeTurnId++;
      const turnId = this.activeTurnId;
      this.currentMetrics = {
        turnId,
        vadEndAt: this.now(),
      };
      this.transitionTo('THINKING');
      this.asr.recognize(turnId, msg.pcmInt16);
    }
  }

  /**
   * 仕様準拠の Barge-in 5 ステップ:
   * 1. turnId++（旧ターン無効化）
   * 2. LLM AbortController.abort()
   * 3. AudioPlayer.stopWithFade(20)
   * 4. TTS Worker cancel(oldTurnId)
   * 5. VAD state はリセットせず setSpeaking(false) のみ送り LISTENING へ遷移
   */
  private executeBargeIn(): void {
    const interruptedTurnId = this.activeTurnId;
    const partialText = this.currentAssistantText.trim();
    const shouldCommitPartial = !this.assistantTurnCommitted && partialText.length > 0;
    const pendingUser = this.pendingUserMessage;

    // Step 1
    this.activeTurnId++;
    // Step 2
    this.abortActiveLlm();
    // Step 3
    this.player.stopWithFade(20);
    // Step 4
    this.tts.cancel(interruptedTurnId);

    if (shouldCommitPartial) {
      if (pendingUser) {
        this.pushHistory(pendingUser);
      }
      this.pushHistory({ role: 'assistant', content: partialText });
      this.callbacks.onAssistantDone?.(interruptedTurnId, partialText, true);
    }

    this.clearPendingFiller();
    this.resetTurnPlaybackFlags();

    // Step 5: vad.resetState() は絶対に呼ばない
    this.vad.setSpeaking(false);
    this.transitionTo('LISTENING');
  }

  // ============================================================
  // ASR Event Handling
  // ============================================================
  private handleAsrMessage(msg: AsrOutbound): void {
    if (this.disposed) return;

    if (msg.type === 'error') {
      if (msg.turnId !== undefined && msg.turnId !== this.activeTurnId) {
        return;
      }
      this.clearPendingFiller();
      this.emitError('WORKER_CRASHED', `ASR error: ${msg.message}`, true);
      if (this.state === 'THINKING') {
        this.transitionTo('LISTENING');
      }
      return;
    }

    if (msg.type !== 'result') return;

    // 旧ターンの遅延 ASR 応答を破棄
    if (msg.turnId !== this.activeTurnId) {
      return;
    }

    const result = msg.result;
    const trimmedText = result.text.trim();
    const trimmedKana = result.kana.trim();

    if (this.currentMetrics && this.currentMetrics.turnId === msg.turnId) {
      this.currentMetrics.asrDoneAt = this.now();
      this.currentMetrics.asrRtfx = result.rtfx;
    }

    // 無音・空認識の場合は保留フィラーのタイマーを再開して LISTENING へ戻す
    if (trimmedText.length === 0 && trimmedKana.length === 0) {
      if (this.pendingFiller) {
        this.scheduleFillerExpiry(this.fillerHoldMs);
      }
      this.transitionTo('LISTENING');
      return;
    }

    // フィラー単独発話の保留判定（連続フィラーも結合して保留）
    if (this.fillerHoldMs > 0 && isFillerOnlyUtterance(trimmedText, trimmedKana)) {
      const mergedText = this.pendingFiller
        ? `${this.pendingFiller.text} ${trimmedText}`
        : trimmedText;
      const mergedKana = this.pendingFiller
        ? `${this.pendingFiller.kana} ${trimmedKana}`
        : trimmedKana;

      this.pendingFiller = {
        text: mergedText,
        kana: mergedKana,
        vadEndAt: this.currentMetrics?.vadEndAt ?? this.now(),
      };
      this.callbacks.onFillerHeld?.(result);

      this.scheduleFillerExpiry(this.fillerHoldMs);
      this.transitionTo('LISTENING');
      return;
    }

    // 保留中のフィラーがあれば本発話と結合して LLM へ渡す
    let combinedWithFiller = false;
    let finalText = trimmedText;
    let finalKana = trimmedKana;

    if (this.pendingFiller) {
      finalText = `${this.pendingFiller.text} ${trimmedText}`.trim();
      finalKana = `${this.pendingFiller.kana} ${trimmedKana}`.trim();
      combinedWithFiller = true;
      this.clearPendingFiller();
    }

    const effectiveResult: AsrResult = {
      ...result,
      text: finalText,
      kana: finalKana,
    };

    this.callbacks.onUserTranscript?.(msg.turnId, effectiveResult, combinedWithFiller);
    void this.runLlmTurn(msg.turnId, finalText, finalKana);
  }

  // ============================================================
  // LLM Streaming -> SentenceSplitter -> Sanitizer -> TTS
  // ============================================================
  private async runLlmTurn(turnId: number, userText: string, userKana: string): Promise<void> {
    if (turnId !== this.activeTurnId || this.disposed) return;

    const userMsg: ChatMessage = { role: 'user', content: formatAsrForLlm(userText, userKana) };
    const messages: ChatMessage[] = [];
    if (this.llmConfig.systemPrompt.trim().length > 0) {
      messages.push({ role: 'system', content: this.llmConfig.systemPrompt });
    }
    messages.push(...this.history, userMsg);

    const abortController = new AbortController();
    this.llmAbortController = abortController;
    this.llmStreamDone = false;
    this.ttsSentenceCount = 0;
    this.ttsTurnDrained = false;
    this.assistantTurnCommitted = false;
    this.pendingUserMessage = userMsg;
    this.currentAssistantText = '';

    const splitter = new SentenceSplitter();
    let seq = 0;
    let firstTokenRecorded = false;

    const dispatchSentence = (rawSentence: string) => {
      if (turnId !== this.activeTurnId) return;
      const sanitized = sanitizeForTts(rawSentence);
      if (sanitized.length === 0) return;

      this.ttsSentenceCount++;
      this.ttsTurnDrained = false;
      this.tts.speak(turnId, seq++, sanitized);
    };

    try {
      for await (const delta of this.llmStreamFn(messages, this.llmConfig, abortController.signal)) {
        if (turnId !== this.activeTurnId || abortController.signal.aborted || this.disposed) {
          return;
        }

        if (!firstTokenRecorded) {
          firstTokenRecorded = true;
          if (this.currentMetrics && this.currentMetrics.turnId === turnId) {
            this.currentMetrics.llmFirstTokenAt = this.now();
          }
        }

        this.currentAssistantText += delta;
        this.callbacks.onAssistantDelta?.(turnId, delta, this.currentAssistantText);

        const sentences = splitter.push(delta);
        for (const s of sentences) {
          dispatchSentence(s);
        }
      }

      if (turnId !== this.activeTurnId || abortController.signal.aborted || this.disposed) {
        return;
      }

      for (const tail of splitter.flush()) {
        dispatchSentence(tail);
      }

      this.llmStreamDone = true;
      if (this.llmAbortController === abortController) {
        this.llmAbortController = null;
      }

      const fullReply = this.currentAssistantText.trim();
      this.assistantTurnCommitted = true;
      if (fullReply.length > 0) {
        if (this.pendingUserMessage) {
          this.pushHistory(this.pendingUserMessage);
          this.pendingUserMessage = null;
        }
        this.pushHistory({ role: 'assistant', content: fullReply });
      } else {
        this.pendingUserMessage = null;
      }
      this.callbacks.onAssistantDone?.(turnId, fullReply, false);

      // サニタイズ後に読み上げる文が 0 件だった場合は SPEAKING に入らず LISTENING へ戻る
      if (this.ttsSentenceCount === 0) {
        this.ttsTurnDrained = true;
        if (this.currentMetrics && this.currentMetrics.turnId === turnId) {
          this.callbacks.onMetrics?.({ ...this.currentMetrics });
        }
        this.resetTurnPlaybackFlags();
        this.vad.setSpeaking(false);
        this.transitionTo('LISTENING');
      } else {
        this.maybeFinishSpeaking();
      }
    } catch (err) {
      if (this.llmAbortController === abortController) {
        this.llmAbortController = null;
      }
      if (turnId !== this.activeTurnId || abortController.signal.aborted || isAbortError(err)) {
        return;
      }

      this.resetTurnPlaybackFlags();
      this.vad.setSpeaking(false);
      this.emitError(
        'LLM_REQUEST_FAILED',
        err instanceof Error ? err.message : String(err),
        true,
      );
      this.transitionTo('LISTENING');
    }
  }

  // ============================================================
  // TTS Event Handling
  // ============================================================
  private handleTtsMessage(msg: TtsOutbound): void {
    if (this.disposed) return;

    if (msg.type === 'error') {
      if (msg.turnId !== undefined && msg.turnId !== this.activeTurnId) {
        return;
      }
      const failedTurnId = this.activeTurnId;
      this.activeTurnId++;
      this.abortActiveLlm();
      this.player.stopWithFade(20);
      this.tts.cancel(failedTurnId);
      this.resetTurnPlaybackFlags();
      this.emitError('WORKER_CRASHED', `TTS error: ${msg.message}`, true);
      if (this.state === 'SPEAKING' || this.state === 'THINKING') {
        this.vad.setSpeaking(false);
        this.transitionTo('LISTENING');
      }
      return;
    }

    if (msg.type === 'chunk') {
      // 旧ターンの TTS チャンクは絶対に再生せず破棄
      if (msg.turnId !== this.activeTurnId) {
        return;
      }

      const tNow = this.now();
      if (this.currentMetrics && this.currentMetrics.turnId === msg.turnId) {
        if (this.currentMetrics.ttsFirstChunkAt === undefined) {
          this.currentMetrics.ttsFirstChunkAt = tNow;
          this.currentMetrics.ttsRtfx = msg.rtfx;
        }
        if (this.currentMetrics.audioFirstPlayAt === undefined) {
          this.currentMetrics.audioFirstPlayAt = tNow;
          this.callbacks.onMetrics?.({ ...this.currentMetrics });
        }
      }

      if (this.state !== 'SPEAKING') {
        this.vad.setSpeaking(true);
        this.transitionTo('SPEAKING');
      }

      this.player.enqueuePcm(msg.pcm24k, msg.sampleRate);
      return;
    }

    if (msg.type === 'turn_drained') {
      if (msg.turnId !== this.activeTurnId) {
        return;
      }
      this.ttsTurnDrained = true;
      this.maybeFinishSpeaking();
    }
  }

  private maybeFinishSpeaking(): void {
    if (this.disposed) return;
    if (this.state !== 'SPEAKING' && this.state !== 'THINKING') return;
    if (!this.llmStreamDone || !this.ttsTurnDrained || this.player.isPlaying) {
      return;
    }

    this.resetTurnPlaybackFlags();
    this.vad.setSpeaking(false);
    this.transitionTo('LISTENING');
  }

  private pushHistory(msg: ChatMessage): void {
    this.history.push(msg);
    if (this.history.length > this.maxHistoryMessages) {
      this.history.splice(0, this.history.length - this.maxHistoryMessages);
    }
  }

  private emitError(code: DialogueError['code'], message: string, recoverable: boolean): void {
    this.callbacks.onError?.({ code, message, recoverable });
  }
}
