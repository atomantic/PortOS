import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REALITY_UNIVERSE_ID, up } from './040-reality-universe-seed.js';

describe('db-migration 040 — Reality universe seed', () => {
  const query = vi.fn();
  const client = { query };

  beforeEach(() => {
    query.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('seeds one live factual Reality with the deterministic id and no invented copy', async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rowCount: 1 });

    await expect(up(client)).resolves.toEqual({ updated: 1 });

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toContain('FOR UPDATE');
    expect(query.mock.calls[0][1]).toEqual([REALITY_UNIVERSE_ID]);

    const [insertSql, insertParams] = query.mock.calls[1];
    expect(insertSql).toContain('INSERT INTO universes');
    expect(insertSql).toContain('$3::jsonb');
    expect(insertParams[0]).toBe(REALITY_UNIVERSE_ID);
    expect(insertParams[1]).toBe('Reality');
    const seeded = JSON.parse(insertParams[2]);
    expect(seeded).toMatchObject({
      id: REALITY_UNIVERSE_ID,
      name: 'Reality',
      factual: true,
      starterPrompt: '',
      logline: '',
      premise: '',
      styleNotes: '',
      deleted: false,
      deletedAt: null,
    });
    expect(seeded.ephemeral).toBeUndefined();
  });

  it('does NOT resurrect a Reality the user deleted', async () => {
    query.mockResolvedValueOnce({ rows: [{ deleted: true, data: { id: REALITY_UNIVERSE_ID, name: 'Reality', deleted: true } }] });

    await expect(up(client)).resolves.toEqual({ updated: 0, reason: 'tombstoned' });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('no-ops when the row is already present (re-run, or synced in from a peer)', async () => {
    query.mockResolvedValueOnce({ rows: [{ deleted: false, data: { id: REALITY_UNIVERSE_ID, name: 'Reality', deleted: false } }] });

    await expect(up(client)).resolves.toEqual({ updated: 0, reason: 'already-seeded' });
    expect(query).toHaveBeenCalledTimes(1);
  });
});
