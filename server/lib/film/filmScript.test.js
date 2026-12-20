import { describe, expect, it } from 'vitest';
import { filmDefaultTake, filmScript, filmTakeAdditions, insertFilmTake } from './filmScript.js';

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

it('names the first take that is not rejected, optionally a still, and null when none is left', () => {
  const take = (filename, extra = {}) => ({ filename, src: `/data/${filename}`, video: /\.mp4$/.test(filename), ...extra });
  const shot = { takes: [take('a.png', { review: 'rejected' }), take('b.mp4'), take('c.png')] };
  expect(filmDefaultTake(shot).filename).toBe('b.mp4');
  expect(filmDefaultTake(shot, { kind: 'still' }).filename).toBe('c.png');
  expect(filmDefaultTake({ takes: [take('a.png', { review: 'rejected' }), take('b.png', { review: 'approved' })] }).filename).toBe('b.png');
  expect(filmDefaultTake({ takes: [take('a.png', { review: 'rejected' })] })).toBeNull();
  expect(filmDefaultTake({ takes: [] })).toBeNull();
  expect(filmDefaultTake(undefined)).toBeNull();
});

describe('filmTakeAdditions', () => {
  const body = 'EXT. PIER - DAY\n\n[[SHOT pier 4s | Wide.]]\nA boat drifts.\n\n[[SHOT cabin 3s | Close.]]\nA lamp burns.\n';

  it('returns the take lines added on two shots', () => {
    let next = insertFilmTake(body, 'pier', 'a.png', 'Still A');
    next = insertFilmTake(next, 'cabin', 'b.mp4', 'Clip B');
    expect(filmTakeAdditions(body, next)).toEqual([
      { shotId: 'pier', filename: 'a.png', label: 'Still A' },
      { shotId: 'cabin', filename: 'b.mp4', label: 'Clip B' },
    ]);
  });

  it('returns null when anything besides take lines changed', () => {
    const next = insertFilmTake(body, 'pier', 'a.png', 'Still A').replace('A boat drifts.', 'A boat sinks.');
    expect(filmTakeAdditions(body, next)).toBeNull();
  });

  it('returns an empty list for identical text', () => {
    expect(filmTakeAdditions(body, body)).toEqual([]);
  });
});
