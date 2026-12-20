// @vitest-environment node
import { expect, it } from 'vitest';
import { filmScript, filmShotStatus, insertFilmTake, moveFilmTakeFirst, setFilmTakeReview } from './filmScript.js';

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
  expect(plan.scenes[0].takes).toEqual([expect.objectContaining({ src: '/data/images/film-01.png', name: 'film-01.png', video: false, review: null })]);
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

it('parses the three TAKE forms and reports an unknown review word while the take still plays', () => {
  const plan = filmScript('[[SHOT a 5s]]\n[[TAKE a.png]]\n[[TAKE b.png | Frame]]\n[[TAKE c.mp4 | Motion | Approved]]\n[[TAKE d.png | Frame | maybe]]\n[[TAKE e.png | Frame | approved | extra]]');
  expect(plan.scenes[0].takes.map(({ name, review }) => [name, review])).toEqual([
    ['a.png', null], ['Frame', null], ['Motion', 'approved'], ['Frame', null], ['Frame', null],
  ]);
  expect(plan.issues).toHaveLength(2);
});

it('rewrites only the chosen TAKE line, round-trips and survives a take reorder', () => {
  const body = 'EXT. BAY\r\n[[SHOT a 2s]]\r\n[[TAKE one.png]]\r\n[[TAKE two.mp4 | Motion]]\r\nRain.';
  const [, two] = filmScript(body).scenes[0].takes;
  const approved = setFilmTakeReview(body, two, 'approved');
  expect(approved).toBe(body.replace('[[TAKE two.mp4 | Motion]]', '[[TAKE two.mp4 | Motion | approved]]'));
  const [one] = filmScript(approved).scenes[0].takes;
  const both = setFilmTakeReview(approved, one, 'rejected');
  expect(both).toContain('[[TAKE one.png | one.png | rejected]]');
  const reordered = both.replace('[[TAKE one.png | one.png | rejected]]\r\n[[TAKE two.mp4 | Motion | approved]]', '[[TAKE two.mp4 | Motion | approved]]\r\n[[TAKE one.png | one.png | rejected]]');
  expect(filmScript(reordered).scenes[0].takes.map(item => item.review)).toEqual(['approved', 'rejected']);
  const [again] = filmScript(both).scenes[0].takes;
  expect(setFilmTakeReview(both, again, null)).toBe(both.replace('[[TAKE one.png | one.png | rejected]]', '[[TAKE one.png | one.png]]'));
  expect(setFilmTakeReview(body + ' ', { ...two, start: two.start + 1 }, 'approved')).toBeNull();
  expect(setFilmTakeReview(body, two, 'maybe')).toBeNull();
});

it('ranks a shot by its best unrejected saved take', () => {
  const status = text => filmShotStatus(filmScript(`[[SHOT a 2s]]\n${text}`).scenes[0]);
  expect(status('')).toBe('none');
  expect(status('[[TAKE a.png]]')).toBe('still');
  expect(status('[[TAKE a.png]]\n[[TAKE a.mp4]]')).toBe('clip');
  expect(status('[[TAKE a.png | x | approved]]\n[[TAKE a.mp4]]')).toBe('still-approved');
  expect(status('[[TAKE a.png | x | approved]]\n[[TAKE a.mp4 | y | approved]]')).toBe('clip-approved');
  expect(status('[[TAKE a.png | x | rejected]]')).toBe('none');
});

const twoShots = [
  'EXT. BAY', '[[SHOT a 2s]]', '[[TAKE one.png | First]]', 'Rain.', '[[TAKE two.mp4 | Motion | approved]]', '[[TAKE three.png]]',
  '[[SHOT b 2s]]', '[[TAKE two.mp4 | Other shot]]', 'Wind.',
].join('\n');

it('moves one saved take first without touching other shots, labels, reviews or the order of the rest', () => {
  const moved = moveFilmTakeFirst(twoShots, 'a', 'two.mp4');
  expect(moved).toBe(twoShots.replace('[[TAKE one.png | First]]', '[[TAKE two.mp4 | Motion | approved]]')
    .replace('[[TAKE two.mp4 | Motion | approved]]\n[[TAKE three', '[[TAKE one.png | First]]\n[[TAKE three'));
  expect(filmScript(moved).scenes.map(shot => shot.takes.map(item => item.filename))).toEqual([['two.mp4', 'one.png', 'three.png'], ['two.mp4']]);
  expect(moveFilmTakeFirst(twoShots, 'a', 'one.png')).toBe(twoShots);
  expect(moveFilmTakeFirst(twoShots, 'a', 'missing.png')).toBe(twoShots);
  expect(moveFilmTakeFirst(twoShots, 'nope', 'two.mp4')).toBe(twoShots);
  expect(moveFilmTakeFirst(`${twoShots}\n[[SHOT a 1s]]`, 'a', 'two.mp4')).toBe(`${twoShots}\n[[SHOT a 1s]]`);
});

it('adds a gallery take after the last note without changing the default and keeps CRLF', () => {
  const added = insertFilmTake(twoShots, 'a', 'upload-1234ab56.mp4', 'my | [take]\n.mp4');
  expect(added).toBe(twoShots.replace('[[TAKE three.png]]', '[[TAKE three.png]]\n[[TAKE upload-1234ab56.mp4 | my take .mp4]]'));
  expect(filmScript(added).scenes[0].takes.map(item => item.filename)).toEqual(['one.png', 'two.mp4', 'three.png', 'upload-1234ab56.mp4']);
  expect(filmScript(added).issues).toEqual([]);
  const crlf = twoShots.replaceAll('\n', '\r\n');
  expect(insertFilmTake(crlf, 'b', 'x.png')).toBe(crlf.replace('[[TAKE two.mp4 | Other shot]]', '[[TAKE two.mp4 | Other shot]]\r\n[[TAKE x.png]]'));
  const bare = '[[SHOT a 2s]]\nRain.';
  expect(insertFilmTake(bare, 'a', 'x.png', 'Frame')).toBe('[[SHOT a 2s]]\n[[TAKE x.png | Frame]]\nRain.');
  expect(insertFilmTake('[[SHOT a 2s]]', 'a', 'x.png')).toBe('[[SHOT a 2s]]\n[[TAKE x.png]]');
});

it('refuses to add a take to a missing, provisional or ambiguous shot or a non-gallery name, and does not repeat a file', () => {
  expect(insertFilmTake(twoShots, 'nope', 'x.png')).toBeNull();
  expect(insertFilmTake('EXT. BAY\nRain.', 'auto-1', 'x.png')).toBeNull();
  expect(insertFilmTake(`${twoShots}\n[[SHOT a 1s]]`, 'a', 'x.png')).toBeNull();
  expect(insertFilmTake(twoShots, 'a', '../x.png')).toBeNull();
  expect(insertFilmTake(twoShots, 'a', 'one.png')).toBe(twoShots);
});
