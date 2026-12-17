import { describe, expect, it } from 'vitest';
import { applySessionPatch, buildSession } from './logic.js';

const SUBMISSION = {
  style: 'warm analog drums',
  submissionId: '6f1c2a3e-4b5d-4e6f-8a9b-0c1d2e3f4a5b',
  songIds: ['11111111-2222-4333-8444-555555555555'],
  externalSongId: '11111111-2222-4333-8444-555555555555',
};

const ingredient = (id, extra = {}) => ({
  id, audioFilename: 'loop.wav', range: { startSec: 0, endSec: 4 }, laneIds: [], target: 'suno',
  createdAt: '2026-12-01T00:00:00.000Z', ...extra,
});

const makeSession = () => buildSession({
  title: 'Fixture mix',
  ingredients: [ingredient('ingredient-a'), ingredient('ingredient-b')],
}, { id: 'daw-test', now: '2026-12-01T00:00:00.000Z' });

// recordSubmission's shape: a function change that writes the Suno record onto one ingredient.
const recordOn = (ingredientId) => (current) => ({
  ingredients: current.ingredients.map((item) => (item.id === ingredientId
    ? { ...item, target: 'suno', ...SUBMISSION }
    : item)),
});

// What a client autosave sends: its own ingredient list, without the server's Suno fields.
const clientList = (ingredients) => ({
  ingredients: ingredients.map(({ id, audioFilename, range, laneIds, target, createdAt }) => (
    { id, audioFilename, range, laneIds, target, createdAt }
  )),
});

describe('applySessionPatch keeps the server-owned Suno submission record', () => {
  it('keeps the submission fields when an autosave patch lacks them', () => {
    const recorded = applySessionPatch(makeSession(), recordOn('ingredient-a'));
    const autosaved = applySessionPatch(recorded, clientList([
      { ...ingredient('ingredient-a'), range: { startSec: 0, endSec: 2 } },
      ingredient('ingredient-b'),
    ]));
    const kept = autosaved.ingredients.find((item) => item.id === 'ingredient-a');
    expect(kept).toMatchObject({ ...SUBMISSION, target: 'suno', range: { startSec: 0, endSec: 2 } });
  });

  it('ignores submission fields a client sends for an ingredient the server has recorded', () => {
    const recorded = applySessionPatch(makeSession(), recordOn('ingredient-a'));
    const forged = applySessionPatch(recorded, {
      ingredients: [{ ...ingredient('ingredient-a'), submissionId: '99999999-9999-4999-8999-999999999999', songIds: [] }],
    });
    expect(forged.ingredients[0]).toMatchObject(SUBMISSION);
  });

  it('strips submission fields from a client-created ingredient', () => {
    const session = makeSession();
    const created = applySessionPatch(session, {
      ingredients: [...clientList(session.ingredients).ingredients, { ...ingredient('ingredient-new'), ...SUBMISSION }],
    });
    const added = created.ingredients.find((item) => item.id === 'ingredient-new');
    expect(added).toBeDefined();
    expect(added.submissionId).toBeUndefined();
    expect(added.songIds).toBeUndefined();
    expect(added.style).toBeUndefined();
  });

  it('still removes an ingredient the client no longer lists', () => {
    const recorded = applySessionPatch(makeSession(), recordOn('ingredient-a'));
    const removed = applySessionPatch(recorded, clientList([ingredient('ingredient-b')]));
    expect(removed.ingredients.map((item) => item.id)).toEqual(['ingredient-b']);
  });

  it('keeps full control for a server-side function change (recordSubmission)', () => {
    const recorded = applySessionPatch(makeSession(), recordOn('ingredient-a'));
    expect(recorded.ingredients.find((item) => item.id === 'ingredient-a')).toMatchObject(SUBMISSION);
  });
});
