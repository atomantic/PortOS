/**
 * Postgres-backed test for DB migration 044: exercises the SQL against `portos_test`
 * in an isolated temporary schema (`pg_temp`) so live test rows are untouched.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, withTransaction } from '../../lib/db.js';
import { featureUsageDdl } from '../../lib/db/schema/featureUsage.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { up } from './044-merge-decision-classifier-usage.js';

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('db-migrations/044-merge-decision-classifier-usage.db.test', health.connected, 'disposable PostgreSQL unavailable');

const AREAS = ['jev', 'laya-mlx', 'decision-classifiers', 'db-test-untouched-area'];

describe.skipIf(!runDb)('db-migration 044: merge decision-classifier feature usage', () => {
  afterAll(async () => {
    if (health.connected) await close();
  });

  it('no-ops safely when feature_usage_days is absent without aborting the transaction', async () => {
    await withTransaction(async (client) => {
      await client.query('SET LOCAL search_path TO pg_temp');
      await client.query('DROP TABLE IF EXISTS pg_temp.feature_usage_days');
      await expect(up(client)).resolves.toEqual({ days: 0 });
      // Transaction remains healthy and queryable.
      await expect(client.query('SELECT 1 AS ok')).resolves.toMatchObject({ rows: [{ ok: 1 }] });
    });
  });

  it('sums both old areas per day into the merged area, leaves other areas alone, and is idempotent', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await withTransaction(async (client) => {
        await client.query('SET LOCAL search_path TO pg_temp');
        await client.query('DROP TABLE IF EXISTS pg_temp.feature_usage_days');
        for (const ddl of featureUsageDdl) await client.query(ddl);
        try {
          const seed = (areaId, day, visits) => client.query(
            'INSERT INTO feature_usage_days (area_id, day, visits) VALUES ($1, $2::date, $3)',
            [areaId, day, visits],
          );
          const rows = async () => (await client.query(
            `SELECT area_id, to_char(day, 'YYYY-MM-DD') AS day, visits FROM feature_usage_days WHERE area_id = ANY($1::text[]) ORDER BY area_id, day`,
            [AREAS],
          )).rows.map((row) => [row.area_id, row.day, row.visits]);

          await seed('jev', '2001-01-01', 2);
          await seed('laya-mlx', '2001-01-01', 3);
          await seed('jev', '2001-01-02', 1);
          await seed('decision-classifiers', '2001-01-02', 4);
          await seed('db-test-untouched-area', '2001-01-01', 7);

          await expect(up(client)).resolves.toEqual({ days: 2 });
          expect(await rows()).toEqual([
            ['db-test-untouched-area', '2001-01-01', 7],
            ['decision-classifiers', '2001-01-01', 5],
            ['decision-classifiers', '2001-01-02', 5],
          ]);

          await expect(up(client)).resolves.toEqual({ days: 0 });
          expect(await rows()).toEqual([
            ['db-test-untouched-area', '2001-01-01', 7],
            ['decision-classifiers', '2001-01-01', 5],
            ['decision-classifiers', '2001-01-02', 5],
          ]);
        } finally {
          await client.query('DROP TABLE IF EXISTS pg_temp.feature_usage_days');
        }
      });
    } finally {
      log.mockRestore();
    }
  });
});
