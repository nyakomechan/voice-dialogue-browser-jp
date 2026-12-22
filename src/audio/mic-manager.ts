import type { AudioProfileMode } from '../types';

export interface MicManagerCallbacks {
  onTrackEnded?: () => void;
  onTrackMuted?: () => void;
  onTrackUnmuted?: () => void;
}

export interface MicManagerOptions {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  callbacks?: MicManagerCallbacks;
}

/**
 * Android Chrome の BT HFP 劣化回避（headset_hq）とスピーカー回り込み抑制（speaker_aec）を
 * 明示的に切り替えるための getUserMedia 制約を生成する。
 */
export function buildAudioConstraints(profile: AudioProfileMode): MediaTrackConstraints {
  const useAec = profile === 'speaker_aec';
  return {
    channelCount: 1,
    echoCancellation: useAec,
    noiseSuppression: useAec,
    autoGainControl: useAec,
  };
}

/**
 * マイク MediaStream の取得・プロファイル切替・切断検知を担うマネージャ。
 * Android Chrome で不安定な navigator.mediaDevices.ondevicechange には依存せず、
 * MediaStreamTrack.onended / onmute と手動再接続 UI で耐障害性を担保する。
 */
export class MicManager {
  private readonly getUserMediaFn: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  private readonly callbacks: MicManagerCallbacks;

  private stream: MediaStream | null = null;
  private track: MediaStreamTrack | null = null;
  private profile: AudioProfileMode = 'speaker_aec';
  private opId = 0;

  constructor(options: MicManagerOptions = {}) {
    this.getUserMediaFn =
      options.getUserMedia ??
      ((constraints) => {
        if (!navigator.mediaDevices?.getUserMedia) {
          return Promise.reject(new Error('このブラウザ環境では getUserMedia を利用できません'));
        }
        return navigator.mediaDevices.getUserMedia(constraints);
      });
    this.callbacks = options.callbacks ?? {};
  }

  get currentProfile(): AudioProfileMode {
    return this.profile;
  }

  get currentStream(): MediaStream | null {
    return this.stream;
  }

  isTrackLive(): boolean {
    return this.track !== null && this.track.readyState === 'live' && this.track.enabled;
  }

  async start(profile: AudioProfileMode = this.profile): Promise<MediaStream> {
    const myOp = ++this.opId;
    this.stopCurrentStreamOnly();

    const stream = await this.getUserMediaFn({
      audio: buildAudioConstraints(profile),
      video: false,
    });

    // 待機中に別の start / stop / switchProfile が走っていたら新ストリームを破棄
    if (myOp !== this.opId) {
      for (const t of stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      throw new Error('マイク取得が後続の操作によりキャンセルされました');
    }

    const audioTrack = stream.getAudioTracks()[0] ?? null;
    if (!audioTrack) {
      for (const t of stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      throw new Error('マイクの音声トラックを取得できませんでした');
    }

    audioTrack.onended = () => {
      this.callbacks.onTrackEnded?.();
    };
    audioTrack.onmute = () => {
      this.callbacks.onTrackMuted?.();
    };
    audioTrack.onunmute = () => {
      this.callbacks.onTrackUnmuted?.();
    };

    this.profile = profile;
    this.stream = stream;
    this.track = audioTrack;
    return stream;
  }

  /**
   * プロファイル変更時のみストリームを再取得する。
   */
  async switchProfile(nextProfile: AudioProfileMode): Promise<MediaStream> {
    if (this.stream && this.isTrackLive() && this.profile === nextProfile) {
      return this.stream;
    }
    return this.start(nextProfile);
  }

  async reconnect(): Promise<MediaStream> {
    return this.start(this.profile);
  }

  stop(): void {
    this.opId++;
    this.stopCurrentStreamOnly();
  }

  private stopCurrentStreamOnly(): void {
    if (this.track) {
      this.track.onended = null;
      this.track.onmute = null;
      this.track.onunmute = null;
      this.track = null;
    }
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      this.stream = null;
    }
  }
}
