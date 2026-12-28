import { expect, it } from 'vitest';
import { filmDraftSummary } from './filmDraftSummary.js';

const script = [
  'EXT. PIER - DAY', '',
  '[[SHOT a 4s]]', '[[TAKE gone.png | | rejected]]', '[[TAKE a.png]]', 'Rain.', '',
  '[[SHOT b 2s]]', '[[TAKE b.png]]', 'Fog.', '',
  '[[SHOT c 3s]]', '[[TAKE c.mp4 | | approved]]', 'Door.', '',
  '[[SHOT d 1.5s]]', '[[TAKE d.png | | rejected]]', 'Lamp.', '',
  '[[SHOT e 1s]]', 'Quiet.',
].join('\n');

it('counts shots by status, sums runtime and names the first non-rejected still as poster', () => {
  expect(filmDraftSummary(script)).toEqual({
    shots: 5, runtimeSec: 11.5, poster: 'a.png', clip: 'c',
    byStatus: { none: 2, still: 2, 'still-approved': 0, clip: 0, 'clip-approved': 1 },
  });
});

it('skips a rejected first still and a clip when choosing the poster, and is null with none', () => {
  expect(filmDraftSummary('[[SHOT a 1s]]\n[[TAKE a.mp4]]\nX.\n[[SHOT b 1s]]\n[[TAKE b.png | | rejected]]\nY.\n[[SHOT c 1s]]\n[[TAKE c.png]]\nZ.').poster).toBe('c.png');
  expect(filmDraftSummary('[[SHOT a 1s]]\nX.').poster).toBeNull();
});

it('is null for a body with no shots', () => {
  expect(filmDraftSummary('')).toBeNull();
  expect(filmDraftSummary(undefined)).toBeNull();
});

it('names the first clip that is not rejected as the cover when a film has no still', () => {
  expect(filmDraftSummary('[[SHOT a 1s]]\n[[TAKE a.mp4 | | rejected]]\nX.\n[[SHOT b 1s]]\n[[TAKE b.mp4]]\nY.')).toMatchObject({ poster: null, clip: 'b' });
  expect(filmDraftSummary('[[SHOT a 1s]]\n[[TAKE a.png]]\nX.\n[[SHOT b 1s]]\n[[TAKE b.mp4]]\nY.')).toMatchObject({ poster: 'a.png', clip: 'b' });
  expect(filmDraftSummary('[[SHOT a 1s]]\nX.')).toMatchObject({ clip: null });
});
