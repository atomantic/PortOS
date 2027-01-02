import { expect, it, vi } from 'vitest';
import { filmDefaultTake, filmScript, insertFilmTake } from '../../lib/filmScript.js';
import { rebaseFilmTakeAdditions } from './rebaseFilmTakeAdditions.js';

it('keeps a 3D rehearsal filed beside unsaved text out of the cut (#28668)', () => {
  const saved = '[[SHOT door 4s]]\nA door opens.';
  const typed = `${saved}\nIt closes.`;
  const editor = { savedBodyRef: { current: saved }, bodyRef: { current: typed }, rebase: vi.fn() };
  const fresh = { activeDraftVersionId: 'v1', activeDraftBody: insertFilmTake(saved, 'door', 'walk.mp4', '3D rehearsal 1', { rehearsal: true }) };

  expect(rebaseFilmTakeAdditions(editor, fresh, { activeDraftVersionId: 'v1' })).toBe(true);
  const merged = editor.rebase.mock.calls[0][1];
  const [shot] = filmScript(merged).scenes;
  expect(merged).toContain('It closes.');
  expect(shot.takes).toEqual([expect.objectContaining({ filename: 'walk.mp4', name: '3D rehearsal 1', rehearsal: true, review: 'rejected' })]);
  expect(filmDefaultTake(shot)).toBeNull();
});
