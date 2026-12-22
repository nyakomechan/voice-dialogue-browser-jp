export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (ev: MessageEvent) => void): void;
  addEventListener(type: 'error', listener: (ev: ErrorEvent) => void): void;
  removeEventListener(type: 'message', listener: (ev: MessageEvent) => void): void;
  removeEventListener(type: 'error', listener: (ev: ErrorEvent) => void): void;
  terminate(): void;
}

/**
 * Module Worker の起動レース（ready 前に init が届いて取りこぼす問題）を防ぐ
 * 型安全なブリッジラッパー。terminate() 時のタイマー解除と readyPromise 棄却も保証する。
 */
export class WorkerBridge<
  TInbound,
  TOutbound extends { type: string },
> {
  private readonly worker: WorkerLike;
  private readonly listeners = new Set<(msg: TOutbound) => void>();
  private readonly errorListeners = new Set<(err: Error) => void>();
  private readonly readyPromise: Promise<void>;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private rejectReadyFn: ((err: Error) => void) | null = null;
  private isReady = false;
  private terminated = false;

  private readonly onMessageBound: (ev: MessageEvent) => void;
  private readonly onErrorBound: (ev: ErrorEvent) => void;

  constructor(worker: WorkerLike, readyTimeoutMs = 15_000) {
    this.worker = worker;

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;

    this.readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    this.rejectReadyFn = rejectReady;

    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      if (!this.isReady && !this.terminated) {
        this.rejectReadyFn = null;
        rejectReady(new Error(`Worker ready handshake timed out after ${readyTimeoutMs}ms`));
      }
    }, readyTimeoutMs);

    this.onMessageBound = (ev: MessageEvent) => {
      const data = ev.data as TOutbound | undefined;
      if (!data || typeof data.type !== 'string') return;

      if (data.type === 'ready' && !this.isReady) {
        this.isReady = true;
        if (this.readyTimer !== null) {
          clearTimeout(this.readyTimer);
          this.readyTimer = null;
        }
        this.rejectReadyFn = null;
        resolveReady();
      }

      for (const listener of this.listeners) {
        listener(data);
      }
    };

    this.onErrorBound = (ev: ErrorEvent) => {
      const err = new Error(ev.message || 'Worker runtime error');
      if (!this.isReady) {
        if (this.readyTimer !== null) {
          clearTimeout(this.readyTimer);
          this.readyTimer = null;
        }
        this.rejectReadyFn = null;
        rejectReady(err);
      }
      for (const listener of this.errorListeners) {
        listener(err);
      }
    };

    this.worker.addEventListener('message', this.onMessageBound);
    this.worker.addEventListener('error', this.onErrorBound);
  }

  waitUntilReady(): Promise<void> {
    return this.readyPromise;
  }

  onMessage(listener: (msg: TOutbound) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onError(listener: (err: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  post(message: TInbound, transfer?: Transferable[]): void {
    if (this.terminated) {
      throw new Error('Cannot post message to a terminated WorkerBridge');
    }
    if (!this.isReady) {
      throw new Error('WorkerBridge is not ready yet; await waitUntilReady() first');
    }
    if (transfer && transfer.length > 0) {
      this.worker.postMessage(message, transfer);
    } else {
      this.worker.postMessage(message);
    }
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (!this.isReady && this.rejectReadyFn) {
      const reject = this.rejectReadyFn;
      this.rejectReadyFn = null;
      reject(new Error('WorkerBridge terminated before ready'));
    }
    this.worker.removeEventListener('message', this.onMessageBound);
    this.worker.removeEventListener('error', this.onErrorBound);
    this.listeners.clear();
    this.errorListeners.clear();
    this.worker.terminate();
  }
}
