import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, withTransaction } from '../../lib/db.js';
import { universesDdl } from '../../lib/db/schema/universes.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { REALITY_STARTER_V1 } from '../../lib/realityStarterV1.js';
import { REALITY_STARTER_V2 } from '../../lib/realityStarterV2.js';
import { toPgJson } from '../../lib/pgJson.js';
import { REALITY_UNIVERSE_ID, up as seedReality } from './040-reality-universe-seed.js';
import { up as fillStarterV1 } from './041-reality-text-starter.js';
import { up as upgradeStarterV2 } from './042-reality-analog-starter.js';

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('db-migrations/040-reality-universe-seed.db.test', health.connected, 'disposable PostgreSQL unavailable');

const DROP_TEMP_TABLES = 'DROP TABLE IF EXISTS pg_temp.universes, pg_temp.voice_profiles, pg_temp.voice_profile_renders, pg_temp.universe_runs';

async function withTempUniverses(fn) {
  return withTransaction(async (client) => {
    await client.query('SET LOCAL search_path TO pg_temp');
    await client.query(DROP_TEMP_TABLES);
    for (const ddl of universesDdl) await client.query(ddl);
    try {
      return await fn(client);
    } finally {
      await client.query(DROP_TEMP_TABLES);
    }
  });
}

describe.skipIf(!runDb)('db-migrations 040–042 — Reality universe seed and starter upgrades', () => {
  afterAll(async () => {
    if (health.connected) await close();
  });

  it('seeds Reality, populates V1 text, upgrades to V2 analog profile, and stays idempotent', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await withTempUniverses(async (client) => {

        expect(await seedReality(client)).toEqual({ updated: 1 });
        expect(await seedReality(client)).toEqual({ updated: 0, reason: 'already-seeded' });

        await fillStarterV1(client);
        const afterV1 = (await client.query('SELECT data FROM universes WHERE id = $1', [REALITY_UNIVERSE_ID])).rows[0].data;
        expect(afterV1).toMatchObject({ id: REALITY_UNIVERSE_ID, name: 'Reality', factual: true, ...REALITY_STARTER_V1 });
        expect(afterV1.visualProfile).toBeUndefined();

        await upgradeStarterV2(client);
        const afterV2 = (await client.query('SELECT data, updated_at FROM universes WHERE id = $1', [REALITY_UNIVERSE_ID])).rows[0];
        expect(afterV2.data).toMatchObject({ id: REALITY_UNIVERSE_ID, name: 'Reality', factual: true, ...REALITY_STARTER_V2 });

        // Re-running all three is a no-op and preserves the stored row clock.
        expect(await seedReality(client)).toEqual({ updated: 0, reason: 'already-seeded' });
        await fillStarterV1(client);
        await upgradeStarterV2(client);
        const reread = (await client.query('SELECT data, updated_at FROM universes WHERE id = $1', [REALITY_UNIVERSE_ID])).rows[0];
        expect(reread).toEqual(afterV2);
      });
    } finally {
      log.mockRestore();
    }
  });

  it('never resurrects a tombstoned Reality universe and repairs lone UTF-16 surrogates in 041', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await withTempUniverses(async (client) => {
        // Tombstone case
        await client.query(
          `INSERT INTO universes (id, name, data, deleted, deleted_at) VALUES ($1, 'Reality', $2::jsonb, true, NOW())`,
          [REALITY_UNIVERSE_ID, toPgJson({ id: REALITY_UNIVERSE_ID, name: 'Reality', factual: true, deleted: true })],
        );
        expect(await seedReality(client)).toEqual({ updated: 0, reason: 'tombstoned' });
        await fillStarterV1(client);
        await upgradeStarterV2(client);
        const tomb = (await client.query('SELECT deleted, data FROM universes WHERE id = $1', [REALITY_UNIVERSE_ID])).rows[0];
        expect(tomb.deleted).toBe(true);
        expect(tomb.data.starterPrompt).toBeUndefined();

        // Lone UTF-16 surrogate case (using raw SQL escape so Postgres stores literal JSONB if repaired by toPgJson)
        await client.query('DELETE FROM universes WHERE id = $1', [REALITY_UNIVERSE_ID]);
        await seedReality(client);
        await client.query(
          `UPDATE universes SET data = jsonb_set(data, '{characters}', $2::jsonb) WHERE id = $1`,
          [REALITY_UNIVERSE_ID, toPgJson([{ id: 'chr-1', name: 'Surrogate \ud83d' }])],
        );
        await fillStarterV1(client);
        const updated = (await client.query('SELECT data FROM universes WHERE id = $1', [REALITY_UNIVERSE_ID])).rows[0].data;
        expect(updated.characters[0].name).toBe('Surrogate \uFFFD');
        expect(updated.starterPrompt).toBe(REALITY_STARTER_V1.starterPrompt);
      });
    } finally {
      log.mockRestore();
    }
  });
});
