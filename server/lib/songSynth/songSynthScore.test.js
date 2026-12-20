import { describe, expect, it } from 'vitest';
import { compileSongSynth } from './songSynthLanguage.js';
import { songSynthPreview, validateSongSynthScore } from './songSynthScore.js';
import { SONG_SYNTH_DEMOS, SONG_SYNTH_TEMPLATE } from './songSynthDemo.js';
import { SONG_SYNTH_EXAMPLE, SONG_SYNTH_REFERENCE } from './songSynthReference.js';
import { validateStudioScore } from './songSynthStudio.js';
import { renderSongSynth } from './songSynthEngine.js';

const compiled = () => JSON.parse(JSON.stringify(compileSongSynth(`
  const kick = sound("kick*4");
  const lead = note("c4 e4").lpf(900).buslpf(sine.exp(200, 4000));
  export default song({ title: "T", bpm: 120, bars: 2 }, { kick, 0.5: { lead } });`)));

describe('song synth score validation', () => {
  it('accepts a compiled score and rebuilds it without unknown keys', () => {
    const raw = compiled();
    raw.extra = 'x';
    raw.tracks[0].layers[0].notes[0].evil = 'x';
    raw.tracks[1].layers[0].bus.unknown = 1;
    const checked = validateSongSynthScore(raw);
    expect(checked.ok).toBe(true);
    expect(checked.score.extra).toBeUndefined();
    expect(checked.score.tracks[0].layers[0].notes[0]).toEqual({ t: 0, d: 0.5, s: 'kick' });
    expect(checked.score.tracks[1].layers[0].bus.unknown).toBeUndefined();
    expect(checked.score.tracks[1].intensity).toBe(0.5);
    expect(checked.score.seconds).toBe(4);
  });

  it('clamps numbers into range instead of trusting the sandbox', () => {
    const raw = compiled();
    raw.tracks[1].layers[0].notes[0].p.lpf = 9e9;
    raw.tracks[1].layers[0].bus.buslpf.high = 9e9;
    const checked = validateSongSynthScore(raw);
    expect(checked.score.tracks[1].layers[0].notes[0].p.lpf).toBe(20000);
    expect(checked.score.tracks[1].layers[0].bus.buslpf.high).toBe(20000);
  });

  it.each([
    ['a foreign object', () => ({ format: 'other' }), /did not compile/],
    ['an unknown sound', (raw) => { raw.tracks[0].layers[0].notes[0].s = 'https://example.com/a.wav'; return raw; }, /not built in/],
    ['a non-finite time', (raw) => { raw.tracks[0].layers[0].notes[0].t = 'NaN'; return raw; }, /outside the song/],
    ['a bad signal', (raw) => { raw.tracks[1].layers[0].bus.buslpf = { shape: 'evil' }; return raw; }, /unusable effect/],
    ['a bad control type', (raw) => { raw.tracks[1].layers[0].notes[0].p.lpf = {}; return raw; }, /unusable "lpf"/],
    ['duplicate names', (raw) => { raw.tracks[1].name = 'kick'; return raw; }, /its own name/],
    ['no tempo', (raw) => { raw.bpm = Infinity; return raw; }, /tempo/],
  ])('rejects %s', (_label, mutate, pattern) => {
    const checked = validateSongSynthScore(mutate(compiled()));
    expect(checked.ok).toBe(false);
    expect(checked.error).toMatch(pattern);
  });

  it('pictures a score as tracks and note onsets for the lane view', () => {
    const preview = songSynthPreview(validateSongSynthScore(compiled()).score);
    expect(preview).toMatchObject({ bpm: 120, bars: 2, seconds: 4, tracks: [{ name: 'kick' }, { name: 'lead', intensity: 0.5 }] });
    expect(preview.events).toHaveLength(12);
    expect(preview.events[0]).toEqual({ t: 0, d: 0.5, track: 0 });
    expect(preview.tracks[0].windows).toEqual([[0, 2]]);
  });

  it('drops unusable track windows instead of passing them to the lane view', () => {
    const raw = compiled();
    raw.tracks[0].windows = [[3, 1]];
    raw.tracks[1].windows = 'everywhere';
    const { score } = validateSongSynthScore(raw);
    expect(score.tracks.map((track) => track.windows)).toEqual([undefined, undefined]);
  });
});

// Each shipped demo is compiled and rendered once; the groove/clipping and
// ending-falloff checks share the buffer. Looping demos only need the bars
// the groove check reads, so only the full-length (non-looping) songs render in full.
const DEMO_SAMPLE_RATE = 8000;
const GROOVE_BARS = 10;
const demoRenders = new Map();
const renderedDemo = ({ title, song, loops }) => {
  if (!demoRenders.has(title)) {
    const checked = validateStudioScore(JSON.parse(JSON.stringify(compileSongSynth(song))), song);
    const seconds = loops ? checked.score.barSeconds * GROOVE_BARS : undefined;
    demoRenders.set(title, { checked, ...renderSongSynth(checked.score, { sampleRate: DEMO_SAMPLE_RATE, seconds }) });
  }
  return demoRenders.get(title);
};

describe('shipped song synth sources', () => {
  it.each(SONG_SYNTH_DEMOS)('the demo song "$title" compiles, validates and plays without clipping', (demo) => {
    const { checked, left } = renderedDemo(demo);
    expect(checked.ok).toBe(true);
    expect(checked.score.title).toBe(demo.title);
    expect(checked.score.tracks.length).toBeGreaterThanOrEqual(8);
    // Bars 8-10: the groove is in.
    const from = Math.round(checked.score.barSeconds * 8 * DEMO_SAMPLE_RATE);
    const to = Math.round(checked.score.barSeconds * GROOVE_BARS * DEMO_SAMPLE_RATE);
    let max = 0;
    for (let i = from; i < to; i += 1) max = Math.max(max, Math.abs(left[i]));
    expect(left.every(Number.isFinite)).toBe(true);
    expect(max).toBeGreaterThan(0.3);
    expect(max).toBeLessThanOrEqual(0.999);
  });

  it.each(SONG_SYNTH_DEMOS.filter((demo) => !demo.loops))('the ending of "$title" falls below the loudest bar', (demo) => {
    const { checked: { score }, left } = renderedDemo(demo);
    const bar = Math.round(score.barSeconds * DEMO_SAMPLE_RATE);
    const energy = (index) => {
      let sum = 0;
      for (let i = index * bar; i < Math.min(left.length, (index + 1) * bar); i += 1) sum += left[i] * left[i];
      return sum;
    };
    const loudest = Math.max(...Array.from({ length: score.bars }, (_, index) => energy(index)));
    expect(energy(score.bars - 1)).toBeLessThan(loudest * 0.2);
  });

  it('the new-track template compiles, validates and makes sound on every track', () => {
    const checked = validateSongSynthScore(JSON.parse(JSON.stringify(compileSongSynth(SONG_SYNTH_TEMPLATE))));
    expect(checked.ok).toBe(true);
    expect(checked.score.tracks.map((track) => track.name)).toEqual(['kick', 'hats', 'clap', 'bass', 'keys', 'lead']);
    expect(checked.score.tracks.every((track) => track.layers.some((layer) => layer.notes.length > 0))).toBe(true);
    const { left } = renderSongSynth(checked.score, { sampleRate: 11025, seconds: checked.score.barSeconds * 2 });
    expect(left.every(Number.isFinite)).toBe(true);
    expect(Math.max(...left.map(Math.abs))).toBeGreaterThan(0.2);
  });

  it('plays the song written for Walzer as written: every track sounds and the master stage is read', () => {
    const { song } = SONG_SYNTH_DEMOS.find((demo) => demo.id === 'kanal-fable');
    expect(song).toContain('from "walzerjs"');
    const { score } = validateSongSynthScore(JSON.parse(JSON.stringify(compileSongSynth(song))));
    expect(score.tracks.map((track) => [track.name, track.intensity])).toEqual([
      ['sub', undefined], ['pad', undefined], ['seq', 0.25], ['drip', 0.25],
      ['kick', 0.4], ['snare', 0.4], ['hats', 0.4], ['toms', 0.4], ['bell', 0.55], ['lead', 0.55],
    ]);
    expect(score.tracks.every((track) => track.layers.some((layer) => layer.notes.length > 0))).toBe(true);
    expect(score.master).toMatchObject({ gain: 1.1, ceiling: -1, compressor: { threshold: -14, ratio: 2.4 } });
    expect(score.tracks[2].layers[0].notes).toHaveLength(16 * 24);
  });

  it('documents common methods and compiles the reference example', () => {
    expect(validateSongSynthScore(compileSongSynth(SONG_SYNTH_EXAMPLE)).ok).toBe(true);
    for (const name of ['lpf', 'vowel', 'buslpf', 'delaysync', 'duck', 'during', 'voicing', 'arp', 'stack', 'saturate', 'crush', 'coarse', 'wow', 'crackle']) {
      expect(SONG_SYNTH_REFERENCE).toContain(name);
    }
  });

  it('preserves extended chord voicings, fractional pitch and off-grid timing through Studio validation', () => {
    const source = `export default song({ bpm: 60, bars: 2 }, {
      Color: chord("Gm6 D7sus4 Cm11 GmM7"),
      Pitch: note("67.12@1.25 65@0.75").slow(1.5).late(0.25).during("0.25-1.75"),
    });`;
    const compiled = compileSongSynth(source);
    const checked = validateStudioScore(compiled, source);
    expect(checked.ok).toBe(true);
    for (const { tracks: [color, pitch] } of [compiled, checked.score]) {
      const chords = color.layers[0].notes;
      expect([0, 1, 2, 3].map((time) => chords.filter(({ t }) => t === time).map(({ n }) => n))).toEqual([
        [55, 58, 62, 64],
        [50, 55, 57, 60],
        [48, 51, 55, 58, 62, 65],
        [55, 58, 62, 66],
      ]);
      expect(pitch.layers[0].notes.map(({ t, d, n }) => ({ t, d, n }))).toEqual([
        { t: 1, d: 3.75, n: 67.12 },
        { t: 4.75, d: 2.25, n: 65 },
      ]);
    }
  });
});
