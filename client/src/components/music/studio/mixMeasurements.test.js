import { expect, it } from 'vitest';
import { describeDifference, describeMix, maskingHints, measureMix } from './mixMeasurements';

it('measures K-weighted stereo loudness, peak and phase without mistaking silence for a quiet take', () => {
  const tone = Float32Array.from({ length: 48000 }, (_, i) => 0.1 * Math.sin(Math.PI * i / 24));
  const quiet = new Float32Array(tone.length);
  const measured = measureMix(tone, tone);
  expect(measured.lufs).toBeCloseTo(-20, 0);
  expect(measured.peak).toBeCloseTo(-20, 1);
  expect(measured.correlation).toBe(1);
  expect(measureMix(tone, tone.map((v) => -v)).correlation).toBe(-1);
  expect(measureMix(tone, quiet).lufs).toBeCloseTo(-23, 0);
  expect(describeMix(measureMix(quiet, quiet))).toMatch(/Below/);
  expect(maskingHints([{ number: 1, spectrum: [-25, -22, -64] }, { number: 2, spectrum: [-26, -36, -63] }])).toEqual(['bass overlap in lanes 1 and 2']);
});

it('separates level differences from dynamics and tonal changes in revision guidance', () => {
  const tone = Float32Array.from({ length: 48000 * 8 }, (_, i) => (i < 48000 * 4 ? 0.1 : 0.5) * Math.sin(Math.PI * i / 24));
  const lower = tone.map((v) => v / 2);
  const a = measureMix(tone, tone);
  const b = measureMix(lower, lower);
  expect(a.range).toBeCloseTo(14, 0);
  expect(describeDifference(a, b)).toMatch(/0\/0\/0 dB · loudness range difference 0 LU/);
  expect(describeDifference(a, { ...b, lufs: null })).toBeNull();
});
