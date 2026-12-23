// @vitest-environment node
import { expect, it } from 'vitest';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { validateStudioScore } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { renderSongSynth } from '../../../../../server/lib/songSynth/songSynthEngine.js';
import { animationCues, scoreStarter, shotCues, themeSeed } from './scoreStarters';

function score(input) {
  const { code } = scoreStarter(input);
  const checked = validateStudioScore(compileSongSynth(code), code);
  expect(checked).toMatchObject({ ok: true, warning: '' });
  return checked.score;
}

it('generates a stable, editable theme from a seed with no canon prose', () => {
  const theme = themeSeed('characters', { id: 'fictional-cast', name: 'Example Hero' });
  expect(Object.keys(theme)).toEqual(['kind', 'seed']);
  expect(scoreStarter(theme).code).not.toContain('fictional-cast');
  expect(score(theme)).toEqual(score(theme));
  const place = score({ ...theme, kind: 'places' });
  expect(place.tracks[1].layers[0].notes[0].s).toBe('sine');
  expect(score(theme).tracks[1].layers[0].notes[0].s).toBe('string');
  expect(score({ ...theme, kind: 'ambient' }).tracks[0].layers[0].bus.evolve).toBe(0.7);
});

it('aligns accents to shots or whole animation frames and excludes end markers', () => {
  const long = score({ kind: 'animation', seconds: 1200, hits: [0, 1199] });
  expect(long.seconds).toBe(1200);
  expect(long.tracks[0].layers[0].notes.at(-1).t).toBe(1199);
  const shots = score(shotCues({ scenes: [{ startSec: 0, endSec: 1.32 }, { startSec: 1.32, endSec: 5.1 }] }));
  expect(shots.seconds).toBeCloseTo(5.1);
  expect(shots.tracks[0].layers[0].notes.map((n) => n.t)).toEqual([0, 1.32]);
  const clip = score(animationCues({ format: { fps: 25, durationSeconds: 10 }, events: [{ atSeconds: 1.19 }, { atSeconds: 10 }],
    audio: { kind: 'procedural', events: [{ atSeconds: 0.52 }, { atSeconds: 1.2 }] } }));
  expect(clip.tracks[1].layers[0].notes.map((n) => n.t)).toEqual([0.52, 1.2]);
  expect(scoreStarter({ kind: 'animation', hits: ['hello'], seconds: 10 })).toBeNull();
});

it('evolves a seeded held texture across loops while keeping repeatable renders', () => {
  const source = 'export default song({bpm:120,bars:1,seed:4},{pad:note("a4").evolve(1)});';
  const render = () => renderSongSynth(compileSongSynth(source), { seconds: 4, sampleRate: 12000 }).left;
  const first = render();
  expect(first[1234]).toBe(render()[1234]);
  expect(first.slice(1000, 8000).some((value, i) => Math.abs(value - first[i + 25000]) > 0.001)).toBe(true);
});
