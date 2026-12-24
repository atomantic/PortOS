import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbQuery = vi.hoisted(() => vi.fn());
vi.mock('../../lib/db.js', () => ({
  query: dbQuery,
  withTransaction: vi.fn(),
}));

import { searchFilmProjectRecords } from './projectStore.js';

describe('codeAnimation projectStore searchFilmProjectRecords', () => {
  beforeEach(() => {
    dbQuery.mockReset().mockResolvedValue({ rows: [] });
  });

  it('runs a single SQL query with no COUNT(*), filters to film kind, and orders newest first with LIMIT', async () => {
    const expected = [
      { id: 'film-2', title: 'Lantern Cut 2' },
      { id: 'film-1', title: 'Lantern Cut 1' },
    ];
    dbQuery.mockResolvedValue({ rows: expected });

    const rows = await searchFilmProjectRecords('lantern', 5);

    expect(rows).toEqual(expected);
    expect(dbQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = dbQuery.mock.calls[0];
    expect(sql).not.toMatch(/COUNT\s*\(/i);
    expect(sql).toContain("COALESCE(data->>'kind', 'package') = 'film'");
    expect(sql).toContain("title ILIKE $1 ESCAPE '\\'");
    expect(sql).toContain('ORDER BY created_at DESC, id DESC LIMIT $2');
    expect(params).toEqual(['%lantern%', 5]);
  });

  it('escapes SQL ILIKE wildcards %, _, and \\ so literal characters match like JS .includes()', async () => {
    await searchFilmProjectRecords('100%_a\\b', 5);

    expect(dbQuery).toHaveBeenCalledTimes(1);
    const [, params] = dbQuery.mock.calls[0];
    expect(params).toEqual(['%100\\%\\_a\\\\b%', 5]);
  });

  it('defaults limit to 5', async () => {
    await searchFilmProjectRecords('cut');

    expect(dbQuery).toHaveBeenCalledTimes(1);
    expect(dbQuery.mock.calls[0][1]).toEqual(['%cut%', 5]);
  });
});
