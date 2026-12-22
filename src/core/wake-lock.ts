export interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
  addEventListener?(type: 'release', listener: () => void): void;
  removeEventListener?(type: 'release', listener: () => void): void;
}

export interface WakeLockNavigatorLike {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
}

export interface VisibilityDocumentLike {
  visibilityState: DocumentVisibilityState;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface WakeLockManagerOptions {
  navigatorLike?: WakeLockNavigatorLike;
  documentLike?: VisibilityDocumentLike;
}

/**
 * Screen Wake Lock と visibilitychange ライフサイクルを管理する。
 * - acquire() 待機中の release() / hidden 遷移によるリークを世代カウンタで防止
 * - hidden 時に Wake Lock 解放 & onHidden コールバック実行
 * - visible 復帰時に Wake Lock 再取得（有効化中のみ） & onVisible コールバック実行
 */
export class WakeLockManager {
  private readonly nav: WakeLockNavigatorLike;
  private readonly doc: VisibilityDocumentLike | null;
  private sentinel: WakeLockSentinelLike | null = null;
  private desiredActive = false;
  private acquireGen = 0;
  private inFlightAcquire: Promise<boolean> | null = null;

  constructor(options: WakeLockManagerOptions = {}) {
    this.nav =
      options.navigatorLike ??
      (typeof navigator !== 'undefined' ? (navigator as unknown as WakeLockNavigatorLike) : {});
    this.doc =
      options.documentLike ?? (typeof document !== 'undefined' ? document : null);
  }

  get isSupported(): boolean {
    return typeof this.nav.wakeLock?.request === 'function';
  }

  get isActive(): boolean {
    return this.sentinel !== null && !this.sentinel.released;
  }

  async acquire(): Promise<boolean> {
    this.desiredActive = true;
    if (!this.isSupported || !this.nav.wakeLock) {
      return false;
    }
    if (this.doc?.visibilityState === 'hidden') {
      return false;
    }
    if (this.isActive) {
      return true;
    }
    if (this.inFlightAcquire) {
      return this.inFlightAcquire;
    }

    const gen = ++this.acquireGen;
    const reqPromise: Promise<boolean> = (async () => {
      try {
        const sentinel = await this.nav.wakeLock!.request('screen');
        // 待機中に release() または hidden へ遷移していたら即座に解放してリークを防ぐ
        if (
          gen !== this.acquireGen ||
          !this.desiredActive ||
          this.doc?.visibilityState === 'hidden'
        ) {
          await sentinel.release().catch(() => {});
          return false;
        }
        this.sentinel = sentinel;
        sentinel.addEventListener?.('release', () => {
          if (this.sentinel === sentinel) {
            this.sentinel = null;
          }
        });
        return true;
      } catch {
        if (gen === this.acquireGen) {
          this.sentinel = null;
        }
        return false;
      } finally {
        if (gen === this.acquireGen) {
          this.inFlightAcquire = null;
        }
      }
    })();

    this.inFlightAcquire = reqPromise;
    return reqPromise;
  }

  async release(): Promise<void> {
    this.desiredActive = false;
    this.acquireGen++;
    this.inFlightAcquire = null;
    const current = this.sentinel;
    this.sentinel = null;
    if (!current) return;
    try {
      await current.release();
    } catch {
      // ignore already released
    }
  }

  bindVisibilityLifecycle(callbacks: {
    onHidden: () => void;
    onVisible: () => void;
  }): () => void {
    if (!this.doc) {
      return () => {};
    }

    const onVisibilityChange = () => {
      if (this.doc?.visibilityState === 'hidden') {
        // 進行中の acquire() も無効化しつつ、保持中の sentinel を解放
        this.acquireGen++;
        this.inFlightAcquire = null;
        const current = this.sentinel;
        this.sentinel = null;
        if (current) {
          void current.release().catch(() => {});
        }
        callbacks.onHidden();
      } else if (this.doc?.visibilityState === 'visible') {
        if (this.desiredActive) {
          void this.acquire();
        }
        callbacks.onVisible();
      }
    };

    this.doc.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      this.doc?.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }
}
