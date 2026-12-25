import { describe, expect, it } from 'vitest';
import {
  chopIndexForNote, equalSampleCuts, isChoppedSample, MAX_SYNTH_SAMPLE_CHOPS, normalizeSynthSample, sampleChopCount,
} from './songSynthSample.js';

const ID = 'a'.repeat(64);

describe('songSynthSample', () => {
  it('omits cuts and choke by default so existing single-slice descriptors stay unchanged', () => {
    const normalized = normalizeSynthSample({ origin: 'import', id: ID, root: 60, start: 0.1, end: 0.8 });
    expect(normalized).toEqual({
      origin: 'import', id: ID, root: 60, start: 0.1, end: 0.8, reverse: false, stretch: 1, grain: 0,
    });
    expect('cuts' in normalized).toBe(false);
    expect('choke' in normalized).toBe(false);
    expect(isChoppedSample(normalized)).toBe(false);
    expect(sampleChopCount(normalized)).toBe(1);
  });

  it('validates strictly increasing cuts from 0 to 1 (1..32 chops) and optional choke', () => {
    const four = equalSampleCuts(4);
    expect(four).toEqual([0, 0.25, 0.5, 0.75, 1]);
    const normalized = normalizeSynthSample({ origin: 'import', id: ID, root: 48, cuts: four, choke: true });
    expect(normalized.cuts).toEqual(four);
    expect(normalized.cuts).not.toBe(four);
    expect(normalized.choke).toBe(true);
    expect(isChoppedSample(normalized)).toBe(true);
    expect(sampleChopCount(normalized)).toBe(4);

    // 2 entries ([0, 1] = 1 slice) and 33 entries (32 chops) are both accepted.
    const single = normalizeSynthSample({ origin: 'import', id: ID, cuts: [0, 1], choke: false });
    expect(single.cuts).toEqual([0, 1]);
    expect('choke' in single).toBe(false);
    expect(isChoppedSample(single)).toBe(false);

    const maxCuts = equalSampleCuts(MAX_SYNTH_SAMPLE_CHOPS);
    expect(maxCuts).toHaveLength(33);
    const maxSample = normalizeSynthSample({ origin: 'library', filename: 'break.wav', root: 36, cuts: maxCuts });
    expect(maxSample.cuts).toHaveLength(33);
    expect(sampleChopCount(maxSample)).toBe(32);
  });

  it.each([
    ['non-array cuts', { cuts: '0,1' }],
    ['too few boundaries', { cuts: [0] }],
    ['more than 32 chops (34 entries)', { cuts: Array.from({ length: 34 }, (_, i) => i / 33) }],
    ['non-zero start', { cuts: [0.1, 0.5, 1] }],
    ['non-one end', { cuts: [0, 0.5, 0.9] }],
    ['duplicate boundary', { cuts: [0, 0.5, 0.5, 1] }],
    ['unsorted boundaries', { cuts: [0, 0.7, 0.3, 1] }],
    ['NaN boundary', { cuts: [0, Number.NaN, 1] }],
    ['non-number boundary', { cuts: [0, '0.5', 1] }],
    ['negative boundary', { cuts: [-0.1, 0.5, 1] }],
    ['non-boolean choke', { choke: 'yes' }],
    ['numeric choke', { choke: 1 }],
  ])('rejects %s', (_label, fields) => {
    expect(() => normalizeSynthSample({ origin: 'import', id: ID, ...fields })).toThrow();
  });

  it('maps MIDI notes in [root, root + sliceCount) to chop indices and rejects out-of-range notes', () => {
    const sample = normalizeSynthSample({ origin: 'import', id: ID, root: 48, cuts: equalSampleCuts(4) });
    expect(chopIndexForNote(sample, 47)).toBe(-1);
    expect(chopIndexForNote(sample, 48)).toBe(0);
    expect(chopIndexForNote(sample, 49)).toBe(1);
    expect(chopIndexForNote(sample, 50)).toBe(2);
    expect(chopIndexForNote(sample, 51)).toBe(3);
    expect(chopIndexForNote(sample, 52)).toBe(-1);
    expect(chopIndexForNote({ root: 48, start: 0, end: 1 }, 48)).toBe(-1);
  });
});
