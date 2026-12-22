import { describe, expect, it } from 'vitest';
import {
  SILERO_V5_CONTEXT_SAMPLES,
  SILERO_V5_FRAME_SAMPLES,
  SILERO_V5_INPUT_SAMPLES,
  SILERO_V5_STATE_LENGTH,
  SileroVadV5Adapter,
  type SileroVadV5Kernel,
} from '../../src/vad/silero-vad-adapter';

describe('SileroVadV5Adapter', () => {
  it('prepends previous 64-sample context and carries state [2,1,128] across frames', () => {
    const observedInputs: Float32Array[] = [];
    const observedStateFirstElem: number[] = [];

    const fakeKernel: SileroVadV5Kernel = {
      infer(input576, state256) {
        expect(input576.length).toBe(SILERO_V5_INPUT_SAMPLES);
        expect(state256.length).toBe(SILERO_V5_STATE_LENGTH);
        observedInputs.push(new Float32Array(input576));
        observedStateFirstElem.push(state256[0]!);
        state256[0] = (state256[0] ?? 0) + 1;
        return 0.82;
      },
    };

    const adapter = new SileroVadV5Adapter(fakeKernel);

    // Frame 1: values 0..511
    const f1 = new Float32Array(SILERO_V5_FRAME_SAMPLES);
    for (let i = 0; i < f1.length; i++) f1[i] = i;

    const p1 = adapter.processFrame(f1);
    expect(p1).toBeCloseTo(0.82);
    // First frame context is all zeros
    expect(observedInputs[0]![0]).toBe(0);
    expect(observedInputs[0]![SILERO_V5_CONTEXT_SAMPLES - 1]).toBe(0);
    expect(observedInputs[0]![SILERO_V5_CONTEXT_SAMPLES]).toBe(0);
    expect(observedInputs[0]![SILERO_V5_INPUT_SAMPLES - 1]).toBe(511);

    // Frame 2: values 1000..1511 -> context should be tail 64 of Frame 1 (448..511)
    const f2 = new Float32Array(SILERO_V5_FRAME_SAMPLES);
    for (let i = 0; i < f2.length; i++) f2[i] = 1000 + i;

    adapter.processFrame(f2);
    expect(observedInputs[1]![0]).toBe(448);
    expect(observedInputs[1]![SILERO_V5_CONTEXT_SAMPLES - 1]).toBe(511);
    expect(observedInputs[1]![SILERO_V5_CONTEXT_SAMPLES]).toBe(1000);
    expect(observedStateFirstElem).toEqual([0, 1]);

    // reset() clears both context and state
    adapter.reset();
    adapter.processFrame(f2);
    expect(observedInputs[2]![0]).toBe(0);
    expect(observedStateFirstElem[2]).toBe(0);
  });

  it('throws on invalid frame length', () => {
    const adapter = new SileroVadV5Adapter({ infer: () => 0 });
    expect(() => adapter.processFrame(new Float32Array(256))).toThrow(RangeError);
  });
});
