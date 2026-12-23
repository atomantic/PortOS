/**
 * Postgres-backed test for DB migration 050, run against `portos_test` in a rolled-back transaction.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { up } from './050-archive-brain-digest-memories.js';

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('db-migrations/050-archive-brain-digest-memories.db.test', health.connected, 'disposable PostgreSQL unavailable');

const ROLLBACK = new Error('rollback');

describe.skipIf(!runDb)('db-migration 050: archive Brain digest and review memories', () => {
  afterAll(async () => { await close(); });

  it('archives only the Brain copies and changes nothing on a second run', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await ensureSchema();
    let statuses;
    let secondRun;
    await withTransaction(async (client) => {
      const add = (content, category, app) => client.query(
        "INSERT INTO memories (type, content, category, status, source_app_id) VALUES ('context', $1, $2, 'active', $3)",
        [content, category, app],
      );
      await add('m050 digest', 'digest', 'brain');
      await add('m050 review', 'review', 'brain');
      await add('m050 idea', 'ideas', 'brain');
      await add('m050 code review', 'review', 'example-app');
      const read = async () => (await client.query(
        "SELECT content, status, updated_at FROM memories WHERE content LIKE 'm050 %' ORDER BY content",
      )).rows;
      await up(client);
      statuses = await read();
      await up(client);
      secondRun = await read();
      throw ROLLBACK;
    }).catch((error) => { if (error !== ROLLBACK) throw error; });

    expect(statuses.map(({ content, status }) => [content, status])).toEqual([
      ['m050 code review', 'active'],
      ['m050 digest', 'archived'],
      ['m050 idea', 'active'],
      ['m050 review', 'archived'],
    ]);
    expect(secondRun).toEqual(statuses);
  });
});
