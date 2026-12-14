import { expect, it } from 'vitest';
import { compileSongSynth } from './songSynthLanguage.js';
import { createSongSynthEngine, renderSongSynth, automationValue, interpolatedPeak } from './songSynthEngine.js';
import { validateStudioScore, writeStudio } from './songSynthStudio.js';
import { SONG_SYNTH_REFERENCE } from './songSynthReference.js';

const source = 'export default song({bpm:120,bars:2},{keys:note("c4 e4").sound("sine").gain(0.6)});';
const check = (patch, settings = {}) => validateStudioScore(compileSongSynth(source), writeStudio(source, {
  patches: [{ track: 'keys', layer: 0, ...patch }], ...settings,
}));
function render(patch, settings) {
  const checked = check(patch, settings);
  expect(checked.error).toBeUndefined();
  const { left, right } = renderSongSynth(checked.score, { sampleRate: 12000, seconds: 1.5 });
  expect(left.every(Number.isFinite) && right.every(Number.isFinite)).toBe(true);
  return Buffer.from(left.buffer);
}

it('meters both sides of the post-fader signal, including a muted hard-right lane', () => {
  const { score } = check({ voice: { pan: 1, sustain: 1, attack: 0 } });
  for (const level of [1, 0.5, 0]) {
    const engine = createSongSynthEngine(score, 12000, { levels: { keys: level } });
    const left = new Float32Array(1200);
    const right = new Float32Array(1200);
    engine.process(left, right, left.length);
    expect(Math.max(...left)).toBeLessThan(1e-6);
    expect(engine.trackPeaks[0]).toBeCloseTo(0.3 * 0.6 * level, 2);
    expect(Math.max(...right)).toBeCloseTo(engine.trackPeaks[0], 2);
  }
});

it('accepts the prompt example and keeps studio layers and indexed edits through arrangement', () => {
  const line = SONG_SYNTH_REFERENCE.split('\n').find((row) => row.startsWith('// @synth-studio'));
  const { score } = validateStudioScore(compileSongSynth(source), source + '\n' + line);
  expect(score.tracks[1].layers[0].notes[0]).toMatchObject({ t: 0, n: 60, p: { blend: 0.2 } });
  const result = check({ notes: { 0: { at: 0, pitch: 60, remove: true }, 4: { at: 0.15, pitch: 51, n: 53 } },
    add: [{ t: 0.15, n: 51, d: 0.25 }], group: 0, groove: { human: 0.01 }, table: [-1, 0, 1] },
  { groups: [{ width: 1 }], sections: [{ name: 'Start', from: 0, to: 1 }] });
  const layer = result.score.tracks[0].layers[0];
  expect(result.score.tracks[0].group).toBe(0);
  expect(layer.table).toEqual([-1, 0, 1]);
  expect(layer.notes[0]).toMatchObject({ n: 53, studioIndex: 4, anchor: { at: 0.15, pitch: 51 } });
  expect(layer.notes).toHaveLength(2);
});

it.each([
  { voice: { scoop: -2, scooptime: 0.16 } },
  { voice: { osc2: 'triangle', interval: 7, blend: 0.4, sync: 1, ring: 0.2 } },
  { voice: { ftype: 'band', lpf: 750, filter2: 'notch', cutoff2: 660, parallel: 0.5, drift: 0.4 } },
  { voice: { fm: 2.5, fmfeedback: 0.75 } },
  { voice: { velocity: 0.55, velcut: 4, velattack: 1, resonate: 0.3 } },
  { routes: [{ source: 'envelope', target: 'pitch', amount: 0.2 }] },
  { notes: { 0: { at: 0, pitch: 60, expression: { bend: { points: [[0, -2], [0.25, 0]] } } } } },
  { effects: { eqgain: -6, eqfreq: 330, threshold: -32, ratio: 4, midgain: -1, hall: 0.5 } },
  { automation: { gain: { points: [[0, 0.6], [0.4, 0.1]], shape: 'exp' } } },
  { groove: { human: 0.04, accent: 0.3, crescendo: -0.5 } },
])('changes the rendered waveform deterministically for %j', (patch) => {
  const changed = render(patch);
  expect(changed.equals(render({}))).toBe(false);
  expect(changed.equals(render(patch))).toBe(true);
});

it('automates at fractional bars and respects region and group boundaries', () => {
  const shape = { points: [[0, 1, 0.2], [0.5, 0]], shape: 'bezier', from: 1, to: 5, repeat: 1 };
  expect(automationValue(shape, 0, 9)).toBe(9);
  expect(automationValue(shape, 2.25, 9)).toBeCloseTo(0.65);
  expect(automationValue(shape, 3.75, 9)).toBe(0);
  expect(render({ group: 0 }, { groups: [{ volume: 0 }] }).every((v) => v === 0)).toBe(true);
  expect(render({ automation: { volume: { points: [[0, 0]] } } }).every((v) => v === 0)).toBe(true);
});

it('requires a local sample and plays sliced, reversed and granular audio', () => {
  const sample = { id: 'f'.repeat(64), start: 0.1, end: 0.9 };
  const { score } = check({ sample });
  const layer = score.tracks[0].layers[0];
  expect(() => renderSongSynth(score)).toThrow(/Relink/);
  layer.pcm = Float32Array.from({ length: 48000 }, (_, i) => i / 48000);
  const play = () => renderSongSynth(score, { sampleRate: 12000, seconds: 0.3 }).left;
  const first = play();
  layer.sample.reverse = true;
  expect(play()[500]).toBeGreaterThan(first[500] * 3);
  layer.sample.grain = 0.06;
  layer.sample.stretch = 2;
  expect(play().every(Number.isFinite)).toBe(true);
});

it.each([
  { sample: { id: '../clip.wav' } }, { sample: { id: 'f'.repeat(64), start: 0.9, end: 0.5 } },
  { routes: [{ source: 'mic', target: 'pitch', amount: 1 }] }, { table: [2, 0] },
  { automation: { blend: { points: [[0, 0.5], [0, 1]] } } }, { group: 1 },
  { automation: { volume: { shape: 'exp', points: [[0, 0]] } } },
  { notes: { 0: { at: 0, pitch: 60, expression: { pressure: { points: [[0, 3]] } } } } },
])('rejects unsafe or invalid studio edits %j', (patch) => {
  expect(check(patch).ok).toBe(false);
});

it('moves held notes across the stereo field, returns to the base pan and leaves the score unchanged', () => {
  const { score } = check({ voice: { pan: 0 }, automation: { pan: { from: 0.1, to: 0.3, points: [[0, 1]] } } });
  const original = JSON.stringify(score);
  const { left, right } = renderSongSynth(score, { sampleRate: 12000, seconds: 1 });
  expect(Math.max(...right.slice(0, 2000))).toBeLessThan(1e-6);
  expect(Math.max(...right.slice(3000, 6000))).toBeGreaterThan(0.05);
  expect(Math.max(...left.slice(3000, 6000))).toBeLessThan(1e-6);
  expect(Math.max(...right.slice(8000))).toBeLessThan(1e-6);
  expect(JSON.stringify(score)).toBe(original);
});

it('transposes a reprise and changes dynamics without changing the theme', () => {
  const { score } = check({}, { sections: [{ name: 'Theme', from: 0, to: 1 },
    { name: 'Answer', from: 0, to: 1, transpose: 12, dynamics: 0.5 }] });
  const notes = score.tracks[0].layers[0].notes;
  expect(notes.map((n) => n.n)).toEqual([60, 64, 72, 76]);
  expect(notes[2].p.velocity).toBe(0.5);
});

it('moves vowel resonances independently of the note and the starting vowel', () => {
  const voice = { vowel: 'u', voweltime: 0.25 };
  const fixed = render({ voice });
  const sweep = render({ voice: { ...voice, vowelto: 'e' } });
  expect(sweep.equals(fixed)).toBe(false);
  expect(sweep.equals(render({ voice: { ...voice, vowelto: 'e', throat: -4 } }))).toBe(false);
});

it('delays only the wet signal and controls the decay independently of room size', () => {
  const play = (send, delay, fade) => {
    const code = 'export default song({bpm:120,bars:1},{p:note("a4").legato(0.02).room(' + send + ').roompredelay(' + delay + ').roomfade(' + fade + ')});';
    const { score } = validateStudioScore(compileSongSynth(code), code);
    return renderSongSynth(score, { sampleRate: 12000, seconds: 1 }).left;
  };
  const dry = play(0, 0, 1);
  const onset = (wet) => wet.findIndex((v, i) => Math.abs(v - dry[i]) > 1e-6);
  const instant = play(1, 0, 3);
  expect(onset(instant)).toBeGreaterThan(0);
  expect(onset(play(1, 0.1, 3)) - onset(instant)).toBe(1200);
  const tail = (wet) => wet.slice(-2400).reduce((sum, v) => sum + v * v, 0);
  expect(tail(instant)).toBeGreaterThan(100 * tail(play(1, 0, 0.25)));
});

it('catches peaks between samples on a phase-offset quarter-rate tone', () => {
  const peak = (truePeak) => {
    const { score } = check({ voice: { gain: 4, sustain: 1 }, table: [1, 1, -1, -1],
      notes: { 0: { at: 0, pitch: 60, n: 69 + 12 * Math.log2(12000 / 440) } } },
    { master: { truePeak, ceiling: -3, gain: 2 } });
    const { left } = renderSongSynth(score, { sampleRate: 48000, seconds: 0.1 });
    return left.reduce((max, v, i) => Math.max(max, Math.abs(v), interpolatedPeak(left, i - 11)), 0);
  };
  const ceiling = 10 ** (-3 / 20);
  expect(peak(false)).toBeGreaterThan(ceiling * 1.2);
  expect(peak(true)).toBeLessThanOrEqual(ceiling);
  expect(peak(true)).toBeGreaterThan(ceiling * 0.85);
});
