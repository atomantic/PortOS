import { describe, it, expect } from 'vitest';
import { validateSongSynthScore } from './songSynthScore.js';
import { compileSongSynth } from './songSynthLanguage.js';
import { renderSongSynth } from './songSynthEngine.js';
import { compileRestrictedSongSynth } from './songSynthRestrictedSource.js';
import { SONG_SYNTH_DEMOS, SONG_SYNTH_TEMPLATE } from './songSynthDemo.js';
import { SONG_SYNTH_EXAMPLE } from './songSynthReference.js';
import { validateStudioScore, writeStudio, readStudio } from './songSynthStudio.js';

const source = 'export default song({bpm:120, bars:2},{keys:note("c4 e4")});';
const check = (patch) => validateStudioScore(compileSongSynth(source), writeStudio(source, { patches: [{ track: 'keys', layer: 0, ...patch }] }));

it('validates automation, preserves note identity through a time edit and renders the volume ramp', () => {
  const { score } = check({ notes: { 0: { at: 0, pitch: 60, t: 1.2 } }, curves: { volume: [0, 0, 1] } });
  expect(score.tracks[0].layers[0].notes[1].studioIndex).toBe(0);
  const { left } = renderSongSynth(score, { sampleRate: 12000 });
  expect(left.slice(0, 24000).every((n) => n === 0)).toBe(true);
  expect(left.slice(24000).some((n) => Math.abs(n) > 0.05)).toBe(true);
  const saved = writeStudio(source, { patches: [] });
  expect(readStudio(saved)).toEqual({ patches: [] });
  expect(writeStudio(saved, {})).toBe(source);
});

it.each([
  { curves: { volume: [0, 3] } }, { curves: { delay: [0] } }, { curves: { volume: [null, 0] } },
  { notes: { 1: { at: 1, pitch: 66, n: 67 } } }, { voice: { pan: 'x' } }, { sound: 'unknown' }, { layer: 8 },
])('refuses invalid studio input %j', (patch) => {
  expect(check(patch).ok).toBe(false);
});

it('keeps editable vocals portable and rejects unsafe phrase lengths before rendering', () => {
  const phrase = { lyrics: 'Sea glass', melody: '60@.5 0@1 57', body: 'female', bpm: 100, vibrato: 12 };
  const load = (fields) => check({ sample: { origin: 'chimera', phrase: { ...phrase, ...fields } } });
  expect(load({}).score.tracks[0].layers[0].sample).toMatchObject({ origin: 'chimera', root: 60, phrase });
  for (const melody of ['60@0', '0', '97', '48@Infinity', '48@16 48@16 48@16 48@16 48@16 48@16 48@16', '60@.25 '.repeat(129)]) {
    expect(load({ melody }).ok).toBe(false);
  }
  expect(load({ body: 'unknown' }).ok).toBe(false);
  expect(load({ lyrics: ' ' }).ok).toBe(false);
});

it('validates library filenames at both score boundaries and keeps browser sample origins', () => {
  const direct = (sample) => {
    const raw = compileSongSynth(source);
    raw.tracks[0].layers[0].sample = sample;
    return validateSongSynthScore(raw);
  };
  const sample = { origin: 'library', filename: 'Take .. 3.WAV', label: 'Lead vocal', sha256: 'a'.repeat(64) };
  for (const validate of [direct, (value) => check({ sample: value })]) {
    expect(validate(sample).score.tracks[0].layers[0].sample).toMatchObject({ ...sample, root: 60 });
    for (const filename of ['../take.wav', 'stems/take.wav', 'stems\\take.wav', 'C:take.wav', 'take.m3u8', 'take\0.wav']) {
      expect(validate({ ...sample, filename })).toMatchObject({ ok: false, error: expect.stringContaining('filename') });
    }
    expect(validate({ ...sample, sha256: 'invalid' }).ok).toBe(false);
    for (const origin of ['import', 'recording', 'file', 'mic']) {
      expect(validate({ origin, id: 'b'.repeat(64) }).score.tracks[0].layers[0].sample).toMatchObject({ origin, id: 'b'.repeat(64) });
    }
  }
});

describe('duck sources', () => {
  // The kick sits inside a drums stack, so no track is named "kick".
  const song = (duck, extra = '') => `const drums = stack(sound("kick*4"), sound("~ snare ~ snare"));
const pad = note("a3").sound("supersaw")${duck};
export default song({ bpm: 120, bars: 1 }, { drums, pad${extra} });`;
  const load = (code, studio) => {
    const full = studio ? writeStudio(code, studio) : code;
    return validateStudioScore(compileSongSynth(full), full);
  };

  it.each([
    ['another name', '.duck(0.6, 0.2, "kik")', 'kik'],
    ['the default name written out', '.duck(0.6, 0.2, "kick")', 'kick'],
    ['a name with no amount', '.duck(0, 0.2, "kik")', 'kik'],
  ])('refuses a named source no track has: %s', (_case, duck, name) => {
    for (const compile of [compileSongSynth, compileRestrictedSongSynth]) {
      const checked = validateStudioScore(compile(song(duck)), song(duck));
      expect(checked.ok).toBe(false);
      expect(checked.error).toContain(`Track "pad": duck() listens to a track named "${name}"; no track has that name.`);
      expect(checked.error).toContain('Tracks: drums, pad.');
    }
  });

  it('warns once about a missing default kick and leaves the score as it was', () => {
    const code = song('.duck(0.6)', ', bass: note("a1").duck(sine.range(0, 0.5))');
    const checked = load(code);
    expect(checked.ok).toBe(true);
    expect(checked.warning).toContain('a track named "kick" by default; no track has that name, so these play without ducking: pad, bass.');
    expect(checked.warning).toContain('Tracks: drums, pad, bass.');
    expect(checked.score).toEqual(validateSongSynthScore(compileSongSynth(code)).score);
    expect(checked.score.tracks[1].layers[0].bus).toEqual({ duck: 0.6, duckrelease: 0.18, duckBy: 'kick' });
  });

  it('stays quiet when the source exists or nothing asks to duck', () => {
    for (const code of [
      song('.duck(0.6)', ', kick: sound("kick*4")'), song('.duck(0.6, 0.2, "drums")'), song('.duck(0.6, 0.2, " drums ")'), song('.duck(0)'), song(''),
    ]) expect(load(code)).toMatchObject({ ok: true, warning: '' });
    const named = load(song('.duck(0.6, 0.2, "drums")'));
    expect(named.score.tracks[1].layers[0].bus).toEqual({ duck: 0.6, duckrelease: 0.2, duckBy: 'drums' });
  });

  it('judges the song after its studio line adds tracks, sources, ducking and groups', () => {
    const patch = (fields) => ({ patches: [{ track: 'pad', layer: 0, ...fields }] });
    expect(load(song('.duck(0.6, 0.2, "Echo")'), { lanes: ['Echo'] })).toMatchObject({ ok: true, warning: '' });
    expect(load(song('.duck(0.6)'), { lanes: ['kick'] })).toMatchObject({ ok: true, warning: '' });
    expect(load(song('.duck(0.6, 0.2, "kik")'), patch({ duckBy: 'drums' }))).toMatchObject({ ok: true, warning: '' });
    expect(load(song('.duck(0.6, 0.2, "kik")'), patch({ effects: { room: 0.2 } })).error).toContain('"kik"');
    expect(load(song(''), patch({ effects: { duck: 0.5 } })).warning).toContain('without ducking: pad.');
    expect(load(song('.duck(0)'), patch({ automation: { duck: { points: [[0, 0], [1, 0.8]] } } })).warning).toContain('without ducking: pad.');
    expect(load(song(''), { groups: [{ duck: 0.5 }, { name: 'Choir', duck: 0.5 }, { duck: 0.5, duckBy: 'drums' }] }).warning)
      .toContain('without ducking: mix group 1, mix group Choir.');
    const sections = [{ name: 'A', from: 0, to: 1 }];
    expect(load(song('.duck(0.6)'), { sections }).warning).toContain('without ducking: pad.');
  });

  it('finds every source in the built-in songs', () => {
    for (const code of [SONG_SYNTH_EXAMPLE, SONG_SYNTH_TEMPLATE, ...SONG_SYNTH_DEMOS.map((demo) => demo.song)]) expect(load(code)).toMatchObject({ ok: true, warning: '' });
  });
});
