import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryMock = vi.fn();
vi.mock('../../lib/db.js', () => ({ query: (...args) => queryMock(...args) }));

import { countSavedPostTabs, readSavedPostRows } from './store.js';

const ACCOUNT = 'acc-1';

describe('saved post content filters', () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue({ rows: [] });
  });

  it('binds the search as one escaped parameter so % _ and the escape character match literally', async () => {
    await readSavedPostRows(ACCOUNT, { q: '50%_off\\x', limit: 10 });
    const [sql, params] = queryMock.mock.calls[0];
    expect(params).toEqual([ACCOUNT, '%50\\%\\_off\\\\x%', 10]);
    expect(sql).toContain("p.body ILIKE $2 ESCAPE '\\'");
    expect(sql).toContain("p.author_handle ILIKE $2 ESCAPE '\\'");
    expect(sql).not.toContain('50%');
  });

  it('applies media and source filters to the list and to the tab counts alike', async () => {
    const filters = { q: 'cat', media: 'video', source: 'bookmark' };
    await readSavedPostRows(ACCOUNT, { ...filters, state: 'done', limit: 5 });
    await countSavedPostTabs(ACCOUNT, filters);
    const [[listSql, listParams], [countSql, countParams]] = queryMock.mock.calls;
    for (const sql of [listSql, countSql]) {
      expect(sql).toContain("p.signals->>'hasVideo' = 'true'");
      expect(sql).toContain('= ANY(p.sources)');
    }
    expect(countParams).toEqual([ACCOUNT, '%cat%', 'bookmark']);
    expect(listParams.slice(0, 3)).toEqual([ACCOUNT, '%cat%', 'bookmark']);
  });

  it('matches the reference cohort in both lists and counts without a follower cutoff', async () => {
    const filters = { reference: 'adjacent', ageBand: 'under-24h', minRatio: '5' };
    await readSavedPostRows(ACCOUNT, { ...filters, limit: 10 });
    await countSavedPostTabs(ACCOUNT, filters);
    for (const [sql, params] of queryMock.mock.calls) {
      expect(sql).toContain("p.creator_reference->>'relevance' = $2");
      expect(sql).toContain("p.creator_reference->>'ageBand' = $3");
      expect(sql).toContain("jsonb_typeof(p.creator_reference->'ratio') = 'number'");
      expect(params.slice(0, 4)).toEqual([ACCOUNT, 'adjacent', 'under-24h', 5]);
    }
  });

  it('leaves counts unfiltered without content filters', async () => {
    await countSavedPostTabs(ACCOUNT);
    expect(queryMock.mock.calls[0][1]).toEqual([ACCOUNT]);
    expect(queryMock.mock.calls[0][0]).not.toContain('creator_reference');
  });
});
