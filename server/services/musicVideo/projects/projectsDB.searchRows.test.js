/** The ⌘K read selects JSONB paths only; the SQL text is checked without a database. */
import { describe, it, expect, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/db.js', () => ({ query, withTransaction: vi.fn() }));

const { listProjectSearchRows } = await import('./projectsDB.js');

describe('projectsDB.listProjectSearchRows', () => {
  it('selects no bare data column and maps rows to the search shape', async () => {
    query.mockResolvedValue({ rows: [{ id: 'mv-1', name: 'Rink', conceptPrompt: 'Roller rink', conceptStyle: null, legacyConcept: null, description: null, lyricsText: 'Line one\nLine two', updatedAt: '2026-01-01T00:00:00.000Z' }] });
    const rows = await listProjectSearchRows();
    const sql = query.mock.calls[0][0];
    expect(sql).not.toMatch(/SELECT\s+id,\s*data\b/i);
    expect(sql).not.toMatch(/,\s*data\s*(,|FROM)/i);
    expect(sql).toContain("data#>>'{concept,prompt}'");
    expect(sql).toContain("data->'lyricCues'");
    expect(query.mock.calls[0][1]).toEqual([20000]);
    expect(sql).toContain('deleted = FALSE');
    expect(rows).toEqual([{ id: 'mv-1', name: 'Rink', conceptPrompt: 'Roller rink', conceptStyle: '', description: '', lyricsText: 'Line one\nLine two', updatedAt: '2026-01-01T00:00:00.000Z' }]);
  });
});
