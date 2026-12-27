/** PostgreSQL atomicity/idempotency coverage for normalized POST runs (#4441). */
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { checkHealth, close, ensureSchema, query, withTransaction } from '../lib/db.js';
import { postDdl } from '../lib/db/schema/post.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import {
  getScoredSession,
  listScoredSessions,
  listTrainingEntries,
  saveNormalizedRun,
  saveNormalizedRunWithClient,
} from './postRunDb.js';

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((error) => ({ connected: false, error: error?.message }));
  if (!health.connected) skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  else {
    await ensureSchema().catch(() => {});
    const probe = await query(`SELECT to_regclass('public.post_runs') IS NOT NULL AS ok`).catch(() => ({ rows: [] }));
    dbReady = probe.rows[0]?.ok === true;
    if (!dbReady) skipReason = 'post_runs schema unavailable';
  }
}
const runDb = requireDbOrSkip('services/postRunDb.db.test', dbReady, skipReason);

const nonce = `post-test-${Date.now()}`;
const runIds = [`${nonce}-one`, `${nonce}-owner`, `${nonce}-rollback`, `${nonce}-concurrent`];
const db = { query, withTransaction };

function makeRun(id, attempts) {
  return {
    id, mode: 'training', localDay: '2026-08-17',
    startedAt: '2026-08-17T10:00:00.000Z', completedAt: '2026-08-17T10:05:00.000Z',
    status: 'completed', planned: {}, data: { id }, attempts,
  };
}

const attempt = (id, score = 80) => ({
  id, module: 'mental-math', drillType: 'multiplication', score,
  latencyMs: 1000, completion: 1, data: { id, score },
});

afterAll(async () => {
  if (dbReady) {
    await query(`DELETE FROM post_runs WHERE id = ANY($1::text[])`, [runIds]).catch(() => {});
    await close();
  }
});

describe.skipIf(!runDb)('postRunDb transaction (#4441)', () => {
  it('upserts one run and its complete attempt set idempotently', async () => {
    await saveNormalizedRun(db, makeRun(runIds[0], [attempt(`${nonce}-a1`), attempt(`${nonce}-a2`)]));
    await saveNormalizedRun(db, makeRun(runIds[0], [attempt(`${nonce}-a2`), attempt(`${nonce}-a1`, 95)]));
    const result = await query(
      `SELECT count(*)::int AS count, max(score) AS max_score FROM post_attempts WHERE run_id = $1`,
      [runIds[0]],
    );
    expect(result.rows[0].count).toBe(2);
    expect(Number(result.rows[0].max_score)).toBe(95);
  });

  it('rolls back the run and earlier attempts when a later id collides', async () => {
    const sharedId = `${nonce}-shared`;
    await saveNormalizedRun(db, makeRun(runIds[1], [attempt(sharedId)]));
    await expect(saveNormalizedRun(db, makeRun(runIds[2], [
      attempt(`${nonce}-would-be-partial`), attempt(sharedId),
    ]))).rejects.toThrow(/another run/);
    const result = await query(
      `SELECT
         EXISTS(SELECT 1 FROM post_runs WHERE id = $1) AS run_exists,
         EXISTS(SELECT 1 FROM post_attempts WHERE id = $2) AS partial_exists`,
      [runIds[2], `${nonce}-would-be-partial`],
    );
    expect(result.rows[0]).toEqual({ run_exists: false, partial_exists: false });
  });

  it('serializes simultaneous first saves so only one is reported as new', async () => {
    const run = makeRun(runIds[3], [attempt(`${nonce}-concurrent-attempt`)]);
    const results = await Promise.all([
      saveNormalizedRun(db, run),
      saveNormalizedRun(db, run),
    ]);
    expect(results.map((result) => result.isNew).sort()).toEqual([false, true]);
    const stored = await query(`SELECT count(*)::int AS count FROM post_runs WHERE id = $1`, [runIds[3]]);
    expect(stored.rows[0].count).toBe(1);
  });
});

describe.skipIf(!runDb)('post_runs status constraint upgrade and lapsed persistence', () => {
  it('upgrades from the legacy status CHECK constraint and writes/reads lapsed scored and training runs', async () => {
    const schema = `post_lapsed_upgrade_${randomUUID().replaceAll('-', '')}`;
    await withTransaction(async (client) => {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(`CREATE TABLE post_runs (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL CHECK (mode IN ('benchmark', 'test', 'training')),
        local_day DATE NOT NULL,
        started_at TIMESTAMPTZ NOT NULL,
        completed_at TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('planned', 'in_progress', 'completed')),
        planned JSONB NOT NULL DEFAULT '{}'::jsonb,
        data JSONB NOT NULL DEFAULT '{}'::jsonb,
        legacy BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await client.query(`CREATE TABLE post_attempts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES post_runs(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        module TEXT NOT NULL,
        drill_type TEXT NOT NULL,
        difficulty JSONB,
        config_version TEXT,
        correct BOOLEAN,
        score DOUBLE PRECISION CHECK (score IS NULL OR (score >= 0 AND score <= 100)),
        latency_ms BIGINT NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
        completion DOUBLE PRECISION CHECK (completion IS NULL OR (completion >= 0 AND completion <= 1)),
        hint_used BOOLEAN NOT NULL DEFAULT FALSE,
        confidence DOUBLE PRECISION CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
        input_mode TEXT NOT NULL DEFAULT 'unknown',
        scorer_provenance TEXT NOT NULL DEFAULT 'unknown',
        data JSONB NOT NULL DEFAULT '{}'::jsonb,
        legacy BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (run_id, position)
      )`);

      await client.query(
        `INSERT INTO post_runs (id, mode, local_day, started_at, completed_at, status, data)
         VALUES ($1, 'test', '2026-08-16', '2026-08-16T10:00:00.000Z', '2026-08-16T10:05:00.000Z', 'completed', $2::jsonb)`,
        ['pre-upgrade-completed', JSON.stringify({ id: 'pre-upgrade-completed', date: '2026-08-16', score: 90 })],
      );

      // Confirm the pre-upgrade constraint rejects 'lapsed'.
      await client.query('SAVEPOINT before_legacy_check');
      await expect(client.query(
        `INSERT INTO post_runs (id, mode, local_day, started_at, status)
         VALUES ('rejected-before-upgrade', 'test', '2026-08-17', '2026-08-17T10:00:00.000Z', 'lapsed')`,
      )).rejects.toThrow(/check/i);
      await client.query('ROLLBACK TO SAVEPOINT before_legacy_check');

      // Run postDdl twice to verify idempotent boot-time guarded upgrade.
      for (const statement of [...postDdl, ...postDdl]) {
        await client.query(statement);
      }

      const { rows: [constraint] } = await client.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conrelid = 'post_runs'::regclass AND conname = 'post_runs_status_check'`,
      );
      expect(constraint.def).toContain("'lapsed'");

      const scoredRun = {
        id: 'lapsed-scored-run',
        mode: 'test',
        localDay: '2026-08-17',
        startedAt: '2026-08-17T10:00:00.000Z',
        completedAt: '2026-08-17T10:05:00.000Z',
        status: 'lapsed',
        planned: { cadence: 'daily', modules: ['mental-math'] },
        data: {
          id: 'lapsed-scored-run',
          date: '2026-08-17',
          startedAt: '2026-08-17T10:00:00.000Z',
          completedAt: '2026-08-17T10:05:00.000Z',
          status: 'lapsed',
          score: 0,
          tasks: [],
        },
        attempts: [attempt('lapsed-scored-attempt', 0)],
      };
      await saveNormalizedRunWithClient(client, scoredRun);

      const trainingRun = {
        id: 'lapsed-training-run',
        mode: 'training',
        localDay: '2026-08-17',
        startedAt: '2026-08-17T11:00:00.000Z',
        completedAt: '2026-08-17T11:05:00.000Z',
        status: 'lapsed',
        planned: {},
        data: { id: 'lapsed-training-run', mode: 'training', status: 'lapsed' },
        attempts: [{
          ...attempt('lapsed-training-attempt', 40),
          data: {
            id: 'lapsed-training-attempt',
            runId: 'lapsed-training-run',
            status: 'lapsed',
            module: 'mental-math',
            drillType: 'multiplication',
            date: '2026-08-17',
            timestamp: '2026-08-17T11:00:00.000Z',
            score: 40,
          },
        }],
      };
      await saveNormalizedRunWithClient(client, trainingRun);

      const statusRows = await client.query(
        `SELECT id, mode, status FROM post_runs ORDER BY id`,
      );
      expect(statusRows.rows).toEqual([
        { id: 'lapsed-scored-run', mode: 'test', status: 'lapsed' },
        { id: 'lapsed-training-run', mode: 'training', status: 'lapsed' },
        { id: 'pre-upgrade-completed', mode: 'test', status: 'completed' },
      ]);

      const scoredList = await listScoredSessions(client);
      expect(scoredList.map((row) => ({ id: row.id, status: row.status ?? 'completed' }))).toEqual([
        { id: 'pre-upgrade-completed', status: 'completed' },
        { id: 'lapsed-scored-run', status: 'lapsed' },
      ]);
      const singleScored = await getScoredSession(client, 'lapsed-scored-run');
      expect(singleScored).toMatchObject({ id: 'lapsed-scored-run', status: 'lapsed' });

      const trainingList = await listTrainingEntries(client);
      expect(trainingList).toEqual([
        expect.objectContaining({
          id: 'lapsed-training-attempt',
          runId: 'lapsed-training-run',
          status: 'lapsed',
        }),
      ]);

      await expect(client.query(
        `INSERT INTO post_runs (id, mode, local_day, started_at, status)
         VALUES ('invalid-status-run', 'test', '2026-08-17', '2026-08-17T12:00:00.000Z', 'invalid')`,
      )).rejects.toThrow(/check/i);

      throw Object.assign(new Error('rollback'), { rollback: true });
    }).catch((error) => {
      if (!error.rollback) throw error;
    });
  });
});
