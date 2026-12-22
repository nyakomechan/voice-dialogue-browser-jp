import { describe, expect, it } from 'vitest';
import { LlmRequestError, streamChatCompletion } from '../../src/llm/openai-client';
import type { LlmConfig } from '../../src/types';

const BASE_CONFIG: LlmConfig = {
  endpointUrl: 'https://mock.local/v1/chat/completions',
  apiKey: 'test-key',
  model: 'gpt-4o-mini',
  systemPrompt: 'sys',
};

function makeSseResponse(chunks: Uint8Array[], status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(c);
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('streamChatCompletion', () => {
  it('parses SSE deltas with CRLF, multibyte UTF-8 split, and trailing line without newline', async () => {
    const encoder = new TextEncoder();
    const ssePayload = [
      ': keep-alive\r\n\r\n',
      'data: {"choices":[{"delta":{"content":"大阪の"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"content":"天気は晴れです。"}}]}', // 末尾改行なし
    ].join('');

    const fullBytes = encoder.encode(ssePayload);
    const splitPoints = [19, 43, 62, 95, fullBytes.length];
    const chunks: Uint8Array[] = [];
    let prev = 0;
    for (const pt of splitPoints) {
      chunks.push(fullBytes.slice(prev, pt));
      prev = pt;
    }

    const fetchMock: typeof fetch = async () => makeSseResponse(chunks);
    const tokens: string[] = [];
    for await (const delta of streamChatCompletion({
      config: BASE_CONFIG,
      messages: [{ role: 'user', content: '天気は？' }],
      fetchImpl: fetchMock,
    })) {
      tokens.push(delta);
    }

    expect(tokens.join('')).toBe('大阪の天気は晴れです。');
  });

  it('throws LlmRequestError on HTTP error status and wraps network errors', async () => {
    const fetch401: typeof fetch = async () =>
      new Response('{"error":"unauthorized"}', { status: 401 });

    await expect(async () => {
      for await (const _ of streamChatCompletion({
        config: BASE_CONFIG,
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: fetch401,
      })) {
        // noop
      }
    }).rejects.toThrow(LlmRequestError);

    const fetchNetworkErr: typeof fetch = async () => {
      throw new TypeError('Failed to fetch');
    };

    try {
      for await (const _ of streamChatCompletion({
        config: BASE_CONFIG,
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: fetchNetworkErr,
      })) {
        // noop
      }
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(LlmRequestError);
      expect((err as LlmRequestError).isNetworkError).toBe(true);
    }
  });

  it('wakes up a pending reader.read() immediately when AbortController aborts externally', async () => {
    const ac = new AbortController();
    const encoder = new TextEncoder();
    const fetchMock: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"最初"}}]}\n\n'));
          // 2個目を送らずにストリームを詰まらせる
        },
      });
      return new Response(stream, { status: 200 });
    };

    const collected: string[] = [];
    // 最初のチャンク消費後に reader.read() で待機しているタイミングで外部から abort する
    setTimeout(() => ac.abort(), 20);

    await expect(async () => {
      for await (const delta of streamChatCompletion({
        config: BASE_CONFIG,
        messages: [{ role: 'user', content: 'hi' }],
        signal: ac.signal,
        fetchImpl: fetchMock,
      })) {
        collected.push(delta);
      }
    }).rejects.toThrow(/abort/i);

    expect(collected).toEqual(['最初']);
  });
});
