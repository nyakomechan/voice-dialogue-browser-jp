import { describe, expect, it, vi } from 'vitest';
import { Rnnoise16kProcessor, type RnnoiseFrameKernel } from '../../src/audio/rnnoise-processor';

function createPassthroughKernel(frameSize = 480, gain = 1) {
  const seenScales: number[] = [];
  const reset = vi.fn();
  const destroy = vi.fn();
  let calls = 0;

  const kernel: RnnoiseFrameKernel = {
    frameSize,
    processFrame: (frame) => {
      calls++;
      expect(frame.length).toBe(frameSize);
      let maxAbs = 0;
      for (let i = 0; i < frame.length; i++) {
        const v = frame[i]!;
        if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
        frame[i] = v * gain;
      }
      seenScales.push(maxAbs);
      return 0.9;
    },
    reset,
    destroy,
  };

  return { kernel, seenScales, reset, destroy, getCalls: () => calls };
}

describe('Rnnoise16kProcessor', () => {
  it('scales 16kHz Float32 [-1,1] to 48kHz PCM16 range for RNNoise and preserves 512-sample frame length and signal energy', () => {
    const mock = createPassthroughKernel(480, 1);
    const proc = new Rnnoise16kProcessor(mock.kernel);

    // 500 Hz サイン波（振幅 0.5）を 5 フレーム（512 * 5 = 2560 samples）流す
    const outputs: Float32Array[] = [];
    for (let f = 0; f < 5; f++) {
      const frame = new Float32Array(512);
      for (let i = 0; i < 512; i++) {
        const idx = f * 512 + i;
        frame[i] = 0.5 * Math.sin((2 * Math.PI * 500 * idx) / 16_000);
      }
      const out = proc.process16kFrame(frame);
      expect(out.length).toBe(512);
      outputs.push(out);
    }

    // 2560 * 3 = 7680 samples @ 48kHz -> 7680 / 480 = 16 回ぴったり処理される
    expect(mock.getCalls()).toBe(16);
    // 振幅 0.5 -> PCM16 スケール約 16384 で渡されていること
    expect(Math.max(...mock.seenScales)).toBeGreaterThan(15_000);
    expect(Math.max(...mock.seenScales)).toBeLessThan(17_500);

    // 出力は [-1, 1] に戻り、定常フレーム（3フレーム目以降）で振幅が維持されていること
    const steady = outputs[3]!;
    let outMax = 0;
    for (let i = 0; i < steady.length; i++) {
      const a = Math.abs(steady[i]!);
      if (a > outMax) outMax = a;
    }
    expect(outMax).toBeGreaterThan(0.4);
    expect(outMax).toBeLessThanOrEqual(1);
  });

  it('attenuates signal when kernel suppresses noise and supports reset/destroy', () => {
    const mock = createPassthroughKernel(480, 0.1);
    const proc = new Rnnoise16kProcessor(mock.kernel);

    const frame = new Float32Array(512).fill(0.5);
    proc.process16kFrame(frame);
    const out2 = proc.process16kFrame(frame);
    const avg = out2.reduce((acc, v) => acc + Math.abs(v), 0) / out2.length;
    expect(avg).toBeLessThan(0.08);

    proc.reset();
    expect(mock.reset).toHaveBeenCalledTimes(1);

    proc.destroy();
    expect(mock.destroy).toHaveBeenCalledTimes(1);
    expect(() => proc.process16kFrame(frame)).toThrow(/destroyed/);
  });
});
