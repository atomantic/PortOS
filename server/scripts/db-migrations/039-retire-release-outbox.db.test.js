import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, withTransaction } from '../../lib/db.js';
import { cosTasksDdl } from '../../lib/db/schema/cosTasks.js';
import { toPgJson } from '../../lib/pgJson.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { up } from './039-retire-release-outbox.js';

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('db-migrations/039-retire-release-outbox.db.test', health.connected, 'disposable PostgreSQL unavailable');

describe.skipIf(!runDb)('retire the release outbox', () => {
  afterAll(async () => { await close(); });

  it('counts unsettled entries, drops only the outbox, and can run again with no table or file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'retired-outbox-'));
    const file = join(dir, 'release-synchronization.json');
    const history = join(dir, 'state.json');
    const legacyTask = { metadata: { releasePublication: { status: 'verified' }, releaseCandidateLifecycle: { version: 1 } } };
    const archive = JSON.stringify({ agents: { example: { metadata: { releaseSynchronization: { version: 1 } } } } });
    const log = vi.spyOn(console, 'log');
    try {
      await writeFile(file, '{}');
      await writeFile(history, archive);
      await withTransaction(async client => {
        // The migration sees only disposable tables in this connection's temporary schema.
        await client.query('SET LOCAL search_path TO pg_temp');
        for (const ddl of cosTasksDdl) await client.query(ddl);
        const outbox = () => client.query("SELECT to_regclass('cos_release_synchronizations') AS name");
        expect((await outbox()).rows).toEqual([{ name: null }]);
        await client.query("INSERT INTO cos_tasks (source, task_id, status, position, task) VALUES ('internal', 'example', 'completed', 1, $1::jsonb)", [toPgJson(legacyTask)]);
        const task = () => client.query('SELECT task, ctid::text FROM cos_tasks');
        const historyBefore = (await task()).rows;
        await client.query('CREATE TEMP TABLE cos_release_synchronizations (record JSONB NOT NULL)');
        await client.query(`INSERT INTO cos_release_synchronizations VALUES
          ('{"synchronization":{"status":"verified"}}'), ('{"synchronization":{"status":"blocked"}}'), ('{}')`);
        await up(client, dir);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('2 unverified entries'));
        expect((await outbox()).rows).toEqual([{ name: null }]);
        await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
        await writeFile(file, '{}');
        await up(client, dir);
        await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
        await up(client, dir);
        expect((await task()).rows).toEqual(historyBefore);
        expect(await readFile(history, 'utf8')).toBe(archive);
      });
    } finally {
      log.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
