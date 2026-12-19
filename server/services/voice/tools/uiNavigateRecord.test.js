import { describe, it, expect, vi, beforeEach } from 'vitest';

const fanOutSearch = vi.hoisted(() => vi.fn());
vi.mock('../../search.js', () => ({ fanOutSearch }));

import { dispatchTool } from '../tools.js';

const source = (label, title, url) => ({ id: label, label, results: [{ id: url, title, url }] });

describe('ui_navigate record argument', () => {
  beforeEach(() => fanOutSearch.mockReset());

  it('opens the record when exactly one title matches', async () => {
    fanOutSearch.mockResolvedValue({ sources: [
      source('Mood Boards', 'Quartz Mood', '/mood-boards/b1'),
      source('Decks', 'Quartz Mood Deck', '/decks/d1'),
    ] });
    const ctx = { sideEffects: [] };
    const result = await dispatchTool('ui_navigate', { record: 'quartz mood' }, ctx);
    expect(result).toMatchObject({ ok: true, path: '/mood-boards/b1' });
    expect(ctx.sideEffects).toEqual([{ type: 'navigate', path: '/mood-boards/b1' }]);
  });

  it('lists candidates instead of guessing when several titles match', async () => {
    fanOutSearch.mockResolvedValue({ sources: [
      source('Mood Boards', 'Quartz', '/mood-boards/b1'),
      source('Decks', 'Quartz', '/decks/d1'),
    ] });
    const ctx = { sideEffects: [] };
    const result = await dispatchTool('ui_navigate', { record: 'Quartz' }, ctx);
    expect(result.ok).toBe(false);
    expect(result.candidates).toEqual([{ source: 'Mood Boards', title: 'Quartz' }, { source: 'Decks', title: 'Quartz' }]);
    expect(ctx.sideEffects).toEqual([]);
  });

  it('reports no match without navigating', async () => {
    fanOutSearch.mockResolvedValue({ sources: [source('Decks', 'Quartz Deck', '/decks/d1')] });
    const ctx = { sideEffects: [] };
    expect(await dispatchTool('ui_navigate', { record: 'Quartz' }, ctx)).toMatchObject({ ok: false, summary: 'No record matches that title.' });
    expect(ctx.sideEffects).toEqual([]);
  });
});
