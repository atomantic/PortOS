/**
 * Postgres-backed test for migration 483: the SQL is the whole migration, so it runs against `portos_test`.
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db`, never against the real `portos` database (the db.js runner guard and the suite skip below enforce this).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireDbOrSkip } from '../../server/lib/dbTestGate.js';
import { checkHealth, close, ensureSchema, query } from '../../server/lib/db.js';
import migration from './483-merge-decision-classifier-usage.js';

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((error) => ({ connected: false, error: error?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    dbReady = true;
  }
}
const runDb = requireDbOrSkip('migrations/483-merge-decision-classifier-usage.db.test', dbReady, skipReason);

const AREAS = ['jev', 'laya-mlx', 'decision-classifiers', 'db-test-untouched-area'];
const clear = () => query('DELETE FROM feature_usage_days WHERE area_id = ANY($1::text[])', [AREAS]);
const seed = (areaId, day, visits) => query('INSERT INTO feature_usage_days (area_id, day, visits) VALUES ($1, $2::date, $3)', [areaId, day, visits]);
const rows = async () => (await query(
  `SELECT area_id, to_char(day, 'YYYY-MM-DD') AS day, visits FROM feature_usage_days WHERE area_id = ANY($1::text[]) ORDER BY area_id, day`,
  [AREAS],
)).rows.map((row) => [row.area_id, row.day, row.visits]);

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  if (dbReady) await clear();
});

afterAll(async () => {
  if (dbReady) {
    await clear().catch(() => {});
    await close();
  }
});

describe.skipIf(!runDb)('migration 483: merge decision-classifier feature usage', () => {
  it('sums both old areas per day into the merged area and leaves other areas alone', async () => {
    await seed('jev', '2001-01-01', 2);
    await seed('laya-mlx', '2001-01-01', 3);
    await seed('jev', '2001-01-02', 1);
    await seed('decision-classifiers', '2001-01-02', 4);
    await seed('db-test-untouched-area', '2001-01-01', 7);

    await expect(migration.up()).resolves.toEqual({ days: 2 });
    expect(await rows()).toEqual([
      ['db-test-untouched-area', '2001-01-01', 7],
      ['decision-classifiers', '2001-01-01', 5],
      ['decision-classifiers', '2001-01-02', 5],
    ]);
  });

  it('is idempotent', async () => {
    await seed('laya-mlx', '2001-01-03', 2);
    await migration.up();
    await expect(migration.up()).resolves.toEqual({ days: 0 });
    expect(await rows()).toEqual([['decision-classifiers', '2001-01-03', 2]]);
  });
});
