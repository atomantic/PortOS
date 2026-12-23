/**
 * Postgres-backed test for DB migration 049, run against `portos_test` in the
 * connection's temporary schema so shared test rows are untouched.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { up } from './049-release-goal-fidelity-held-tasks.js';

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('db-migrations/049-release-goal-fidelity-held-tasks.db.test', health.connected, 'disposable PostgreSQL unavailable');

const HOLD = 'goal-fidelity-rethink';
const held = { blockedCategory: HOLD, blockedReason: `Max retries exceeded (3/3): ${HOLD}`, lastErrorCategory: HOLD, failureCount: 3 };
const task = (id, metadata, status = 'blocked') => ({ id, status, priority: 'MEDIUM', priorityValue: 2, description: id, metadata });

describe.skipIf(!runDb)('db-migration 049: release tasks held by the removed goal-fidelity review', () => {
  afterAll(async () => { await close(); });

  it('completes dated and undated holds, leaves every other block, and writes nothing on a second run', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await withTransaction(async (client) => {
      await client.query('SET LOCAL search_path TO pg_temp');
      await client.query(`CREATE TEMP TABLE cos_tasks (source TEXT, task_id TEXT, status TEXT, completed_at TIMESTAMPTZ, task JSONB) ON COMMIT DROP`);
      await client.query('CREATE TEMP TABLE cos_task_lists (source TEXT PRIMARY KEY, version BIGINT) ON COMMIT DROP');
      const untouched = [
        task('other-reason', { blockedCategory: 'auth-error', blockedReason: 'Max retries exceeded (3/3): auth-error' }),
        // Held once, blocked again since for a real reason: by category, and by reason alone.
        task('later-category', { blockedCategory: 'timeout', blockedReason: 'Max retries exceeded (3/3): timeout', lastErrorCategory: HOLD }),
        task('later-reason', { blockedCategory: HOLD, blockedReason: 'Waiting on a credential', lastErrorCategory: HOLD }),
        task('retrying', { lastErrorCategory: HOLD, failureCount: 1 }, 'pending'),
      ];
      const holds = [
        task('dated', { ...held, blockedAt: '2026-01-01T00:00:00.000Z', resumedFromAgentId: 'agent-example', existingBranch: 'cos/dated/agent-example', resumeWorktreePath: '/example/worktrees/agent-example', app: 'example-app' }),
        task('undated', { ...held, blockedReason: `Max retries exceeded (1/3): ${HOLD}` }),
      ];
      for (const [index, entry] of [...holds, ...untouched].entries()) {
        await client.query('INSERT INTO cos_tasks (source, task_id, status, task) VALUES ($1, $2, $3, $4::jsonb)',
          [index === 1 ? 'user' : 'internal', entry.id, entry.status, JSON.stringify(entry)]);
      }
      const stored = async () => Object.fromEntries((await client.query('SELECT task_id, status, completed_at, task FROM cos_tasks')).rows
        .map((row) => [row.task_id, row]));
      const versions = async () => (await client.query('SELECT source, version::int AS version FROM cos_task_lists ORDER BY source')).rows;

      await up(client);
      const after = await stored();
      expect(after.dated).toMatchObject({ status: 'completed', completed_at: expect.any(Date) });
      expect(after.dated.task).toMatchObject({ status: 'completed', section: 'completed', description: 'dated' });
      expect(after.dated.task.metadata).toEqual({
        app: 'example-app', resolution: 'auto-expired', autoExpiredReason: 'goal-fidelity-review-removed',
        autoExpiredAt: expect.any(String), updatedAt: expect.any(String),
      });
      expect(after.undated.task).toMatchObject({ status: 'completed', section: 'completed' });
      // One line per completed task, naming the branch and worktree where the record still had them.
      const lines = log.mock.calls.map(([line]) => line).sort();
      expect(lines).toEqual([
        expect.stringMatching(/CoS task dated completed.*\(branch cos\/dated\/agent-example\) \(worktree agent-example\)$/),
        expect.stringMatching(/CoS task undated completed.*review$/),
      ]);
      for (const entry of untouched) expect(after[entry.id].task).toEqual(entry);
      expect(await versions()).toEqual([{ source: 'internal', version: 1 }, { source: 'user', version: 1 }]);

      await up(client);
      expect(await stored()).toEqual(after);
      expect(log).toHaveBeenCalledTimes(2);
      expect(await versions()).toEqual([{ source: 'internal', version: 1 }, { source: 'user', version: 1 }]);
    });
  });
});
