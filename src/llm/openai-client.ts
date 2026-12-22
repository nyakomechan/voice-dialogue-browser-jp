import type { ChatMessage, LlmConfig } from '../types';

export class LlmRequestError extends Error {
  readonly status?: number;
  readonly isNetworkError: boolean;

  constructor(message: string, options?: { status?: number; isNetworkError?: boolean; cause?: unknown }) {
    super(message);
    this.name = 'LlmRequestError';
    this.status = options?.status;
    this.isNetworkError = options?.isNetworkError ?? false;
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

export interface StreamChatOptions {
  config: LlmConfig;
  messages: ChatMessage[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

interface OpenAiStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
    };
    finish_reason?: string | null;
  }>;
}

function createAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted'))
  );
}

/**
 * OpenAI 互換 /v1/chat/completions (stream: true) から SSE テキストデルタを逐次 yield する。
 * AbortSignal による待機中 read() の即時解除と、UTF-8 マルチバイト分断に安全な TextDecoder(stream: true) に対応。
 */
export async function* streamChatCompletion(
  options: StreamChatOptions,
): AsyncGenerator<string, void, unknown> {
  const { config, messages, signal, fetchImpl = fetch } = options;

  if (signal?.aborted) {
    throw createAbortError();
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (config.apiKey.trim().length > 0) {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }

  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    stream: true,
  };
  if (config.temperature !== undefined) {
    body.temperature = config.temperature;
  }
  if (config.maxTokens !== undefined) {
    body.max_tokens = config.maxTokens;
  }

  let response: Response;
  try {
    response = await fetchImpl(config.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      throw err;
    }
    throw new LlmRequestError(
      `LLM への接続に失敗しました（ネットワークまたは CORS 設定を確認してください）: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { isNetworkError: true, cause: err },
    );
  }

  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.text()).slice(0, 300);
    } catch {
      // ignore body read error
    }
    throw new LlmRequestError(
      `LLM API エラー (HTTP ${response.status})${detail ? `: ${detail}` : ''}`,
      { status: response.status, isNetworkError: false },
    );
  }

  if (!response.body) {
    throw new LlmRequestError('LLM API レスポンスにストリームボディが含まれていません');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let lineBuffer = '';
  let doneReceived = false;

  // 待機中の reader.read() を外部 abort で即座に解除する
  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (!doneReceived) {
      if (signal?.aborted) {
        throw createAbortError();
      }

      const { value, done } = await reader.read();

      if (signal?.aborted) {
        throw createAbortError();
      }

      if (done) {
        lineBuffer += decoder.decode();
        break;
      }

      lineBuffer += decoder.decode(value, { stream: true });

      let newlineIdx = lineBuffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const rawLine = lineBuffer.slice(0, newlineIdx).replace(/\r$/, '');
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        newlineIdx = lineBuffer.indexOf('\n');

        const parsed = parseSseDataLine(rawLine);
        if (parsed === 'DONE') {
          doneReceived = true;
          break;
        }
        if (parsed !== null && parsed.length > 0) {
          yield parsed;
        }
      }
    }

    // 末尾に改行がないままストリーム終了した場合の残余行処理
    if (!doneReceived && lineBuffer.trim().length > 0) {
      const parsed = parseSseDataLine(lineBuffer.replace(/\r$/, ''));
      if (parsed !== null && parsed !== 'DONE' && parsed.length > 0) {
        yield parsed;
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
}

function parseSseDataLine(line: string): string | 'DONE' | null {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith(':')) {
    return null;
  }
  if (!trimmed.startsWith('data:')) {
    return null;
  }

  const payload = trimmed.slice(5).trim();
  if (payload === '[DONE]') {
    return 'DONE';
  }
  if (payload.length === 0) {
    return null;
  }

  try {
    const json = JSON.parse(payload) as OpenAiStreamChunk;
    const content = json.choices?.[0]?.delta?.content;
    return typeof content === 'string' ? content : null;
  } catch {
    return null;
  }
}
