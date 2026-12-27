import { describe, expect, it } from 'vitest';
import { createVoiceRigResampler } from './voiceRigResampler.js';

describe('streaming speech resampler', () => {
  it.each([24000, 44100, 48000])('preserves phase and exact sample count with split %i Hz chunks', rate => {
    const samples = Float32Array.from({ length: rate }, (_, i) => Math.sin(i * 2 * Math.PI * 440 / rate));
    const whole = createVoiceRigResampler(rate)(samples);
    const resample = createVoiceRigResampler(rate);
    const split = [];
    for (let at = 0; at < samples.length; at += 137) split.push(...resample(samples.subarray(at, at + 137)));
    expect(split).toHaveLength(16000);
    expect(split).toEqual(Array.from(whole));
  });
  it('does not invent a neighbour across a packet boundary', () => {
    const resample = createVoiceRigResampler(24000);
    expect(Array.from(resample(Float32Array.of(0, 1)))).toEqual([0]);
    expect(Array.from(resample(Float32Array.of(2, 3)))).toEqual([1.5, 3]);
  });
});
