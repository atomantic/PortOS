/** The summary field reads select JSONB paths only; the SQL text is checked without a database. */
import { describe, it, expect, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/db.js', () => ({ query, withTransaction: vi.fn() }));

const { listProjectFields } = await import('./projectsDB.js');
const { PROJECTIONS } = await import('./projectFieldProjections.js');

describe('projectsDB.listProjectFields', () => {
  // PostgreSQL opens the whole compressed record again for each path, so a second field goes through jsonb_to_record.
  it.each(Object.entries(PROJECTIONS))('%s takes at most one path from data', (_name, { sql }) => {
    expect(sql.match(/\bdata\s*(?:#>|->)/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it.each(['publishPosts', 'castCandidates', 'ideaText', 'compositionMode', 'audioLayerNames'])('selects no bare data column for %s', async (name) => {
    query.mockResolvedValue({ rows: [{ row: { id: 'mv-1' } }] });
    expect(await listProjectFields(name)).toEqual([{ id: 'mv-1' }]);
    const sql = query.mock.calls.at(-1)[0];
    expect(sql).not.toMatch(/SELECT\s+id,\s*data\b/i);
    expect(sql).not.toMatch(/SELECT\s+data\b/i);
    expect(sql).toContain('deleted = FALSE');
    expect(sql).toMatch(/data#>'\{|jsonb_to_record\(data\)/);
  });

  it('rejects a projection that is not in the fixed map', async () => {
    await expect(listProjectFields('data')).rejects.toThrow('Unknown Music Video project projection');
  });
});
