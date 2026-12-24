import { expect, it } from 'vitest';
import { enabledRules, liveRules, mergeProductionRules, withoutAddedHouseRules } from './houseRules.js';

const at = (n) => `2026-01-0${n}T00:00:00.000Z`;
const rule = (id, over) => ({ id, text: `Rule ${id}`, appliesTo: 'both', tags: [], enabled: true, source: { by: 'owner', reason: null }, createdAt: at(1), updatedAt: at(1), ...over });
const data = (over) => ({ rules: [], dismissed: {}, projects: {}, ...over });

// Uniquely catches two machines that never agree, or a deleted rule that comes back.
it('merges to the same rules on both machines, keeping deletes, switches and dismissals', () => {
  const here = data({
    rules: [rule('a', { text: 'Newer here', updatedAt: at(4) }), rule('b', { deletedAt: at(3), updatedAt: at(3), enabled: false }), rule('c')],
    dismissed: { 'extra-people': at(2), 'broken-motion': at(4) }, projects: { 'film:one': { off: true, updatedAt: at(2) } },
  });
  const there = data({
    rules: [rule('a', { text: 'Older there', updatedAt: at(2) }), rule('b', { updatedAt: at(2) }), rule('c', { text: 'Same stamp' }), rule('d', { createdAt: at(2) })],
    dismissed: { 'talking-mouth': at(2), 'broken-motion': at(3) }, projects: { 'film:one': { off: false, updatedAt: at(3) } },
  });
  const { merged, changed } = mergeProductionRules(here, there);
  expect(changed).toBe(true);
  expect(mergeProductionRules(there, here).merged).toEqual(merged);
  expect(mergeProductionRules(merged, there).changed).toBe(false);
  expect(liveRules(merged).map(({ id, text }) => [id, text])).toEqual([['a', 'Newer here'], ['c', 'Same stamp'], ['d', 'Rule d']]);
  expect(merged.dismissed).toEqual({ 'extra-people': at(2), 'talking-mouth': at(2), 'broken-motion': at(3) });
  expect(merged.projects['film:one'].off).toBe(false);
  expect(mergeProductionRules(here, undefined)).toMatchObject({ changed: false });
});

it('gives a render only the enabled rules for its kind', () => {
  const store = data({ rules: [rule('still', { appliesTo: 'still' }), rule('clip', { appliesTo: 'clip' }), rule('both'), rule('off', { enabled: false }), rule('gone', { deletedAt: at(2) })] });
  expect(enabledRules(store, 'clip').map(({ id }) => id)).toEqual(['clip', 'both']);
});

// Uniquely catches a Remix that keeps last month's wording of a rule beside today's.
it('takes the added rules, and nothing else, out of a sent prompt', () => {
  const added = { id: 'house-rules', label: 'House rules', text: 'Costs $& more.\nNobody speaks.' };
  expect(withoutAddedHouseRules(`A pier.\n\n${added.text}\n\nContinues the last shot.`, [added])).toBe('A pier.\n\nContinues the last shot.');
  expect(withoutAddedHouseRules('A pier. Nobody speaks.', [added])).toBe('A pier. Nobody speaks.');
  expect(withoutAddedHouseRules('A pier.', undefined)).toBe('A pier.');
});
