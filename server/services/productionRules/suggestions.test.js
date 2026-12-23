import { beforeEach, expect, it, vi } from 'vitest';
import { countTakeReasons, ruleSuggestions } from './suggestions.js';

const stores = vi.hoisted(() => ({ refreshProjectFields: vi.fn(), listFilmTakeOutcomes: vi.fn() }));
vi.mock('../musicVideo/projects/projects.js', () => ({ refreshProjectFields: stores.refreshProjectFields }));
vi.mock('../writersRoom/filmTakeUsage.js', () => ({ listFilmTakeOutcomes: stores.listFilmTakeOutcomes }));

const take = (assetId, over) => ({ kind: 'video', assetId, status: 'rejected', reasons: ['talking-mouth'], selected: false, ...over });
const empty = { rules: [], dismissed: {}, projects: {} };
const suggest = async (data = empty) => ruleSuggestions(await countTakeReasons(), data).map(({ reason, takes, projects }) => [reason, takes, projects]);
beforeEach(() => {
  stores.refreshProjectFields.mockResolvedValue([{ id: 'mv-1', assetMarks: null, takes: ['a', 'b', 'c', 'd'].map((id) => take(id)) }]);
  stores.listFilmTakeOutcomes.mockResolvedValue([{ id: 'wr-1', takes: [take('e')] }]);
});

it('suggests one rule once five takes over two projects have the same reason', async () => {
  expect(await suggest()).toEqual([['talking-mouth', 5, 2]]);
  const [suggestion] = ruleSuggestions(await countTakeReasons(), empty);
  expect(suggestion.rule).toEqual({ text: 'Nobody speaks. Mouths stay closed.', appliesTo: 'clip', tags: ['silent'] });

  stores.listFilmTakeOutcomes.mockResolvedValue([]);
  expect(await suggest()).toEqual([]);
});

// Uniquely catches a new version of a video, which copies its takes, counting as a second project.
it('counts one clip once, however many projects hold it', async () => {
  const takes = ['a', 'b', 'c', 'd', 'e'].map((id) => take(id));
  stores.refreshProjectFields.mockResolvedValue([{ id: 'mv-1', takes }, { id: 'mv-2', takes }]);
  stores.listFilmTakeOutcomes.mockResolvedValue([]);
  expect(await countTakeReasons()).toMatchObject({ 'talking-mouth': { takes: 5, projects: 1 } });
});

it('counts a clip marked bad, and not one that was restored', async () => {
  stores.listFilmTakeOutcomes.mockResolvedValue([]);
  stores.refreshProjectFields.mockResolvedValue([{ id: 'mv-1', assetMarks: { 'video:bad': 'bad' }, takes: [take('bad', { status: 'candidate' }), take('back', { status: 'candidate' })] }]);
  expect((await countTakeReasons())['talking-mouth'].takes).toBe(1);
});

it('stops suggesting once the reason was dismissed or answered with a rule, even one deleted since', async () => {
  expect(await suggest({ ...empty, dismissed: { 'talking-mouth': '2026-01-01T00:00:00.000Z' } })).toEqual([]);
  const rule = { id: 'r', deletedAt: '2026-01-02T00:00:00.000Z', source: { by: 'suggestion', reason: 'talking-mouth' } };
  expect(await suggest({ ...empty, rules: [rule] })).toEqual([]);
});
