import { expect, it } from 'vitest';
import { compileSongSynth } from './songSynthLanguage.js';
import { validateStudioScore, writeStudio } from './songSynthStudio.js';
import { createSongSynthEngine } from './songSynthEngine.js';

const song = 'export default song({bpm:120, bars:2},{lead:note("<c4 d4>")});';
const build = (sections) => validateStudioScore(compileSongSynth(song), writeStudio(song, { sections }));
const theme = { name: 'Theme', from: 0, to: 2, bpm: 60, endBpm: 120, beats: 3 };
it('maps repeated source bars to tempo and meter changes through playback and loop boundaries', () => {
  const { score, original } = build([{ name: 'Pickup', from: 1, to: 2 }, theme]);
  expect(original.bars).toBe(2);
  expect(score.barTimes).toEqual([0, 2, 5, 6.5]);
  expect(score.tracks[0].layers[0].notes.map(({ t, d, n }) => [t, d, n])).toEqual([[0, 2, 62], [2, 3, 60], [5, 1.5, 62]]);
  const engine = createSongSynthEngine(score, 12000);
  engine.setLoop(1, 2);
  const samples = new Float32Array(36012);
  engine.process(samples, new Float32Array(samples.length), samples.length);
  expect(engine.position()).toBeCloseTo(2.001, 5);
  expect(engine.loops()).toBe(1);
  engine.setScore(original);
  expect(engine.position()).toBeCloseTo(2.000667, 4);
});
it.each([{ bpm: 0 }, { beats: 1.5 }, { name: null }, { to: 3 }, { from: 2 }])('refuses an invalid section %j', (patch) => {
  expect(build([{ ...theme, ...patch }]).ok).toBe(false);
});

it('keeps long notes and late cues through a full-length arrangement', () => {
  const source = 'export default song({bpm:60,bars:300},{pad:note("d3").slow(50),end:sound("tom").atSeconds([1199])});';
  const section = { name: 'Full', from: 0, to: 300 };
  const { score } = validateStudioScore(compileSongSynth(source), writeStudio(source, { sections: [section, section] }));
  expect(score.seconds).toBe(2400);
  expect(score.tracks[0].layers[0].notes[0].d).toBe(200);
  expect(score.tracks[1].layers[0].notes.map(note => note.t)).toEqual([1199, 2399]);
});
