import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = vi.hoisted(() => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  ensureSchema: vi.fn(async () => {}),
}));

vi.mock('../lib/db.js', () => dbMock);

import { listDeckNames, listDeckSummaries, listDeckSummaryPage } from './decks.js';

const STYLE_FIELDS = ['description', 'styleNotes', 'influences', 'layoutPrompt', 'samples', 'cardSize', 'promptLlm'];

describe('deck names and SQL summary projections', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('listDeckNames reads only decks and never queries deck_cards', async () => {
    dbMock.query.mockResolvedValueOnce({
      rows: [
        { id: 'd1', name: 'Night Tarot', description: '  Ink and gold  ' },
        { id: 'd2', name: '', description: null },
      ],
    });

    const names = await listDeckNames();

    expect(names).toEqual([
      { id: 'd1', name: 'Night Tarot', description: 'Ink and gold' },
      { id: 'd2', name: '', description: '' },
    ]);
    expect(dbMock.query).toHaveBeenCalledTimes(1);
    expect(dbMock.query.mock.calls[0][0]).not.toMatch(/\bdeck_cards\b/i);
  });

  it('listDeckSummaries selects compact columns, aggregates completion via GROUP BY deck_id, and omits style-guide fields', async () => {
    const updatedAt = new Date('2026-12-01T12:00:00.000Z');
    dbMock.query
      .mockResolvedValueOnce({
        rows: [
          { id: 'd1', name: 'Tarot Alpha', kind: 'tarot', universe_id: 'u1', updated_at: updatedAt },
          { id: 'd2', name: 'Empty Deck', kind: 'playing', universe_id: null, updated_at: updatedAt },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { deck_id: 'd1', total: 78, prompted: 50, rendered: 39, in_flight: 2, failed: 1, approved: 10 },
        ],
      });

    const summaries = await listDeckSummaries();

    expect(dbMock.query).toHaveBeenCalledTimes(2);
    const [deckSql] = dbMock.query.mock.calls[0];
    expect(deckSql).toMatch(/SELECT id, name, kind, universe_id, updated_at FROM decks/i);
    expect(deckSql).not.toMatch(/SELECT \*|\bdefinition\b/i);

    const [statsSql, statsParams] = dbMock.query.mock.calls[1];
    expect(statsSql).toMatch(/FROM deck_cards/i);
    expect(statsSql).toMatch(/WHERE c\.deck_id = ANY\(\$1::uuid\[\]\)/i);
    expect(statsSql).toMatch(/GROUP BY c\.deck_id/i);
    expect(statsSql).toMatch(/CASE\s+WHEN jsonb_typeof\(c\.definition->'imageRefs'\) = 'array'/i);
    expect(statsSql).toMatch(/CASE\s+WHEN jsonb_typeof\(c\.definition->'prompt'\) = 'string'/i);
    expect(statsSql).not.toMatch(/\bjsonb_array_length\b/i);
    for (const wsEscape of [
      '\\u000B', '\\u00A0', '\\u1680',
      '\\u2000', '\\u2001', '\\u2002', '\\u2003', '\\u2004', '\\u2005', '\\u2006', '\\u2007', '\\u2008', '\\u2009', '\\u200A',
      '\\u2028', '\\u2029', '\\u202F', '\\u205F', '\\u3000', '\\uFEFF',
    ]) {
      expect(statsSql).toContain(wsEscape);
    }
    expect(statsParams).toEqual([['d1', 'd2']]);

    expect(summaries).toEqual([
      {
        id: 'd1',
        name: 'Tarot Alpha',
        kind: 'tarot',
        universeId: 'u1',
        updatedAt: '2026-12-01T12:00:00.000Z',
        completion: { total: 78, prompted: 50, rendered: 39, inFlight: 2, failed: 1, approved: 10, percent: 50 },
      },
      {
        id: 'd2',
        name: 'Empty Deck',
        kind: 'playing',
        universeId: null,
        updatedAt: '2026-12-01T12:00:00.000Z',
        completion: { total: 0, prompted: 0, rendered: 0, inFlight: 0, failed: 0, approved: 0, percent: 0 },
      },
    ]);

    for (const summary of summaries) {
      for (const field of STYLE_FIELDS) {
        expect(summary).not.toHaveProperty(field);
      }
    }
  });

  it('listDeckSummaryPage returns the standard page envelope and skips deck_cards when a page is empty', async () => {
    dbMock.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ total: 3 }] });

    const past = await listDeckSummaryPage({ limit: 10, offset: 50 });

    expect(past).toEqual({ items: [], total: 3, limit: 10, offset: 50 });
    expect(dbMock.query).toHaveBeenCalledTimes(2);
    expect(dbMock.query.mock.calls.every(([sql]) => !/\bdeck_cards\b/i.test(sql))).toBe(true);
  });
});
