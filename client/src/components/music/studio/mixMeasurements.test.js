// @vitest-environment node
import { expect, it } from 'vitest';
import { describeDifference, describeMix, maskingHints, measureMix, measureSections } from './mixMeasurements';

it('measures K-weighted stereo loudness, peak and phase without mistaking silence for a quiet take', () => {
  const tone = Float32Array.from({ length: 48000 }, (_, i) => 0.1 * Math.sin(Math.PI * i / 24));
  const quiet = new Float32Array(tone.length);
  const measured = measureMix(tone, tone);
  expect(measured.lufs).toBeCloseTo(-20, 0);
  expect(measured.peak).toBeCloseTo(-20, 1);
  expect(measured.correlation).toBe(1);
  expect(measured.subBands).toHaveLength(6);
  expect(measured.crest).toBeGreaterThan(2);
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

it('detects intersample peaks accurately with the fast scan and reports per-section loudness', () => {
  // Quarter-rate phase-offset sine: samples hit +/-0.7071 while true peak hits 1.0 (0 dBTP).
  const sig = Float32Array.from({ length: 48000 * 2 }, (_, i) => (i < 48000 ? 0.5 : 1) * Math.sin(Math.PI / 4 + Math.PI * 0.5 * i));
  const full = measureMix(sig, sig);
  expect(full.peak).toBeGreaterThan(-0.2);
  expect(full.peak).toBeLessThanOrEqual(0.2);
  const sections = measureSections(sig, sig, {
    sections: [{ name: 'Quiet', start: 0, from: 0, to: 1 }, { name: 'Loud', start: 1, from: 1, to: 2 }],
    barTimes: [0, 1, 2],
  });
  expect(sections).toHaveLength(2);
  expect(sections[1].lufs - sections[0].lufs).toBeCloseTo(6, 0);
});
