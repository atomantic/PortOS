// @vitest-environment node
import { expect, it } from 'vitest';
import { analyzeSong, mixSource, readMix } from './studioMix';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';

const song = 'export default song({ bars: 4, bpm: 120 }, { bass: note("c2"), sub: note("g2") });';

it('round trips mix settings with the module and preserves zero and default values', () => {
  const score = compileSongSynth(song);
  const mix = { intensity: 0, levels: { bass: 0, sub: 0.27 } };
  const saved = mixSource(song, mix, score.tracks);
  expect(compileSongSynth(saved)).toEqual(score);
  expect(readMix(saved)).toEqual(mix);
  expect(mixSource(saved, mix, score.tracks)).toBe(saved);
  expect(mixSource(saved, { intensity: 1, levels: {} }, score.tracks)).toBe(song);
  expect(readMix(saved.replace('0.27', 'null'))).toBeNull();
  expect(readMix('// PortOS mix ???')).toBeNull();
});

it('flags repeated notes, low register overlaps, endings and rests including held notes', () => {
  const hints = analyzeSong(compileSongSynth(song));
  expect(hints.map(({ bar }) => bar)).toEqual([0, 0, 3]);
  const sparse = compileSongSynth('export default song({bars:4,bpm:120}, { bass:note("a1").slow(2).during("0-2") });');
  expect(analyzeSong(sparse)).toEqual([{ bar: 2, text: 'No notes sounding' }]);
});
