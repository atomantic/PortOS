import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { create, get, list, remove, update } from './db.js';

const health = await checkHealth();
const run = requireDbOrSkip('dawSessions/db.db.test', health.connected, health.error);
let id;

describe.skipIf(!run)('PostgreSQL DAW sessions', () => {
  beforeAll(async () => {
    expect((await query('SELECT current_database() AS name')).rows[0].name).toBe('portos_test');
    await ensureSchema();
  });

  afterAll(async () => {
    try {
      if (id) {
        await query('DELETE FROM daw_sessions WHERE id = $1', [id]);
        await query("DELETE FROM record_audit WHERE table_name = 'daw_sessions' AND record_id = $1", [id]);
      }
    } finally {
      await close();
    }
  });

  it('preserves concurrent changes and hides its durable tombstone', async () => {
    const created = await create({ title: 'Example session' });
    id = created.id;
    await Promise.all([update(id, { title: 'Example edit' }), update(id, { bpm: 143 })]);
    expect(await get(id)).toMatchObject({ id, title: 'Example edit', bpm: 143, createdAt: created.createdAt, deleted: false });
    expect((await list()).some((session) => session.id === id)).toBe(true);
    await expect(update(id, { bpm: 999 })).rejects.toMatchObject({ status: 400 });
    await remove(id);
    expect(await get(id)).toBeNull();
    expect(await get(id, { includeDeleted: true })).toMatchObject({ deleted: true, deletedAt: expect.any(String) });
    const { rows } = await query("SELECT action FROM record_audit WHERE table_name = 'daw_sessions' AND record_id = $1", [id]);
    expect(rows).toEqual([{ action: 'tombstone' }]);
  });
});
