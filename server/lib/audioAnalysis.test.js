import { describe, expect, it } from 'vitest';
import { analyzePcm, buildManualAnalysisFromCached, summarizeWaveformPeaks } from './audioAnalysis.js';
import { analyzeChroma } from './audioChroma.js';
import { boundedAnalysisDuration } from './audioBeatDsp.js';
import { musicVideoAudioAnalysisSchema } from './musicVideo/musicVideoValidation.js';

const RATE = 22050;
const triad = midis => Float32Array.from({ length: RATE }, (_, i) =>
  midis.reduce((sum, midi) => sum + Math.sin(i * 2 * Math.PI * 440 * 2 ** ((midi - 69) / 12) / RATE), 0) / 3);

describe('shared song analysis', () => {
  it.each([
    [[60, 64, 67], 'C', 'major', 'C'],
    [[57, 60, 64], 'A', 'minor', 'Am'],
  ])('estimates key and labels a sustained triad %j', (notes, key, mode, label) => {
    const result = analyzePcm(triad(notes), RATE);
    expect(result).toMatchObject({ version: 5, key: { key, mode }, chords: [{ startSec: 0, endSec: 1, label }] });
    expect(musicVideoAudioAnalysisSchema.parse(result).key).toEqual(result.key);
    const manual = buildManualAnalysisFromCached(result, { bpm: 95 });
    expect(manual.waveformPeaks).toEqual(result.waveformPeaks);
    expect(manual.chords).toEqual(result.chords);
    expect(manual.key).toEqual(result.key);
    const { key: _key, chords: _chords, waveformPeaks: _peaks, ...legacy } = result;
    expect(musicVideoAudioAnalysisSchema.parse({ ...legacy, version: 4 }).version).toBe(4);
  });

  it('leaves broadband noise and unpitched impulses unlabeled', () => {
    let seed = 42;
    const noise = Float32Array.from({ length: RATE * 3 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x80000000 - 1;
    });
    const clicks = Float32Array.from(noise, (_, i) => i % 11025 === 0 ? 1 : 0);
    for (const samples of [noise, clicks]) expect(analyzeChroma(samples, RATE)).toEqual({ key: null, chords: [] });
  });

  it('keeps both polarities, including the final sample, at every zoom', () => {
    const samples = new Float32Array(16385);
    samples[0] = 0.5;
    samples[samples.length - 1] = -1;
    const levels = summarizeWaveformPeaks(samples);
    expect(levels.map(tier => tier.max.length)).toEqual([512, 2048, 8192]);
    for (const { min, max } of levels) {
      expect(max[0]).toBe(0.5);
      expect(min.at(-1)).toBe(-1);
    }
  });

  it('bounds both standard and extended decode windows', () => {
    expect([undefined, -1, Infinity, 2, 450, 700].map(boundedAnalysisDuration)).toEqual([300, 300, 300, 2, 450, 600]);
  });
});
