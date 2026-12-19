// @vitest-environment node
import { expect, it } from 'vitest';
import { filmScript } from './filmScript.js';

it('separates dialogue and direction, preserving scenes without explicit shots', () => {
  const plan = filmScript('EXT. SHORE - DAY\r\n\r\nWaves.\r\n\r\nLEE (V.O.)\r\nOne\r\ntwo\r\n\r\nINT. BUS\nA seat.');
  expect(plan.scenes).toHaveLength(2);
  expect(plan.scenes[0]).toMatchObject({ action: 'Waves.', estimated: true, narration: [{ name: 'LEE (V.O.)', text: 'One\ntwo' }] });
  expect(plan.duration).toBe(16);
  expect(filmScript('').scenes).toEqual([]);
});

it('keeps multiple shots in one scene, rejects ambiguous IDs and malformed times', () => {
  const plan = filmScript('EXT. PARK\n[[SHOT x 2.2s]]\nHi\n[[SHOT y 3.1s]]\nBye');
  expect(plan.sections).toEqual([{ label: 'EXT. PARK', startSec: 0, endSec: 5.3, number: 1, sourceStart: 0 }]);
  expect(filmScript('[[SHOT x 0s]]\n[[SHOT x 7s]]\n[[SHOT x Ls]]').issues).toHaveLength(3);
});

it('accepts only gallery filenames under explicit shots and keeps take notes out of action', () => {
  const plan = filmScript('[[TAKE orphan.png]]\n[[SHOT a 5s]]\n[[TAKE ../other.mp4]]\n[[TAKE https://example.org/a.jpg]]\n[[TAKE film-01.png]]\nRain.');
  expect(plan.issues).toHaveLength(3);
  expect(plan.scenes[0].action).toBe('Rain.');
  expect(plan.scenes[0].takes).toEqual([{ src: '/data/images/film-01.png', name: 'film-01.png', video: false }]);
});

it('maps an excerpt to the original CRLF text and keeps speech and action in script order', () => {
  const passage = 'One.\r\n\r\nLEE\r\nTwo.\r\n\r\nThree.';
  const body = 'EXT. BAY\r\n\r\n[[SHOT a 2s]]\r\n[[TAKE sea.png]]\r\n' + passage + '\r\n\r\n[[SHOT b 5s]]\r\nFour.';
  const [one, two] = filmScript(body).scenes;
  expect(body.slice(one.sourceStart, one.sourceEnd)).toBe(passage);
  expect(one.blocks.map(block => block.text)).toEqual(['One.', 'Two.', 'Three.']);
  expect(body.slice(two.sourceStart, two.sourceEnd)).toBe('Four.');
});

it('groups scenes into authored chapters without changing shot identity, cues or timing', () => {
  const open = 'Title: My Film\r\n\r\nEXT. YARD\r\n[[SHOT door 2s]]\r\nDoor opens.\r\n\r\n';
  const middle = '[[CHAPTER crossing | The Crossing]]\r\nEXT. ROAD\r\n[[SHOT road 3s]]\r\n[[SOUND Wind]]\r\nWalk.\r\n';
  const body = open + middle + '[[CHAPTER another | Another Story]]\r\n';
  const plan = filmScript(body);
  expect(plan.issues).toEqual([]);
  expect(plan.chapters).toMatchObject([
    { id: null, shotCount: 1, startSec: 0, endSec: 2, sourceEnd: open.length },
    { id: 'crossing', title: 'The Crossing', shotCount: 1, startSec: 2, endSec: 5, sourceStart: open.length, sourceEnd: open.length + middle.length },
    { id: 'another', shotCount: 0, startSec: 5, endSec: 5 },
  ]);
  expect(plan.scenes.map(shot => [shot.sceneId, shot.chapterId, shot.action, shot.sound])).toEqual([
    ['door', null, 'Door opens.', ''],
    ['road', 'crossing', 'Walk.', 'Wind'],
  ]);
  expect(body.slice(plan.scenes[0].sourceStart, plan.scenes[0].sourceEnd)).toBe('Door opens.');
  expect(filmScript('[[CHAPTER one | A]]\n[[CHAPTER ONE | B]]\n[[CHAPTER c]]').issues).toHaveLength(2);
});
