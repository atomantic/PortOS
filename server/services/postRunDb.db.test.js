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
  scrubLearnCardContent,
  scrubMemoryItemContent,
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
const runIds = [
  `${nonce}-one`,
  `${nonce}-owner`,
  `${nonce}-rollback`,
  `${nonce}-concurrent`,
  `${nonce}-scrub-learn-sess`,
  `${nonce}-scrub-learn-train`,
  `${nonce}-scrub-mem-sess`,
  `${nonce}-scrub-mem-train`,
  `${nonce}-scrub-unrelated`,
  `${nonce}-lock-target`,
  `${nonce}-lock-unrelated`,
];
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

describe.skipIf(!runDb)('postRunDb content scrubbing (#27601)', () => {
  it('scrubs deleted Learn cards from post_runs and post_attempts in one transaction while preserving metrics and unrelated rows', async () => {
    const sessId = `${nonce}-scrub-learn-sess`;
    const trainId = `${nonce}-scrub-learn-train`;
    const unrelatedId = `${nonce}-scrub-unrelated`;

    const mixedLearnTask = {
      id: `${sessId}:learn`,
      module: 'learn',
      type: 'learn-cards',
      score: 50,
      totalMs: 3000,
      questions: [
        { cardId: `${nonce}-c-del`, prompt: 'Secret card', promptLabel: 'Secret Deck', expected: 'Secret ans', accept: ['alt'], answered: 'Secret ans', correct: true, responseMs: 1000 },
        { cardId: `${nonce}-c-keep`, prompt: 'Keep card', promptLabel: 'Keep Deck', expected: 'Keep ans', answered: 'wrong', correct: false, responseMs: 2000 },
      ],
    };
    await saveNormalizedRun(db, {
      id: sessId,
      mode: 'test',
      localDay: '2026-08-20',
      startedAt: '2026-08-20T10:00:00.000Z',
      completedAt: '2026-08-20T10:05:00.000Z',
      status: 'completed',
      planned: { cadence: 'daily', modules: ['learn'] },
      data: { id: sessId, date: '2026-08-20', score: 50, modules: ['learn'], tasks: [mixedLearnTask] },
      attempts: [{
        id: mixedLearnTask.id,
        module: 'learn',
        drillType: 'learn-cards',
        score: 50,
        latencyMs: 3000,
        completion: 1,
        data: mixedLearnTask,
      }],
    });

    const trainLearnRecord = {
      id: `${trainId}:learn`,
      runId: trainId,
      module: 'learn',
      drillType: 'learn-cards',
      score: 100,
      totalMs: 1200,
      questions: [
        { cardId: `${nonce}-c-del`, prompt: 'Secret card', promptLabel: 'Secret Deck', expected: 'Secret ans', answered: 'Secret ans', correct: true, responseMs: 1200 },
      ],
    };
    await saveNormalizedRun(db, {
      id: trainId,
      mode: 'training',
      localDay: '2026-08-20',
      startedAt: '2026-08-20T11:00:00.000Z',
      completedAt: '2026-08-20T11:02:00.000Z',
      status: 'completed',
      planned: {},
      data: { id: trainId, mode: 'training' },
      attempts: [{
        id: trainLearnRecord.id,
        module: 'learn',
        drillType: 'learn-cards',
        score: 100,
        latencyMs: 1200,
        completion: 1,
        data: trainLearnRecord,
      }],
    });

    await saveNormalizedRun(db, {
      id: unrelatedId,
      mode: 'test',
      localDay: '2026-08-20',
      startedAt: '2026-08-20T12:00:00.000Z',
      completedAt: '2026-08-20T12:02:00.000Z',
      status: 'completed',
      planned: {},
      data: { id: unrelatedId, date: '2026-08-20', score: 90, modules: ['mental-math'], tasks: [{ id: `${unrelatedId}:math`, module: 'mental-math', type: 'multiplication', score: 90, questions: [{ prompt: '3 × 4', expected: 12, answered: 12, correct: true }] }] },
      attempts: [attempt(`${unrelatedId}:math`, 90)],
    });

    const beforeUnrelated = await query(`SELECT updated_at FROM post_runs WHERE id = $1`, [unrelatedId]);
    const scrubResult = await scrubLearnCardContent(db, { cardIds: [`${nonce}-c-del`] });
    expect(scrubResult.sessionsUpdated).toBeGreaterThanOrEqual(1);
    expect(scrubResult.attemptsUpdated).toBeGreaterThanOrEqual(2);

    const session = await getScoredSession(db, sessId);
    expect(session.tasks[0].questions).toHaveLength(1);
    expect(session.tasks[0].questions[0].cardId).toBe(`${nonce}-c-keep`);
    expect(session.tasks[0]).toMatchObject({ score: 50, accuracy: 0.5, completion: 1, avgResponseMs: 1500, questionCount: 2, correctCount: 1 });

    const attemptRows = await query(
      `SELECT id, data FROM post_attempts WHERE id = ANY($1::text[]) ORDER BY id`,
      [[mixedLearnTask.id, trainLearnRecord.id]],
    );
    const byId = Object.fromEntries(attemptRows.rows.map((r) => [r.id, r.data]));
    expect(byId[mixedLearnTask.id].questions.map((q) => q.cardId)).toEqual([`${nonce}-c-keep`]);
    expect(byId[trainLearnRecord.id].questions).toEqual([]);
    expect(byId[trainLearnRecord.id]).toMatchObject({ score: 100, accuracy: 1, completion: 1, avgResponseMs: 1200, questionCount: 1, correctCount: 1 });

    const afterUnrelated = await query(`SELECT updated_at FROM post_runs WHERE id = $1`, [unrelatedId]);
    expect(afterUnrelated.rows[0].updated_at.toISOString()).toBe(beforeUnrelated.rows[0].updated_at.toISOString());
  });

  it('scrubs deleted custom Memory items from post_runs and post_attempts in one transaction while preserving metrics and other items', async () => {
    const sessId = `${nonce}-scrub-mem-sess`;
    const trainId = `${nonce}-scrub-mem-train`;
    const deletedMemId = `${nonce}-mem-del`;
    const keptMemId = `${nonce}-mem-keep`;

    const deletedTask = {
      id: `${sessId}:mem-del`,
      module: 'memory',
      type: 'memory-fill-blank',
      memoryItemId: deletedMemId,
      memoryItemTitle: 'Secret Lyric',
      score: 50,
      totalMs: 2000,
      questions: [
        { prompt: 'Alpha ____', fullText: 'Alpha beta', expected: 'beta', answers: [{ index: 1, word: 'beta' }], answered: 'beta', correct: true, responseMs: 800 },
        { prompt: 'Gamma ____', fullText: 'Gamma delta', expected: 'delta', answers: [{ index: 1, word: 'delta' }], answered: 'wrong', correct: false, responseMs: 1200 },
      ],
    };
    const keptTask = {
      id: `${sessId}:mem-keep`,
      module: 'memory',
      type: 'memory-sequence',
      memoryItemId: keptMemId,
      memoryItemTitle: 'Kept Lyric',
      score: 100,
      totalMs: 1000,
      questions: [
        { prompt: 'Keep line 1', promptLabel: 'What comes next?', expected: 'Keep line 2', answered: 'Keep line 2', correct: true, responseMs: 1000 },
      ],
    };
    await saveNormalizedRun(db, {
      id: sessId,
      mode: 'test',
      localDay: '2026-08-21',
      startedAt: '2026-08-21T10:00:00.000Z',
      completedAt: '2026-08-21T10:05:00.000Z',
      status: 'completed',
      planned: { cadence: 'daily', modules: ['memory'] },
      data: { id: sessId, date: '2026-08-21', score: 75, modules: ['memory'], tasks: [deletedTask, keptTask] },
      attempts: [
        { id: deletedTask.id, module: 'memory', drillType: 'memory-fill-blank', score: 50, latencyMs: 2000, completion: 1, data: deletedTask },
        { id: keptTask.id, module: 'memory', drillType: 'memory-sequence', score: 100, latencyMs: 1000, completion: 1, data: keptTask },
      ],
    });

    const trainMemRecord = {
      id: `${trainId}:mem-del`,
      runId: trainId,
      module: 'memory',
      drillType: 'memory-sequence',
      memoryItemId: deletedMemId,
      memoryItemTitle: 'Secret Lyric',
      score: 80,
      totalMs: 1500,
      questions: [
        { prompt: 'Alpha beta', promptLabel: 'What comes next?', expected: 'Gamma delta', answered: 'Gamma close', correct: false, wordCredit: 0.8, responseMs: 1500 },
      ],
    };
    await saveNormalizedRun(db, {
      id: trainId,
      mode: 'training',
      localDay: '2026-08-21',
      startedAt: '2026-08-21T11:00:00.000Z',
      completedAt: '2026-08-21T11:02:00.000Z',
      status: 'completed',
      planned: {},
      data: { id: trainId, mode: 'training' },
      attempts: [{
        id: trainMemRecord.id,
        module: 'memory',
        drillType: 'memory-sequence',
        score: 80,
        latencyMs: 1500,
        completion: 1,
        data: trainMemRecord,
      }],
    });

    const scrubResult = await scrubMemoryItemContent(db, { memoryItemId: deletedMemId });
    expect(scrubResult).toEqual({ sessionsUpdated: 1, attemptsUpdated: 2 });

    const session = await getScoredSession(db, sessId);
    expect('memoryItemTitle' in session.tasks[0]).toBe(false);
    expect(session.tasks[0].questions).toEqual([]);
    expect(session.tasks[0]).toMatchObject({ score: 50, accuracy: 0.5, completion: 1, avgResponseMs: 1000, questionCount: 2, correctCount: 1 });
    expect(session.tasks[1].memoryItemTitle).toBe('Kept Lyric');
    expect(session.tasks[1].questions).toHaveLength(1);

    const attemptRows = await query(
      `SELECT id, data FROM post_attempts WHERE id = ANY($1::text[])`,
      [[deletedTask.id, keptTask.id, trainMemRecord.id]],
    );
    const byId = Object.fromEntries(attemptRows.rows.map((r) => [r.id, r.data]));
    expect('memoryItemTitle' in byId[deletedTask.id]).toBe(false);
    expect(byId[deletedTask.id].questions).toEqual([]);
    expect('memoryItemTitle' in byId[trainMemRecord.id]).toBe(false);
    expect(byId[trainMemRecord.id].questions).toEqual([]);
    expect(byId[trainMemRecord.id]).toMatchObject({ score: 80, accuracy: 0.8, completion: 1, avgResponseMs: 1500, questionCount: 1, correctCount: 0 });
    expect(byId[keptTask.id].memoryItemTitle).toBe('Kept Lyric');
    expect(byId[keptTask.id].questions).toHaveLength(1);

    // Idempotent second call makes zero updates.
    const secondResult = await scrubMemoryItemContent(db, { memoryItemId: deletedMemId });
    expect(secondResult).toEqual({ sessionsUpdated: 0, attemptsUpdated: 0 });
  });
});

describe.skipIf(!runDb)('postRunDb listScoredSessions date pushdown and summary projection parity', () => {
  it('filters by conservative started_at instant bounds + legacy fallback and matches projectPostSessionSummary', async () => {
    const { projectPostSessionSummary } = await import('./postRunDb.js');
    const schema = `post_summary_proj_${randomUUID().replaceAll('-', '')}`;
    await withTransaction(async (client) => {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      for (const statement of postDdl) {
        await client.query(statement);
      }

      const sessions = [
        {
          id: 'before-window',
          date: '2026-07-07',
          startedAt: '2026-07-07T12:00:00.000Z',
          completedAt: '2026-07-07T12:05:00.000Z',
          durationMs: 300000,
          modules: ['mental-math'],
          score: 70,
          tasks: [{ module: 'mental-math', type: 'multiplication', totalMs: 300000, questions: [{ prompt: '2x2' }] }],
        },
        {
          // Started 2026-07-10T01:00Z, completed 23.5h later in Asia/Tokyo (+9) -> stored local_day 2026-07-11;
          // derived day in America/Los_Angeles (-7) is 2026-07-09.
          id: 'midnight-start-24h',
          date: '2026-07-11',
          startedAt: '2026-07-10T01:00:00.000Z',
          completedAt: '2026-07-11T00:30:00.000Z',
          durationMs: 240000,
          modules: ['mental-math', 'llm-drills'],
          score: 88,
          tasks: [
            { module: 'mental-math', type: 'multiplication', totalMs: 120000, questions: [{ prompt: '7x8' }] },
            { module: 'llm-drills', type: 'word-association', totalMs: 0, responses: [{ response: 'ok' }], evaluation: { overallScore: 88 } },
          ],
        },
        {
          // Recorded in Pacific/Kiritimati (+14) -> stored local_day 2026-07-11;
          // derived day in Pacific/Pago_Pago (-11) is 2026-07-09.
          id: 'kiritimati-to-pago',
          date: '2026-07-11',
          startedAt: '2026-07-10T10:30:00.000Z',
          completedAt: '2026-07-10T10:35:00.000Z',
          durationMs: 0,
          status: 'lapsed',
          modules: [],
          score: 0,
          tasks: [],
        },
        {
          // Legacy migrated row with migration-time startedAt but authored local_day 2026-07-09.
          id: 'legacy-authored-only',
          date: '2026-07-09',
          startedAt: '2026-12-01T00:00:00.000Z',
          completedAt: '2026-12-01T00:00:00.000Z',
          durationMs: 60000,
          modules: ['mental-math'],
          score: 77,
          legacy: true,
          tasks: [{ module: 'mental-math', type: 'powers', totalMs: 60000 }],
        },
        {
          id: 'after-window',
          date: '2026-07-13',
          startedAt: '2026-07-13T12:00:00.000Z',
          completedAt: '2026-07-13T12:05:00.000Z',
          durationMs: 300000,
          modules: ['mental-math'],
          score: 95,
          tasks: [{ module: 'mental-math', type: 'powers', totalMs: 300000 }],
        },
      ];

      for (const session of sessions) {
        await saveNormalizedRunWithClient(client, {
          id: session.id,
          mode: 'test',
          localDay: session.date,
          startedAt: session.startedAt,
          completedAt: session.completedAt,
          status: session.status || 'completed',
          planned: {},
          data: session,
          legacy: session.legacy === true,
          attempts: [],
        });
      }

      // Window 2026-07-09..2026-07-09 uses started_at in [2026-07-08T10:00Z, 2026-07-10T12:00Z)
      // OR (legacy = TRUE AND local_day in [2026-07-07, 2026-07-11]), keeping midnight-start-24h,
      // kiritimati-to-pago, and legacy-authored-only while excluding before-window and after-window.
      const projected = await listScoredSessions(client, {
        from: '2026-07-09',
        to: '2026-07-09',
        summary: true,
      });
      expect(projected).toEqual([
        projectPostSessionSummary(sessions[1]),
        projectPostSessionSummary(sessions[2]),
        projectPostSessionSummary(sessions[3]),
      ]);

      throw Object.assign(new Error('rollback'), { rollback: true });
    }).catch((error) => {
      if (!error.rollback) throw error;
    });
  });
});

describe.skipIf(!runDb)('postRunDb batched writes and Learn lock filtering', () => {
  function countQueries(client) {
    let count = 0;
    const counted = {
      query(sql, params) {
        count += 1;
        return client.query(sql, params);
      },
    };
    return {
      counted,
      db: {
        query: (sql, params) => counted.query(sql, params),
        withTransaction: (fn) => fn(counted),
      },
      getCount: () => count,
      reset: () => { count = 0; },
    };
  }

  it('batches multi-attempt saves into 7 queries and preserves column values, reordering, shrinking, and legacy OR semantics', async () => {
    const schema = `post_batch_save_${randomUUID().replaceAll('-', '')}`;
    await withTransaction(async (client) => {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      for (const statement of postDdl) await client.query(statement);

      const { counted, getCount, reset } = countQueries(client);
      const initialAttempts = Array.from({ length: 20 }, (_, i) => ({
        id: `batch-a-${i}`,
        module: 'mental-math',
        drillType: 'multiplication',
        difficulty: i % 2 === 0 ? { level: i + 1 } : null,
        configVersion: 'v2',
        correct: i % 2 === 0,
        score: (i * 5) % 101,
        latencyMs: 1000 + i * 25,
        completion: 1,
        hintUsed: i === 0,
        confidence: i % 3 === 0 ? 0.75 : null,
        inputMode: 'keyboard',
        scorerProvenance: 'post-server',
        data: { id: `batch-a-${i}`, idx: i },
        legacy: i === 0,
      }));

      await saveNormalizedRunWithClient(counted, makeRun('batch-run-1', initialAttempts));
      expect(getCount()).toBe(7);

      // Re-save with reordered + shrunk set (12 attempts) and legacy=false on batch-a-0.
      reset();
      const updatedAttempts = initialAttempts
        .slice(0, 12)
        .reverse()
        .map((a) => ({ ...a, score: 99, legacy: false }));
      await saveNormalizedRunWithClient(counted, makeRun('batch-run-1', updatedAttempts));
      expect(getCount()).toBe(7);

      const rows = await client.query(
        `SELECT id, position, difficulty, score, legacy, hint_used, confidence
           FROM post_attempts
          WHERE run_id = 'batch-run-1'
          ORDER BY position`,
      );
      expect(rows.rows).toHaveLength(12);
      expect(rows.rows[0]).toMatchObject({ id: 'batch-a-11', position: 0, difficulty: null, score: 99, legacy: false });
      expect(rows.rows[11]).toMatchObject({
        id: 'batch-a-0',
        position: 11,
        difficulty: { level: 1 },
        score: 99,
        legacy: true,
        hint_used: true,
        confidence: 0.75,
      });

      throw Object.assign(new Error('rollback'), { rollback: true });
    }).catch((error) => {
      if (!error.rollback) throw error;
    });
  });

  it('batches multi-row Learn and Memory scrubs into at most 4 queries and skips UPDATE on repeat', async () => {
    const schema = `post_batch_scrub_${randomUUID().replaceAll('-', '')}`;
    await withTransaction(async (client) => {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      for (const statement of postDdl) await client.query(statement);

      for (let i = 0; i < 5; i += 1) {
        const learnTask = {
          id: `ls-${i}:learn`,
          module: 'learn',
          type: 'learn-cards',
          score: 50,
          totalMs: 2000,
          questions: [
            { cardId: 'card-del', prompt: 'Secret', expected: 'A', answered: 'A', correct: true, responseMs: 1000 },
            { cardId: 'card-keep', prompt: 'Keep', expected: 'B', answered: 'wrong', correct: false, responseMs: 1000 },
          ],
        };
        await saveNormalizedRunWithClient(client, {
          id: `ls-${i}`,
          mode: 'test',
          localDay: '2026-08-20',
          startedAt: '2026-08-20T10:00:00.000Z',
          completedAt: '2026-08-20T10:05:00.000Z',
          status: 'completed',
          planned: {},
          data: { id: `ls-${i}`, date: '2026-08-20', tasks: [learnTask] },
          attempts: [{ id: learnTask.id, module: 'learn', drillType: 'learn-cards', score: 50, latencyMs: 2000, completion: 1, data: learnTask }],
        });

        const memTask = {
          id: `ms-${i}:mem`,
          module: 'memory',
          type: 'memory-fill-blank',
          memoryItemId: 'mem-del',
          memoryItemTitle: 'Secret Title',
          score: 100,
          totalMs: 1000,
          questions: [{ prompt: 'Line ___', expected: 'one', answered: 'one', correct: true, responseMs: 1000 }],
        };
        await saveNormalizedRunWithClient(client, {
          id: `ms-${i}`,
          mode: 'test',
          localDay: '2026-08-21',
          startedAt: '2026-08-21T10:00:00.000Z',
          completedAt: '2026-08-21T10:05:00.000Z',
          status: 'completed',
          planned: {},
          data: { id: `ms-${i}`, date: '2026-08-21', tasks: [memTask] },
          attempts: [{ id: memTask.id, module: 'memory', drillType: 'memory-fill-blank', score: 100, latencyMs: 1000, completion: 1, data: memTask }],
        });
      }

      const { db: countedDb, getCount, reset } = countQueries(client);

      const learnFirst = await scrubLearnCardContent(countedDb, { cardIds: ['card-del'] });
      expect(learnFirst).toEqual({ sessionsUpdated: 5, attemptsUpdated: 5 });
      expect(getCount()).toBeLessThanOrEqual(4);

      reset();
      const learnSecond = await scrubLearnCardContent(countedDb, { cardIds: ['card-del'] });
      expect(learnSecond).toEqual({ sessionsUpdated: 0, attemptsUpdated: 0 });
      expect(getCount()).toBe(2);

      reset();
      const memFirst = await scrubMemoryItemContent(countedDb, { memoryItemId: 'mem-del' });
      expect(memFirst).toEqual({ sessionsUpdated: 5, attemptsUpdated: 5 });
      expect(getCount()).toBeLessThanOrEqual(4);

      reset();
      const memSecond = await scrubMemoryItemContent(countedDb, { memoryItemId: 'mem-del' });
      expect(memSecond).toEqual({ sessionsUpdated: 0, attemptsUpdated: 0 });
      expect(getCount()).toBe(2);

      throw Object.assign(new Error('rollback'), { rollback: true });
    }).catch((error) => {
      if (!error.rollback) throw error;
    });
  });

  it('does not lock unrelated Learn rows in post_runs or post_attempts during scrubLearnCardContent', async () => {
    const targetRunId = `${nonce}-lock-target`;
    const unrelatedRunId = `${nonce}-lock-unrelated`;
    const targetCardId = `${nonce}-lock-card-del`;
    const unrelatedCardId = `${nonce}-lock-card-keep`;

    const targetTask = {
      id: `${targetRunId}:learn`,
      module: 'learn',
      type: 'learn-cards',
      score: 100,
      totalMs: 1000,
      questions: [{ cardId: targetCardId, prompt: 'Del', expected: 'A', answered: 'A', correct: true, responseMs: 1000 }],
    };
    const unrelatedTask = {
      id: `${unrelatedRunId}:learn`,
      module: 'learn',
      type: 'learn-cards',
      score: 100,
      totalMs: 1000,
      questions: [{ cardId: unrelatedCardId, prompt: 'Keep', expected: 'B', answered: 'B', correct: true, responseMs: 1000 }],
    };

    await saveNormalizedRun(db, {
      id: targetRunId,
      mode: 'test',
      localDay: '2026-08-22',
      startedAt: '2026-08-22T10:00:00.000Z',
      completedAt: '2026-08-22T10:05:00.000Z',
      status: 'completed',
      planned: {},
      data: { id: targetRunId, date: '2026-08-22', tasks: [targetTask] },
      attempts: [{ id: targetTask.id, module: 'learn', drillType: 'learn-cards', score: 100, latencyMs: 1000, completion: 1, data: targetTask }],
    });
    await saveNormalizedRun(db, {
      id: unrelatedRunId,
      mode: 'test',
      localDay: '2026-08-22',
      startedAt: '2026-08-22T11:00:00.000Z',
      completedAt: '2026-08-22T11:05:00.000Z',
      status: 'completed',
      planned: {},
      data: { id: unrelatedRunId, date: '2026-08-22', tasks: [unrelatedTask] },
      attempts: [{ id: unrelatedTask.id, module: 'learn', drillType: 'learn-cards', score: 100, latencyMs: 1000, completion: 1, data: unrelatedTask }],
    });

    // Hold FOR UPDATE row locks on the unrelated Learn rows in tx1 while tx2 scrubs targetCardId.
    let releaseLocks;
    const locksReleased = new Promise((resolve) => { releaseLocks = resolve; });
    let notifyLocked;
    const locksAcquired = new Promise((resolve) => { notifyLocked = resolve; });

    const lockHolder = withTransaction(async (lockClient) => {
      await lockClient.query(`SELECT id FROM post_runs WHERE id = $1 FOR UPDATE`, [unrelatedRunId]);
      await lockClient.query(`SELECT id FROM post_attempts WHERE id = $1 FOR UPDATE`, [unrelatedTask.id]);
      notifyLocked();
      await locksReleased;
    });

    await locksAcquired;
    try {
      const scrubResult = await withTransaction(async (scrubClient) => {
        await scrubClient.query(`SET LOCAL lock_timeout = '500ms'`);
        return scrubLearnCardContent(
          { withTransaction: (fn) => fn(scrubClient) },
          { cardIds: [targetCardId] },
        );
      });
      expect(scrubResult).toEqual({ sessionsUpdated: 1, attemptsUpdated: 1 });
    } finally {
      releaseLocks();
      await lockHolder;
    }
  });
});
