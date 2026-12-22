import { describe, expect, it, vi } from 'vitest';
import { WorkerBridge, type WorkerLike } from '../../src/core/worker-bridge';

class MockWorker implements WorkerLike {
  private readonly messageHandlers = new Set<(ev: MessageEvent) => void>();
  private readonly errorHandlers = new Set<(ev: ErrorEvent) => void>();
  public readonly posted: Array<{ message: unknown; transfer?: Transferable[] }> = [];
  public terminated = false;

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.posted.push({ message, transfer });
  }

  addEventListener(type: 'message' | 'error', listener: ((ev: MessageEvent) => void) | ((ev: ErrorEvent) => void)): void {
    if (type === 'message') {
      this.messageHandlers.add(listener as (ev: MessageEvent) => void);
    } else {
      this.errorHandlers.add(listener as (ev: ErrorEvent) => void);
    }
  }

  removeEventListener(type: 'message' | 'error', listener: ((ev: MessageEvent) => void) | ((ev: ErrorEvent) => void)): void {
    if (type === 'message') {
      this.messageHandlers.delete(listener as (ev: MessageEvent) => void);
    } else {
      this.errorHandlers.delete(listener as (ev: ErrorEvent) => void);
    }
  }

  emitMessage(data: unknown): void {
    const ev = { data } as MessageEvent;
    for (const h of this.messageHandlers) h(ev);
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe('WorkerBridge', () => {
  it('blocks post() until ready handshake completes, then forwards messages', async () => {
    const mock = new MockWorker();
    const bridge = new WorkerBridge<{ type: 'init' }, { type: 'ready' } | { type: 'initialized' }>(mock, 1000);

    expect(() => bridge.post({ type: 'init' })).toThrow(/not ready/);

    const received: string[] = [];
    bridge.onMessage((m) => received.push(m.type));

    mock.emitMessage({ type: 'ready' });
    await bridge.waitUntilReady();

    bridge.post({ type: 'init' });
    expect(mock.posted).toEqual([{ message: { type: 'init' }, transfer: undefined }]);

    mock.emitMessage({ type: 'initialized' });
    expect(received).toEqual(['ready', 'initialized']);

    bridge.terminate();
    expect(mock.terminated).toBe(true);
  });

  it('rejects waitUntilReady() on timeout', async () => {
    vi.useFakeTimers();
    const mock = new MockWorker();
    const bridge = new WorkerBridge<{ type: 'init' }, { type: 'ready' }>(mock, 500);

    const promise = bridge.waitUntilReady();
    vi.advanceTimersByTime(500);

    await expect(promise).rejects.toThrow(/timed out/);
    vi.useRealTimers();
  });

  it('rejects waitUntilReady() and clears timer when terminated before ready', async () => {
    const mock = new MockWorker();
    const bridge = new WorkerBridge<{ type: 'init' }, { type: 'ready' }>(mock, 10_000);

    const promise = bridge.waitUntilReady();
    bridge.terminate();

    await expect(promise).rejects.toThrow(/terminated before ready/);
    expect(mock.terminated).toBe(true);
  });
});
