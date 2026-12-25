import { describe, expect, it } from 'vitest';
import { compileSongSynth } from './songSynthLanguage.js';
import { renderSongSynth } from './songSynthEngine.js';
import { equalSampleCuts, SYNTH_SAMPLE_RATE } from './songSynthSample.js';
import { validateStudioScore, writeStudio } from './songSynthStudio.js';

const ID = 'c'.repeat(64);
const RATE = 48_000;

function makeScore(code, patches) {
  const full = writeStudio(code, { patches });
  const checked = validateStudioScore(compileSongSynth(full), full);
  expect(checked.ok).toBe(true);
  return checked.score;
}

function zeroCrossings(samples, from, to) {
  let count = 0;
  for (let i = from + 1; i < to; i += 1) {
    if (samples[i] > 0 && samples[i - 1] <= 0) count += 1;
  }
  return count;
}

function peakAbs(samples, from = 0, to = samples.length) {
  let max = 0;
  for (let i = from; i < to; i += 1) max = Math.max(max, Math.abs(samples[i]));
  return max;
}

describe('synthVoice sampler chop mode and choke', () => {
  it('plays each chop chromatically from root at original pitch and silences out-of-range notes', () => {
    // Build a 1-second 48 kHz sample whose 4 equal quarters hold distinct pure tones:
    // Chop 0 = 200 Hz, Chop 1 = 400 Hz, Chop 2 = 600 Hz, Chop 3 = 800 Hz.
    const pcm = new Float32Array(SYNTH_SAMPLE_RATE);
    const freqs = [200, 400, 600, 800];
    const quarter = SYNTH_SAMPLE_RATE / 4;
    for (let q = 0; q < 4; q += 1) {
      for (let i = 0; i < quarter; i += 1) {
        pcm[q * quarter + i] = 0.7 * Math.sin(2 * Math.PI * freqs[q] * i / SYNTH_SAMPLE_RATE);
      }
    }

    const renderNote = (noteNumber) => {
      const code = `export default song({ bpm: 120, bars: 1 }, { chops: note("${noteNumber}").attack(0).release(0.01).sustain(1).gain(1) });`;
      const score = makeScore(code, [{
        track: 'chops', layer: 0,
        sample: { origin: 'import', id: ID, root: 48, cuts: equalSampleCuts(4) },
      }]);
      score.tracks[0].layers[0].pcm = pcm;
      return renderSongSynth(score, { sampleRate: RATE, seconds: 0.25 }).left;
    };

    // Measure crossings in a steady 100 ms window (50..150 ms) inside each 250 ms slice.
    const from = Math.round(RATE * 0.05);
    const to = Math.round(RATE * 0.15);
    expect(zeroCrossings(renderNote(48), from, to)).toBeGreaterThanOrEqual(19);
    expect(zeroCrossings(renderNote(48), from, to)).toBeLessThanOrEqual(21);
    expect(zeroCrossings(renderNote(49), from, to)).toBeGreaterThanOrEqual(39);
    expect(zeroCrossings(renderNote(49), from, to)).toBeLessThanOrEqual(41);
    expect(zeroCrossings(renderNote(50), from, to)).toBeGreaterThanOrEqual(59);
    expect(zeroCrossings(renderNote(50), from, to)).toBeLessThanOrEqual(61);
    expect(zeroCrossings(renderNote(51), from, to)).toBeGreaterThanOrEqual(79);
    expect(zeroCrossings(renderNote(51), from, to)).toBeLessThanOrEqual(81);

    // Notes outside [48, 52) produce complete silence.
    expect(peakAbs(renderNote(47))).toBe(0);
    expect(peakAbs(renderNote(52))).toBe(0);
  });

  it('applies click-free ~1 ms edge fades at chop boundaries and respects reverse, stretch, and grain', () => {
    // Full-scale constant DC makes any missing edge fade show up as an immediate step jump.
    const pcm = new Float32Array(SYNTH_SAMPLE_RATE).fill(0.8);
    const code = 'export default song({ bpm: 120, bars: 1 }, { chops: note("48").attack(0).sustain(1).release(0.01).gain(1) });';
    const score = makeScore(code, [{
      track: 'chops', layer: 0,
      sample: { origin: 'import', id: ID, root: 48, cuts: [0, 0.1, 1] },
    }]);
    score.tracks[0].layers[0].pcm = pcm;
    const { left } = renderSongSynth(score, { sampleRate: RATE, seconds: 0.15 });

    // Limiter has 96-sample lookahead: the chop starts around frame 96 and ends around frame 96 + 4800.
    // Find first non-zero output and confirm smooth ramp-in and smooth ramp-out without step discontinuities.
    const firstNonZero = left.findIndex((v) => Math.abs(v) > 1e-6);
    expect(firstNonZero).toBeGreaterThanOrEqual(0);
    expect(Math.abs(left[firstNonZero])).toBeLessThan(0.02);
    const steady = peakAbs(left, firstNonZero + 100, firstNonZero + 1000);
    expect(steady).toBeGreaterThan(0.1);
    let maxStep = 0;
    for (let i = 1; i < left.length; i += 1) maxStep = Math.max(maxStep, Math.abs(left[i] - left[i - 1]));
    expect(maxStep).toBeLessThan(steady * 0.15);

    // Reverse, stretch, and grain produce finite audio in chop mode.
    const granularScore = makeScore(code, [{
      track: 'chops', layer: 0,
      sample: { origin: 'import', id: ID, root: 48, cuts: [0, 0.5, 1], reverse: true, stretch: 2, grain: 0.05 },
    }]);
    granularScore.tracks[0].layers[0].pcm = Float32Array.from({ length: SYNTH_SAMPLE_RATE }, (_, i) => i / SYNTH_SAMPLE_RATE);
    const granular = renderSongSynth(granularScore, { sampleRate: 24_000, seconds: 0.3 }).left;
    expect(granular.every(Number.isFinite)).toBe(true);
    expect(peakAbs(granular)).toBeGreaterThan(0.02);
  });

  it('fades out prior chop voices on the same layer over ~1 ms when choke is enabled without affecting other tracks or layers', () => {
    // Chop 0 = loud 440 Hz tone; Chop 1 = complete silence.
    // Playing Chop 0 at t=0 (duration 0.5s) then Chop 1 at t=0.1s reveals exactly whether Chop 0 was choked.
    const pcm = new Float32Array(SYNTH_SAMPLE_RATE);
    const half = SYNTH_SAMPLE_RATE / 2;
    for (let i = 0; i < half; i += 1) pcm[i] = 0.8 * Math.sin(2 * Math.PI * 440 * i / SYNTH_SAMPLE_RATE);

    const buildAndRender = (choke) => {
      // Put both notes on layer 0 of chops so they share the same sampler layer, plus a second track `other`.
      const singleLayerCode = `
        export default song({ bpm: 120, bars: 1 }, {
          chops: note("48").attack(0).sustain(1).release(0.2).gain(1),
          other: note("c4").sound("sine").attack(0).sustain(1).gain(0.5),
        });`;
      const score = makeScore(singleLayerCode, [
        {
          track: 'chops', layer: 0,
          add: [{ t: 0.1, n: 49, d: 0.3, velocity: 1 }],
          sample: { origin: 'import', id: ID, root: 48, cuts: [0, 0.5, 1], choke },
        },
      ]);
      // Ensure note 0 overlaps past t=0.1s.
      score.tracks[0].layers[0].notes[0].d = 0.5;
      score.tracks[0].layers[0].pcm = pcm;
      const chopsOnly = renderSongSynth(score, { sampleRate: RATE, seconds: 0.25, levels: { chops: 1, other: 0 } }).left;
      const otherOnly = renderSongSynth(score, { sampleRate: RATE, seconds: 0.25, levels: { chops: 0, other: 1 } }).left;
      return { chopsOnly, otherOnly };
    };

    const unchoked = buildAndRender(false);
    const choked = buildAndRender(true);

    // Before t=0.1s (accounting for 96-sample limiter lookahead), both sound identical.
    const beforeStart = Math.round(RATE * 0.02);
    const beforeEnd = Math.round(RATE * 0.09);
    expect(peakAbs(choked.chopsOnly, beforeStart, beforeEnd)).toBeGreaterThan(0.1);
    expect(peakAbs(unchoked.chopsOnly, beforeStart, beforeEnd)).toBeCloseTo(peakAbs(choked.chopsOnly, beforeStart, beforeEnd), 4);

    // At 5 ms after Chop 1 triggers (t=0.105s..0.2s), choked Chop 0 is completely silent while unchoked still rings!
    const afterStart = Math.round(RATE * 0.105) + 96;
    const afterEnd = Math.round(RATE * 0.2);
    expect(peakAbs(unchoked.chopsOnly, afterStart, afterEnd)).toBeGreaterThan(0.1);
    expect(peakAbs(choked.chopsOnly, afterStart, afterEnd)).toBeLessThan(1e-4);

    // Other track is completely unaffected by choke on `chops`.
    expect(peakAbs(choked.otherOnly, afterStart, afterEnd)).toBeCloseTo(peakAbs(unchoked.otherOnly, afterStart, afterEnd), 5);
  });

  it('keeps choke isolated to its own layer when a track has two sampler layers', () => {
    const pcm = new Float32Array(SYNTH_SAMPLE_RATE);
    const half = SYNTH_SAMPLE_RATE / 2;
    for (let i = 0; i < half; i += 1) pcm[i] = 0.8 * Math.sin(2 * Math.PI * 330 * i / SYNTH_SAMPLE_RATE);

    const code = `export default song({ bpm: 120, bars: 1 }, {
      layered: stack(
        note("48").attack(0).sustain(1).gain(1),
        note("48").attack(0).sustain(1).gain(1)
      ),
    });`;
    const score = makeScore(code, [
      {
        track: 'layered', layer: 0,
        add: [{ t: 0.1, n: 49, d: 0.3, velocity: 1 }],
        sample: { origin: 'import', id: ID, root: 48, cuts: [0, 0.5, 1], choke: true },
      },
      {
        track: 'layered', layer: 1,
        sample: { origin: 'import', id: ID, root: 48, cuts: [0, 0.5, 1], choke: true },
      },
    ]);
    score.tracks[0].layers[0].notes[0].d = 0.5;
    score.tracks[0].layers[1].notes[0].d = 0.5;
    score.tracks[0].layers[0].pcm = pcm;
    score.tracks[0].layers[1].pcm = pcm;

    const { left } = renderSongSynth(score, { sampleRate: RATE, seconds: 0.25 });
    // Layer 0 was choked at 0.1s, but Layer 1 still rings cleanly past 0.11s.
    expect(peakAbs(left, Math.round(RATE * 0.12), Math.round(RATE * 0.2))).toBeGreaterThan(0.1);
  });
});
