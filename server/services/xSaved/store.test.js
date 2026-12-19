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

  it('leaves counts unfiltered without content filters', async () => {
    await countSavedPostTabs(ACCOUNT);
    expect(queryMock.mock.calls[0][1]).toEqual([ACCOUNT]);
  });
});
