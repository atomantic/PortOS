/**
 * Postgres-backed test for DB migration 047, run against `portos_test` in the
 * connection's temporary schema so shared test rows are untouched.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { checkHealth, close, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { up } from './047-erase-deleted-voice-profile-audit.js';

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('db-migrations/047-erase-deleted-voice-profile-audit.db.test', health.connected, 'disposable PostgreSQL unavailable');

describe.skipIf(!runDb)('db-migration 047: erase deleted voice profile audit snapshots', () => {
  afterAll(async () => { await close(); });

  it('removes only the snapshots of profiles that are gone, and nothing on a second run', async () => {
    await withTransaction(async (client) => {
      await client.query('SET LOCAL search_path TO pg_temp');
      await client.query('CREATE TEMP TABLE voice_profiles (id TEXT PRIMARY KEY) ON COMMIT DROP');
      await client.query('CREATE TEMP TABLE record_audit (table_name TEXT, record_id TEXT) ON COMMIT DROP');
      await client.query("INSERT INTO voice_profiles VALUES ('example-live')");
      await client.query(`INSERT INTO record_audit VALUES
        ('voice_profiles', 'example-gone'), ('voice_profiles', 'example-gone'),
        ('voice_profiles', 'example-live'), ('universes', 'example-gone')`);
      const remaining = async () => (await client.query(
        'SELECT table_name, record_id FROM record_audit ORDER BY table_name, record_id',
      )).rows;
      const kept = [
        { table_name: 'universes', record_id: 'example-gone' },
        { table_name: 'voice_profiles', record_id: 'example-live' },
      ];

      await up(client);
      expect(await remaining()).toEqual(kept);
      await up(client);
      expect(await remaining()).toEqual(kept);
    });
  });
});
