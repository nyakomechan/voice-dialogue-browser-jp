/**
 * 24 kHz PCM チャンクを Web Audio API でギャップレス再生し、
 * Barge-in 時はフェードグループごとの GainNode で 20 ms フェードアウト停止するプレイヤー。
 * stopWithFade 直後（25 ms 以内）に新しい音声が来ても、旧フェードをキャンセルせず独立再生する。
 */
export class AudioPlayer {
  private readonly ctx: AudioContext;
  private currentGain: GainNode;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private onDrainCallback: (() => void) | null = null;

  constructor(ctx: AudioContext) {
    this.ctx = ctx;
    this.currentGain = this.createGainGroup();
  }

  private createGainGroup(): GainNode {
    const g = this.ctx.createGain();
    g.gain.value = 1;
    g.connect(this.ctx.destination);
    return g;
  }

  onDrain(cb: () => void): void {
    this.onDrainCallback = cb;
  }

  enqueuePcm(pcm: Float32Array, sampleRate = 24_000): void {
    if (pcm.length === 0) return;

    const now = this.ctx.currentTime;
    const buffer = this.ctx.createBuffer(1, pcm.length, sampleRate);
    buffer.getChannelData(0).set(pcm);

    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.currentGain);

    const startAt = Math.max(now + 0.01, this.nextStartTime);
    source.start(startAt);
    this.nextStartTime = startAt + buffer.duration;

    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0) {
        this.nextStartTime = 0;
        this.onDrainCallback?.();
      }
    };
  }

  /**
   * 旧 GainNode グループを fadeMs（既定 20 ms）かけて独立フェードアウト停止し、
   * 新規再生用に新しい GainNode グループを即座に用意する。
   */
  stopWithFade(fadeMs = 20): void {
    const now = this.ctx.currentTime;
    const fadeSec = fadeMs / 1000;
    const sourcesToStop = Array.from(this.activeSources);
    const fadingGain = this.currentGain;

    this.activeSources.clear();
    this.nextStartTime = 0;
    // 次ターン用に独立した GainNode へ切り替え（旧フェードを絶対にキャンセルしない）
    this.currentGain = this.createGainGroup();

    if (sourcesToStop.length === 0) {
      fadingGain.disconnect();
      return;
    }

    const gainParam = fadingGain.gain as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
    if (typeof gainParam.cancelAndHoldAtTime === 'function') {
      gainParam.cancelAndHoldAtTime(now);
    } else {
      fadingGain.gain.cancelScheduledValues(now);
      fadingGain.gain.setValueAtTime(fadingGain.gain.value, now);
    }
    fadingGain.gain.linearRampToValueAtTime(0, now + fadeSec);

    let remaining = sourcesToStop.length;
    for (const src of sourcesToStop) {
      src.onended = () => {
        remaining--;
        if (remaining <= 0) {
          try {
            fadingGain.disconnect();
          } catch {
            // already disconnected
          }
        }
      };
      try {
        src.stop(now + fadeSec + 0.005);
      } catch {
        remaining--;
      }
    }
  }

  get isPlaying(): boolean {
    return this.activeSources.size > 0;
  }
}
