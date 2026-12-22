import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DialogueEngine,
  formatAsrForLlm,
  isFillerOnlyUtterance,
  type AsrPort,
  type AudioPlayerPort,
  type LlmStreamFn,
  type TtsPort,
  type VadPort,
} from '../../src/core/dialogue-engine';
import type {
  AsrOutbound,
  ChatMessage,
  DialogueError,
  DialogueState,
  LlmConfig,
  TtsOutbound,
  VadOutbound,
} from '../../src/types';

const TEST_LLM_CONFIG: LlmConfig = {
  endpointUrl: 'https://mock.local/v1/chat/completions',
  apiKey: 'mock',
  model: 'mock-model',
  systemPrompt: 'あなたは音声アシスタントです。',
};

function createMockPorts() {
  const events: string[] = [];
  const vadListeners = new Set<(m: VadOutbound) => void>();
  const asrListeners = new Set<(m: AsrOutbound) => void>();
  const ttsListeners = new Set<(m: TtsOutbound) => void>();
  let drainCb: (() => void) | null = null;
  let playing = false;

  const vad: VadPort & { emit: (m: VadOutbound) => void } = {
    onMessage: (fn) => {
      vadListeners.add(fn);
      return () => vadListeners.delete(fn);
    },
    setSpeaking: (isSpeaking) => events.push(`vad.setSpeaking(${isSpeaking})`),
    resetState: () => events.push('vad.resetState()'),
    emit: (m) => {
      for (const fn of vadListeners) fn(m);
    },
  };

  const asr: AsrPort & { emit: (m: AsrOutbound) => void; calls: Array<{ turnId: number }> } = {
    calls: [],
    onMessage: (fn) => {
      asrListeners.add(fn);
      return () => asrListeners.delete(fn);
    },
    recognize: (turnId) => {
      asr.calls.push({ turnId });
      events.push(`asr.recognize(${turnId})`);
    },
    emit: (m) => {
      for (const fn of asrListeners) fn(m);
    },
  };

  const tts: TtsPort & {
    emit: (m: TtsOutbound) => void;
    speaks: Array<{ turnId: number; seq: number; text: string }>;
  } = {
    speaks: [],
    onMessage: (fn) => {
      ttsListeners.add(fn);
      return () => ttsListeners.delete(fn);
    },
    speak: (turnId, seq, text) => {
      tts.speaks.push({ turnId, seq, text });
      events.push(`tts.speak(${turnId},${seq},${text})`);
    },
    cancel: (turnId) => events.push(`tts.cancel(${turnId})`),
    emit: (m) => {
      for (const fn of ttsListeners) fn(m);
    },
  };

  const player: AudioPlayerPort & { triggerDrain: () => void } = {
    enqueuePcm: () => {
      playing = true;
      events.push('player.enqueuePcm()');
    },
    stopWithFade: (fadeMs = 20) => {
      playing = false;
      events.push(`player.stopWithFade(${fadeMs})`);
    },
    onDrain: (cb) => {
      drainCb = cb;
    },
    get isPlaying() {
      return playing;
    },
    triggerDrain: () => {
      playing = false;
      drainCb?.();
    },
  };

  return { events, vad, asr, tts, player };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('isFillerOnlyUtterance', () => {
  it('identifies standalone Japanese fillers and rejects real utterances', () => {
    expect(isFillerOnlyUtterance('あえっと', 'アエット')).toBe(true);
    expect(isFillerOnlyUtterance('んー', 'ンー')).toBe(true);
    expect(isFillerOnlyUtterance('あー、えっと', 'アーエット')).toBe(true);
    expect(isFillerOnlyUtterance('今日の天気は？', 'キョウノテンキハ？')).toBe(false);
    expect(isFillerOnlyUtterance('', '')).toBe(false);
  });
});

describe('DialogueEngine', () => {
  it('completes a full turn: LISTENING -> THINKING -> SPEAKING -> LISTENING and formats ASR for LLM', async () => {
    const { vad, asr, tts, player } = createMockPorts();
    const states: DialogueState[] = [];
    let capturedMessages: ChatMessage[] = [];

    const llmStreamFn: LlmStreamFn = async function* (messages) {
      capturedMessages = messages;
      yield '大阪は晴れです。';
      yield '傘はいりませんよ！';
    };

    const engine = new DialogueEngine({
      vad,
      asr,
      tts,
      player,
      llmConfig: TEST_LLM_CONFIG,
      llmStreamFn,
      callbacks: {
        onStateChange: (next) => states.push(next),
      },
    });

    engine.start();
    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 100 });
    expect(engine.currentState).toBe('THINKING');

    const turnId = asr.calls[0]!.turnId;
    asr.emit({
      type: 'result',
      turnId,
      result: { text: '今日の大阪の天気は？', kana: 'キョウノオオサカノテンキハ？', audioDurationMs: 1000, inferTimeMs: 100, rtfx: 10 },
    });

    await flushMicrotasks();

    expect(capturedMessages[0]).toEqual({ role: 'system', content: TEST_LLM_CONFIG.systemPrompt });
    expect(capturedMessages[1]).toEqual({
      role: 'user',
      content: formatAsrForLlm('今日の大阪の天気は？', 'キョウノオオサカノテンキハ？'),
    });
    expect(tts.speaks).toEqual([
      { turnId, seq: 0, text: '大阪は晴れです。' },
      { turnId, seq: 1, text: '傘はいりませんよ！' },
    ]);

    tts.emit({ type: 'chunk', turnId, seq: 0, pcm24k: new Float32Array(240), sampleRate: 24000, inferTimeMs: 10, rtfx: 20 });
    expect(engine.currentState).toBe('SPEAKING');

    tts.emit({ type: 'chunk', turnId, seq: 1, pcm24k: new Float32Array(240), sampleRate: 24000, inferTimeMs: 10, rtfx: 20 });
    tts.emit({ type: 'turn_drained', turnId });
    expect(engine.currentState).toBe('SPEAKING');

    player.triggerDrain();
    expect(engine.currentState).toBe('LISTENING');
    expect(states).toEqual(['LISTENING', 'THINKING', 'SPEAKING', 'LISTENING']);
  });

  it('executes Barge-in 5 steps in exact order without resetting VAD state and discards stale turn chunks', async () => {
    const { events, vad, asr, tts, player } = createMockPorts();
    let aborted = false;

    const llmStreamFn: LlmStreamFn = async function* (_messages, _cfg, signal) {
      signal.addEventListener('abort', () => {
        aborted = true;
        events.push('llm.abort()');
      });
      yield 'まずは最初の文です。';
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    };

    const engine = new DialogueEngine({
      vad,
      asr,
      tts,
      player,
      llmConfig: TEST_LLM_CONFIG,
      llmStreamFn,
    });

    engine.start();
    events.length = 0;

    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 100 });
    const oldTurnId = asr.calls[0]!.turnId;
    asr.emit({
      type: 'result',
      turnId: oldTurnId,
      result: { text: '長く説明して', kana: 'ナガクセツメイシテ', audioDurationMs: 1000, inferTimeMs: 100, rtfx: 10 },
    });

    await flushMicrotasks();
    tts.emit({ type: 'chunk', turnId: oldTurnId, seq: 0, pcm24k: new Float32Array(240), sampleRate: 24000, inferTimeMs: 10, rtfx: 20 });
    expect(engine.currentState).toBe('SPEAKING');

    events.length = 0;
    vad.emit({ type: 'barge_in', timestampMs: 1200 });

    expect(aborted).toBe(true);
    expect(engine.currentState).toBe('LISTENING');
    expect(engine.currentTurnId).toBeGreaterThan(oldTurnId);
    expect(events).toEqual([
      'llm.abort()',
      'player.stopWithFade(20)',
      `tts.cancel(${oldTurnId})`,
      'vad.setSpeaking(false)',
    ]);

    events.length = 0;
    tts.emit({ type: 'chunk', turnId: oldTurnId, seq: 1, pcm24k: new Float32Array(240), sampleRate: 24000, inferTimeMs: 10, rtfx: 20 });
    expect(events).toEqual([]);
    expect(engine.currentState).toBe('LISTENING');
  });

  it('does not duplicate assistant history or onAssistantDone when Barge-in happens after LLM stream finishes', async () => {
    const { vad, asr, tts, player } = createMockPorts();
    const doneCalls: Array<{ text: string; interrupted: boolean }> = [];

    const engine = new DialogueEngine({
      vad,
      asr,
      tts,
      player,
      llmConfig: TEST_LLM_CONFIG,
      llmStreamFn: async function* () {
        yield 'これはテストです。';
      },
      callbacks: {
        onAssistantDone: (_id, text, interrupted) => doneCalls.push({ text, interrupted }),
      },
    });

    engine.start();
    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 100 });
    const t1 = asr.calls[0]!.turnId;
    asr.emit({
      type: 'result',
      turnId: t1,
      result: { text: 'テストして', kana: 'テストシテ', audioDurationMs: 1000, inferTimeMs: 100, rtfx: 10 },
    });

    await flushMicrotasks(); // LLM ストリーム完了済み
    tts.emit({ type: 'chunk', turnId: t1, seq: 0, pcm24k: new Float32Array(240), sampleRate: 24000, inferTimeMs: 10, rtfx: 20 });
    expect(engine.currentState).toBe('SPEAKING');

    // LLM 完了後の再生中に Barge-in
    vad.emit({ type: 'barge_in', timestampMs: 1500 });

    expect(doneCalls).toEqual([{ text: 'これはテストです。', interrupted: false }]);
    expect(engine.conversationHistory).toHaveLength(2);
    expect(engine.conversationHistory.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('cancels in-flight THINKING turn without leaving dangling user history on re-speech or LLM error', async () => {
    const { vad, asr, tts, player } = createMockPorts();
    let callCount = 0;
    const errors: DialogueError[] = [];

    const llmStreamFn: LlmStreamFn = async function* (_messages, _cfg, signal) {
      callCount++;
      if (callCount === 1) {
        // Turn 1: 待機中に再発話でキャンセルされる
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return;
      }
      if (callCount === 2) {
        // Turn 2: LLM エラー
        throw new Error('HTTP 500');
      }
      yield '正常な応答です。';
    };

    const engine = new DialogueEngine({
      vad,
      asr,
      tts,
      player,
      llmConfig: TEST_LLM_CONFIG,
      llmStreamFn,
      callbacks: {
        onError: (e) => errors.push(e),
      },
    });

    engine.start();

    // Turn 1: LLM 実行中に再発話でキャンセル
    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 100 });
    asr.emit({
      type: 'result',
      turnId: asr.calls[0]!.turnId,
      result: { text: '中断される発話', kana: 'チュウダンサレルハツワ', audioDurationMs: 1000, inferTimeMs: 100, rtfx: 10 },
    });
    await flushMicrotasks();

    // Turn 2: LLM エラーで失敗
    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 100 });
    asr.emit({
      type: 'result',
      turnId: asr.calls[1]!.turnId,
      result: { text: 'エラーになる発話', kana: 'エラーニナルハツワ', audioDurationMs: 1000, inferTimeMs: 100, rtfx: 10 },
    });
    await flushMicrotasks();

    expect(errors).toHaveLength(1);
    expect(errors[0]!.code).toBe('LLM_REQUEST_FAILED');
    expect(engine.currentState).toBe('LISTENING');
    expect(engine.conversationHistory).toHaveLength(0);

    // Turn 3: 正常完了 -> 履歴は Turn 3 の user + assistant のみ
    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 100 });
    asr.emit({
      type: 'result',
      turnId: asr.calls[2]!.turnId,
      result: { text: '成功する発話', kana: 'セイコウスルハツワ', audioDurationMs: 1000, inferTimeMs: 100, rtfx: 10 },
    });
    await flushMicrotasks();

    expect(engine.conversationHistory.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(engine.conversationHistory[0]!.content).toContain('成功する発話');
  });

  it('does not deadlock in SPEAKING when TTS emits fewer chunks than dispatched sentences', async () => {
    const { vad, asr, tts, player } = createMockPorts();

    const engine = new DialogueEngine({
      vad,
      asr,
      tts,
      player,
      llmConfig: TEST_LLM_CONFIG,
      llmStreamFn: async function* () {
        yield '1文目です。2文目です。';
      },
    });

    engine.start();
    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 100 });
    const t1 = asr.calls[0]!.turnId;
    asr.emit({
      type: 'result',
      turnId: t1,
      result: { text: 'こんにちは', kana: 'コンニチハ', audioDurationMs: 1000, inferTimeMs: 100, rtfx: 10 },
    });
    await flushMicrotasks();

    expect(tts.speaks).toHaveLength(2);
    // 1チャンクのみ返って turn_drained になった場合でもデッドロックしないこと
    tts.emit({ type: 'chunk', turnId: t1, seq: 0, pcm24k: new Float32Array(240), sampleRate: 24000, inferTimeMs: 10, rtfx: 20 });
    tts.emit({ type: 'turn_drained', turnId: t1 });
    player.triggerDrain();

    expect(engine.currentState).toBe('LISTENING');
  });

  it('cleans up active turn and aborts LLM when TTS worker emits an error mid-turn', async () => {
    const { events, vad, asr, tts, player } = createMockPorts();
    let aborted = false;

    const engine = new DialogueEngine({
      vad,
      asr,
      tts,
      player,
      llmConfig: TEST_LLM_CONFIG,
      llmStreamFn: async function* (_m, _c, signal) {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        yield '最初の文です。';
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });

    engine.start();
    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 100 });
    const t1 = asr.calls[0]!.turnId;
    asr.emit({
      type: 'result',
      turnId: t1,
      result: { text: 'テスト', kana: 'テスト', audioDurationMs: 1000, inferTimeMs: 100, rtfx: 10 },
    });
    await flushMicrotasks();

    events.length = 0;
    tts.emit({ type: 'error', turnId: t1, message: 'synthesis failed' });

    expect(aborted).toBe(true);
    expect(engine.currentState).toBe('LISTENING');
    expect(engine.currentTurnId).toBeGreaterThan(t1);
    expect(events).toContain('player.stopWithFade(20)');
    expect(events).toContain(`tts.cancel(${t1})`);
  });

  it('holds standalone filler utterances, combines them, and expires safely if speech_start has no segment', async () => {
    vi.useFakeTimers();
    const { vad, asr, tts, player } = createMockPorts();
    const llmCalls: string[] = [];

    const engine = new DialogueEngine({
      vad,
      asr,
      tts,
      player,
      llmConfig: TEST_LLM_CONFIG,
      fillerHoldMs: 1200,
      llmStreamFn: async function* (messages) {
        llmCalls.push(messages[messages.length - 1]!.content);
        yield '空いていますよ。';
      },
    });

    engine.start();

    // Case A: フィラー後に speech_start が来たが speech_segment が来ない -> 安全タイマーで失効
    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 500 });
    asr.emit({
      type: 'result',
      turnId: asr.calls[0]!.turnId,
      result: { text: 'んー', kana: 'ンー', audioDurationMs: 500, inferTimeMs: 50, rtfx: 10 },
    });
    vad.emit({ type: 'speech_start', timestampMs: 1000 });
    vi.advanceTimersByTime(6_000); // 安全上限（5000ms）超過で破棄

    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 1000 });
    asr.emit({
      type: 'result',
      turnId: asr.calls[1]!.turnId,
      result: { text: '今日の天気は？', kana: 'キョウノテンキハ？', audioDurationMs: 1000, inferTimeMs: 100, rtfx: 10 },
    });
    await vi.runAllTimersAsync();
    // 失効した古いフィラー「んー」は結合されないこと
    expect(llmCalls[0]).toBe(formatAsrForLlm('今日の天気は？', 'キョウノテンキハ？'));

    // ターン完了させる
    tts.emit({ type: 'turn_drained', turnId: asr.calls[1]!.turnId });
    player.triggerDrain();

    // Case B: フィラー後に 750ms で本発話 -> 正しく結合
    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(1600), durationMs: 800 });
    asr.emit({
      type: 'result',
      turnId: asr.calls[2]!.turnId,
      result: { text: 'あえっと', kana: 'アエット', audioDurationMs: 800, inferTimeMs: 100, rtfx: 8 },
    });
    vi.advanceTimersByTime(750);
    vad.emit({ type: 'speech_start', timestampMs: 8000 });
    vad.emit({ type: 'speech_segment', reason: 'end_of_speech', pcmInt16: new Int16Array(3200), durationMs: 2000 });
    asr.emit({
      type: 'result',
      turnId: asr.calls[3]!.turnId,
      result: { text: '明日の午後空いてる？', kana: 'アシタノゴゴアイテル？', audioDurationMs: 2000, inferTimeMs: 200, rtfx: 10 },
    });
    await vi.runAllTimersAsync();

    expect(llmCalls[1]).toBe(
      formatAsrForLlm('あえっと 明日の午後空いてる？', 'アエット アシタノゴゴアイテル？'),
    );
  });
});
