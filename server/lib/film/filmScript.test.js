import { expect, it } from 'vitest';
import { filmScript, insertFilmTake } from './filmScript.js';

const body = ['EXT. PIER', '[[SHOT pier 4s | Wide.]]', '  [[TAKE pier.png | Frame]]', 'Rain.', '[[SHOT cabin 2s]]', 'A door.'].join('\r\n');

it('appends a take after the shot\'s takes so its default take stays first, keeping indentation and line endings', () => {
  const next = insertFilmTake(body, 'pier', 'clip.mp4', 'Video Gen clip');
  expect(next).toBe(body.replace('  [[TAKE pier.png | Frame]]', '  [[TAKE pier.png | Frame]]\r\n  [[TAKE clip.mp4 | Video Gen clip]]'));
  expect(filmScript(next).scenes[0].takes.map(take => take.filename)).toEqual(['pier.png', 'clip.mp4']);
  const first = insertFilmTake(body, 'cabin', 'still.png', 'a | b ] [c');
  expect(first).toBe(body.replace('[[SHOT cabin 2s]]', '[[SHOT cabin 2s]]\r\n[[TAKE still.png | a b c]]'));
  expect(filmScript(first).issues).toEqual([]);
});

it('leaves the body alone for an unknown, provisional or duplicated shot, a non-gallery file or a listed take', () => {
  expect(insertFilmTake(body, 'gone', 'clip.mp4')).toBe(body);
  expect(insertFilmTake('EXT. PIER\nRain.', 'auto-1', 'clip.mp4')).toBe('EXT. PIER\nRain.');
  const twice = '[[SHOT a 1s]]\nOne.\n[[SHOT a 1s]]\nTwo.';
  expect(insertFilmTake(twice, 'a', 'clip.mp4')).toBe(twice);
  expect(insertFilmTake(body, 'pier', '../clip.mp4')).toBe(body);
  expect(insertFilmTake(body, 'pier', 'notes.txt')).toBe(body);
  expect(insertFilmTake(body, 'pier', 'pier.png')).toBe(body);
});
