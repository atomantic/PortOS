import { it, expect } from 'vitest';
import { validateSongSynthScore } from './songSynthScore.js';
import { compileSongSynth } from './songSynthLanguage.js';
import { renderSongSynth } from './songSynthEngine.js';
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
