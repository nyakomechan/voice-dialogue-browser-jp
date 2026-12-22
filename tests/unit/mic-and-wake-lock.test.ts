import { describe, expect, it, vi } from 'vitest';
import { buildAudioConstraints, MicManager } from '../../src/audio/mic-manager';
import {
  WakeLockManager,
  type VisibilityDocumentLike,
  type WakeLockSentinelLike,
} from '../../src/core/wake-lock';
import {
  DEFAULT_USER_SETTINGS,
  isOpenAiOfficialEndpoint,
  isValidHttpUrl,
  loadUserSettings,
  saveUserSettings,
} from '../../src/ui/settings-store';

function createFakeStream() {
  const track = {
    readyState: 'live' as MediaStreamTrackState,
    enabled: true,
    onended: null as (() => void) | null,
    onmute: null as (() => void) | null,
    onunmute: null as (() => void) | null,
    stop: vi.fn(() => {
      track.readyState = 'ended';
    }),
  };
  const stream = {
    getAudioTracks: () => [track as unknown as MediaStreamTrack],
    getTracks: () => [track as unknown as MediaStreamTrack],
  } as unknown as MediaStream;
  return { stream, track };
}

describe('MicManager', () => {
  it('builds distinct constraints for speaker_aec vs headset_hq', () => {
    expect(buildAudioConstraints('speaker_aec')).toEqual({
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });
    expect(buildAudioConstraints('headset_hq')).toEqual({
      channelCount: 1,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    });
  });

  it('reacquires stream only when profile changes and fires onTrackEnded / onTrackUnmuted', async () => {
    const streams = [createFakeStream(), createFakeStream()];
    let callIdx = 0;
    const getUserMedia = vi.fn(async () => streams[callIdx++]!.stream);
    const onTrackEnded = vi.fn();
    const onTrackUnmuted = vi.fn();

    const mic = new MicManager({ getUserMedia, callbacks: { onTrackEnded, onTrackUnmuted } });
    await mic.start('speaker_aec');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(mic.isTrackLive()).toBe(true);

    await mic.switchProfile('speaker_aec');
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    await mic.switchProfile('headset_hq');
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(streams[0]!.track.stop).toHaveBeenCalledTimes(1);

    streams[1]!.track.onunmute?.();
    expect(onTrackUnmuted).toHaveBeenCalledTimes(1);

    streams[1]!.track.onended?.();
    expect(onTrackEnded).toHaveBeenCalledTimes(1);

    mic.stop();
    expect(streams[1]!.track.stop).toHaveBeenCalledTimes(1);
    expect(mic.isTrackLive()).toBe(false);
  });

  it('discards stale stream when concurrent switchProfile resolves out of order', async () => {
    const slow = createFakeStream();
    const fast = createFakeStream();
    let resolveSlow!: (s: MediaStream) => void;
    let callCount = 0;

    const getUserMedia = vi.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          callCount++;
          if (callCount === 1) {
            resolveSlow = resolve;
          } else {
            resolve(fast.stream);
          }
        }),
    );

    const mic = new MicManager({ getUserMedia });
    const p1 = mic.start('speaker_aec');
    const p2 = mic.switchProfile('headset_hq');

    await expect(p2).resolves.toBe(fast.stream);
    resolveSlow(slow.stream);
    await expect(p1).rejects.toThrow(/キャンセル/);

    expect(slow.track.stop).toHaveBeenCalledTimes(1);
    expect(mic.currentStream).toBe(fast.stream);
    expect(mic.currentProfile).toBe('headset_hq');
  });

  it('throws when getUserMedia returns no audio tracks', async () => {
    const emptyStream = {
      getAudioTracks: () => [],
      getTracks: () => [],
    } as unknown as MediaStream;
    const mic = new MicManager({ getUserMedia: async () => emptyStream });
    await expect(mic.start('speaker_aec')).rejects.toThrow(/音声トラック/);
  });
});

describe('WakeLockManager', () => {
  it('acquires, releases on hidden, and reacquires on visible', async () => {
    const releaseMock = vi.fn(async () => {});
    const requestMock = vi.fn(async (): Promise<WakeLockSentinelLike> => ({
      released: false,
      release: releaseMock,
    }));

    let visState: DocumentVisibilityState = 'visible';
    const visListeners = new Set<() => void>();
    const docLike: VisibilityDocumentLike = {
      get visibilityState() {
        return visState;
      },
      addEventListener: (_t, fn) => {
        visListeners.add(fn);
      },
      removeEventListener: (_t, fn) => {
        visListeners.delete(fn);
      },
    };

    const wl = new WakeLockManager({
      navigatorLike: { wakeLock: { request: requestMock } },
      documentLike: docLike,
    });

    const onHidden = vi.fn();
    const onVisible = vi.fn();
    const unbind = wl.bindVisibilityLifecycle({ onHidden, onVisible });

    expect(await wl.acquire()).toBe(true);
    expect(requestMock).toHaveBeenCalledTimes(1);

    visState = 'hidden';
    for (const fn of visListeners) fn();
    expect(onHidden).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledTimes(1);

    visState = 'visible';
    for (const fn of visListeners) fn();
    expect(onVisible).toHaveBeenCalledTimes(1);
    expect(requestMock).toHaveBeenCalledTimes(2);

    await wl.release();
    unbind();
  });

  it('immediately releases sentinel if release() is called while acquire() is pending', async () => {
    const releaseMock = vi.fn(async () => {});
    let resolveReq!: (s: WakeLockSentinelLike) => void;
    const requestMock = vi.fn(
      () =>
        new Promise<WakeLockSentinelLike>((resolve) => {
          resolveReq = resolve;
        }),
    );

    const wl = new WakeLockManager({
      navigatorLike: { wakeLock: { request: requestMock } },
      documentLike: {
        visibilityState: 'visible',
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });

    const pending = wl.acquire();
    await wl.release();
    resolveReq({ released: false, release: releaseMock });

    expect(await pending).toBe(false);
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(wl.isActive).toBe(false);
  });

  it('returns false gracefully when Wake Lock API is unsupported or rejects', async () => {
    const unsupported = new WakeLockManager({ navigatorLike: {} });
    expect(unsupported.isSupported).toBe(false);
    expect(await unsupported.acquire()).toBe(false);

    const failing = new WakeLockManager({
      navigatorLike: { wakeLock: { request: async () => Promise.reject(new Error('denied')) } },
    });
    expect(await failing.acquire()).toBe(false);
  });
});

describe('settings-store', () => {
  it('persists and restores settings via provided Storage and validates URLs / clamps fillerHoldMs', () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => map.set(k, v),
    } as unknown as Storage;

    const custom = {
      ...DEFAULT_USER_SETTINGS,
      apiKey: 'sk-test-123',
      audioProfile: 'headset_hq' as const,
      bargeInEnabled: false,
      fillerHoldMs: 1500,
    };
    saveUserSettings(custom, storage);
    expect(loadUserSettings(storage)).toEqual(custom);

    // 不正スキーム・範囲外 fillerHoldMs のフォールバック確認
    map.set(
      'voice_dialogue_settings_v1',
      JSON.stringify({ endpointUrl: 'javascript:alert(1)', fillerHoldMs: 99999 }),
    );
    const loaded = loadUserSettings(storage);
    expect(loaded.endpointUrl).toBe(DEFAULT_USER_SETTINGS.endpointUrl);
    expect(loaded.fillerHoldMs).toBe(5000);

    // 壊れた JSON と null ストレージ
    map.set('voice_dialogue_settings_v1', '{broken');
    expect(loadUserSettings(storage)).toEqual(DEFAULT_USER_SETTINGS);
    expect(loadUserSettings(null)).toEqual(DEFAULT_USER_SETTINGS);

    // URL 判定ヘルパー
    expect(isValidHttpUrl('https://api.openai.com/v1/chat/completions')).toBe(true);
    expect(isValidHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isOpenAiOfficialEndpoint('https://api.openai.com/v1/chat/completions')).toBe(true);
    expect(isOpenAiOfficialEndpoint('http://localhost:8080/api.openai.com')).toBe(false);
  });
});
