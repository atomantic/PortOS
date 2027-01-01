/**
 * PostgreSQL leaf I/O for normalized MeatSpace POST runs (#4441).
 *
 * Every run save replaces that run's attempt set in one transaction. Stable
 * run/attempt ids therefore make retries idempotent, while a failure anywhere
 * rolls the complete save back instead of leaving a partial training session.
 */

import { toPgJson } from '../lib/pgJson.js';
import { LEARN_DRILL_TYPES } from '../lib/post/postDrillTypes.js';
import { ymdShift, ymdToUTC } from '../lib/post/postStreak.js';
import {
  deriveTaskAccuracy,
  deriveTaskAvgResponseMs,
  deriveTaskCompletion,
} from './meatspace/postSkillEvidence.js';

const SCRUBBABLE_MEMORY_DRILL_TYPES = Object.freeze(['memory-fill-blank', 'memory-sequence']);
const SCRUBBABLE_MEMORY_DRILL_TYPE_SET = new Set(SCRUBBABLE_MEMORY_DRILL_TYPES);
const LEARN_DRILL_TYPE_SET = new Set(LEARN_DRILL_TYPES);

function materializeSummaryMetrics(record) {
  const normalized = record.type ? record : { ...record, type: record.drillType };
  const next = { ...record };
  if (!(typeof next.accuracy === 'number' && !Number.isNaN(next.accuracy))) {
    const accuracy = deriveTaskAccuracy(normalized);
    if (accuracy != null) next.accuracy = accuracy;
  }
  if (!(typeof next.completion === 'number' && !Number.isNaN(next.completion))) {
    const completion = deriveTaskCompletion(normalized);
    if (completion != null) next.completion = completion;
  }
  if (!(typeof next.avgResponseMs === 'number' && !Number.isNaN(next.avgResponseMs))) {
    const avgResponseMs = deriveTaskAvgResponseMs(normalized);
    if (avgResponseMs != null) next.avgResponseMs = avgResponseMs;
  }
  const questions = Array.isArray(record.questions) ? record.questions : [];
  if (!(typeof next.questionCount === 'number' && Number.isFinite(next.questionCount))) {
    next.questionCount = questions.length;
  }
  if (!(typeof next.correctCount === 'number' && Number.isFinite(next.correctCount))) {
    next.correctCount = questions.filter((q) => q?.correct === true).length;
  }
  return next;
}

export function scrubLearnCardRecord(record, cardIdSet) {
  const drillType = record?.type ?? record?.drillType;
  if (!LEARN_DRILL_TYPE_SET.has(drillType) || !Array.isArray(record?.questions)) {
    return { record, changed: false };
  }
  if (!record.questions.some((q) => cardIdSet.has(q?.cardId))) {
    return { record, changed: false };
  }
  const materialized = materializeSummaryMetrics(record);
  const remaining = record.questions.filter((q) => !cardIdSet.has(q?.cardId));
  return { record: { ...materialized, questions: remaining }, changed: true };
}

export function scrubMemoryItemRecord(record, memoryItemId) {
  const drillType = record?.type ?? record?.drillType;
  if (!SCRUBBABLE_MEMORY_DRILL_TYPE_SET.has(drillType) || record?.memoryItemId !== memoryItemId) {
    return { record, changed: false };
  }
  const hasTitle = Object.hasOwn(record, 'memoryItemTitle');
  const hasQuestions = Array.isArray(record.questions) && record.questions.length > 0;
  if (!hasTitle && !hasQuestions) {
    return { record, changed: false };
  }
  const materialized = materializeSummaryMetrics(record);
  const { memoryItemTitle: _title, ...rest } = materialized;
  return { record: { ...rest, questions: [] }, changed: true };
}

export function scrubSessionTasks(session, scrubRecord) {
  if (!Array.isArray(session?.tasks) || !session.tasks.length) {
    return { session, changed: false };
  }
  let changed = false;
  const tasks = session.tasks.map((task) => {
    const result = scrubRecord(task);
    if (result.changed) changed = true;
    return result.record;
  });
  return changed ? { session: { ...session, tasks }, changed: true } : { session, changed: false };
}

const asIso = (value) => value instanceof Date ? value.toISOString() : value;
const asDay = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);

function withPersistedTimes(run, existing) {
  const localDay = existing?.local_day ? asDay(existing.local_day) : run.localDay;
  const startedAt = existing?.started_at ? asIso(existing.started_at) : run.startedAt;
  const data = { ...(run.data || {}) };
  if (run.mode === 'test' || run.mode === 'benchmark') {
    data.date = localDay;
    data.startedAt = startedAt;
  } else {
    data.localDay = localDay;
    data.startedAt = startedAt;
  }
  return { ...run, localDay, startedAt, data };
}

/** Save one normalized run using an already-open transaction client. */
export async function saveNormalizedRunWithClient(client, input) {
  const attemptIds = new Set();
  for (const attempt of input.attempts || []) {
    if (attemptIds.has(attempt.id)) throw new Error(`Duplicate POST attempt id: ${attempt.id}`);
    attemptIds.add(attempt.id);
  }

  // A row lock cannot protect the first insert because no row exists yet.
  // Serialize transactions for the same client run id so concurrent retries
  // agree which one is the creation (retention side effects run only once).
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [input.id]);
  const existingResult = await client.query(
    `SELECT mode, local_day, started_at FROM post_runs WHERE id = $1 FOR UPDATE`,
    [input.id],
  );
  const existing = existingResult.rows[0] || null;
  if (existing && existing.mode !== input.mode) {
    throw new Error(`POST run ${input.id} already exists in mode ${existing.mode}`);
  }
  const run = withPersistedTimes(input, existing);

  await client.query(
    `INSERT INTO post_runs
       (id, mode, local_day, started_at, completed_at, status, planned, data, legacy)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)
     ON CONFLICT (id) DO UPDATE SET
       completed_at = EXCLUDED.completed_at,
       status = EXCLUDED.status,
       planned = EXCLUDED.planned,
       data = EXCLUDED.data,
       legacy = post_runs.legacy OR EXCLUDED.legacy,
       updated_at = NOW()`,
    [
      run.id, run.mode, run.localDay, run.startedAt, run.completedAt || null,
      run.status || 'completed', toPgJson(run.planned || {}),
      toPgJson(run.data || {}), run.legacy === true,
    ],
  );

  const attempts = run.attempts || [];
  if (attempts.length) {
    const attemptIdList = attempts.map((attempt) => attempt.id);
    const collisions = await client.query(
      `SELECT id, run_id FROM post_attempts WHERE id = ANY($1::text[]) FOR UPDATE`,
      [attemptIdList],
    );
    const foreign = collisions.rows.find((row) => row.run_id !== run.id);
    if (foreign) throw new Error(`POST attempt ${foreign.id} already belongs to another run`);
    // Move existing positions out of the unique (run_id, position) range before
    // the upserts. This lets a corrected retry reorder or shrink the attempt set
    // without transient uniqueness conflicts; the transaction hides the move.
    await client.query(
      `UPDATE post_attempts SET position = position + 1000000 WHERE run_id = $1`,
      [run.id],
    );
    await client.query(
      `INSERT INTO post_attempts
         (id, run_id, position, module, drill_type, difficulty, config_version,
          correct, score, latency_ms, completion, hint_used, confidence,
          input_mode, scorer_provenance, data, legacy)
       SELECT * FROM UNNEST(
         $1::text[], $2::text[], $3::integer[], $4::text[], $5::text[], $6::jsonb[],
         $7::text[], $8::boolean[], $9::double precision[], $10::bigint[],
         $11::double precision[], $12::boolean[], $13::double precision[],
         $14::text[], $15::text[], $16::jsonb[], $17::boolean[]
       )
       ON CONFLICT (id) DO UPDATE SET
         position = EXCLUDED.position,
         module = EXCLUDED.module,
         drill_type = EXCLUDED.drill_type,
         difficulty = EXCLUDED.difficulty,
         config_version = EXCLUDED.config_version,
         correct = EXCLUDED.correct,
         score = EXCLUDED.score,
         latency_ms = EXCLUDED.latency_ms,
         completion = EXCLUDED.completion,
         hint_used = EXCLUDED.hint_used,
         confidence = EXCLUDED.confidence,
         input_mode = EXCLUDED.input_mode,
         scorer_provenance = EXCLUDED.scorer_provenance,
         data = EXCLUDED.data,
         legacy = post_attempts.legacy OR EXCLUDED.legacy,
         updated_at = NOW()`,
      [
        attemptIdList,
        attempts.map(() => run.id),
        attempts.map((_, position) => position),
        attempts.map((attempt) => attempt.module),
        attempts.map((attempt) => attempt.drillType),
        attempts.map((attempt) => (attempt.difficulty == null ? null : toPgJson(attempt.difficulty))),
        attempts.map((attempt) => attempt.configVersion || null),
        attempts.map((attempt) => attempt.correct ?? null),
        attempts.map((attempt) => attempt.score ?? null),
        attempts.map((attempt) => attempt.latencyMs || 0),
        attempts.map((attempt) => attempt.completion ?? null),
        attempts.map((attempt) => attempt.hintUsed === true),
        attempts.map((attempt) => attempt.confidence ?? null),
        attempts.map((attempt) => attempt.inputMode || 'unknown'),
        attempts.map((attempt) => attempt.scorerProvenance || 'unknown'),
        attempts.map((attempt) => toPgJson(attempt.data || {})),
        attempts.map((attempt) => attempt.legacy === true),
      ],
    );
    await client.query(
      `DELETE FROM post_attempts WHERE run_id = $1 AND NOT (id = ANY($2::text[]))`,
      [run.id, attemptIdList],
    );
  } else {
    await client.query(`DELETE FROM post_attempts WHERE run_id = $1`, [run.id]);
  }

  return { run, isNew: !existing };
}

export function saveNormalizedRun(db, run) {
  return db.withTransaction((client) => saveNormalizedRunWithClient(client, run));
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_HOUR = 60 * 60 * 1000;
// Across all IANA timezones (UTC-12:00 through UTC+14:00):
// - A local calendar day `from` can start as early as `from 00:00Z - 14h` (UTC+14).
// - A local calendar day `to` can end as late as `(to + 1d) 00:00Z + 12h` (UTC-12).
// Filtering on the stable `started_at` UTC instant avoids both multi-day timezone
// shifts (e.g. Pacific/Kiritimati +14 -> Pacific/Pago_Pago -11) and stored completion
// `local_day` diverging from `startedAt` by up to 24h.
const MAX_UTC_OFFSET_AHEAD_HOURS = 14;
const MAX_UTC_OFFSET_BEHIND_HOURS = 12;
const LEGACY_LOCAL_DAY_PAD_DAYS = 2;
const SUMMARY_FIELDS = ['id', 'date', 'startedAt', 'completedAt', 'durationMs', 'modules', 'score', 'status', 'activityEvidence'];

const SUMMARY_PROJECTION_SQL = `(
  jsonb_strip_nulls(
    jsonb_build_object(
      'id', data->'id',
      'date', data->'date',
      'startedAt', data->'startedAt',
      'completedAt', data->'completedAt',
      'durationMs', data->'durationMs',
      'modules', data->'modules',
      'score', data->'score',
      'status', data->'status',
      'activityEvidence', data->'activityEvidence'
    )
  )
  || jsonb_build_object(
       'tasks',
       CASE
         WHEN jsonb_typeof(data->'tasks') = 'array' THEN COALESCE(
           (
             SELECT jsonb_agg(
               CASE
                 WHEN jsonb_typeof(t.task) = 'object' THEN jsonb_strip_nulls(
                   jsonb_build_object(
                     'type', t.task->'type',
                     'totalMs', t.task->'totalMs'
                   )
                 )
                 ELSE '{}'::jsonb
               END
               ORDER BY t.ord
             )
             FROM jsonb_array_elements(data->'tasks') WITH ORDINALITY AS t(task, ord)
           ),
           '[]'::jsonb
         )
         ELSE '[]'::jsonb
       END
     )
) AS data`;

function parseStrictYmdUtc(value) {
  if (typeof value !== 'string' || !YMD_RE.test(value)) return null;
  const utc = ymdToUTC(value);
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== value) return null;
  return utc;
}

/**
 * Compute conservative UTC `started_at` instant bounds (covering all IANA zones
 * UTC-12..UTC+14) and a ±2-day `local_day` fallback for `legacy = TRUE` rows whose
 * `started_at` may have been synthesized during JSON-to-PG migration.
 */
export function buildPostSessionDateBounds(from, to) {
  const fromUtc = parseStrictYmdUtc(from);
  const toUtc = parseStrictYmdUtc(to);
  return {
    startedFromIso: fromUtc == null
      ? null
      : new Date(fromUtc - MAX_UTC_OFFSET_AHEAD_HOURS * MS_PER_HOUR).toISOString(),
    startedToExclusiveIso: toUtc == null
      ? null
      : new Date(toUtc + (24 + MAX_UTC_OFFSET_BEHIND_HOURS) * MS_PER_HOUR).toISOString(),
    legacyFromDay: fromUtc == null ? null : ymdShift(from, -LEGACY_LOCAL_DAY_PAD_DAYS),
    legacyToDay: toUtc == null ? null : ymdShift(to, LEGACY_LOCAL_DAY_PAD_DAYS),
  };
}

/** Project a scored session to the lightweight list summary shape (parity with SUMMARY_PROJECTION_SQL). */
export function projectPostSessionSummary(session) {
  if (!session || typeof session !== 'object') return session;
  const summary = {};
  for (const key of SUMMARY_FIELDS) {
    if (session[key] != null) summary[key] = session[key];
  }
  summary.tasks = Array.isArray(session.tasks)
    ? session.tasks.map((task) => {
        if (!task || typeof task !== 'object') return {};
        const stub = {};
        if (task.type != null) stub.type = task.type;
        if (task.totalMs != null) stub.totalMs = task.totalMs;
        return stub;
      })
    : [];
  return summary;
}

export async function listScoredSessions(db, { strict: _strict = false, from, to, summary = false } = {}) {
  const conditions = [`mode = 'test'`];
  const params = [];
  const {
    startedFromIso,
    startedToExclusiveIso,
    legacyFromDay,
    legacyToDay,
  } = buildPostSessionDateBounds(from, to);
  if (startedFromIso || startedToExclusiveIso) {
    const instantClauses = [];
    const legacyClauses = ['legacy = TRUE'];
    if (startedFromIso) {
      params.push(startedFromIso);
      instantClauses.push(`started_at >= $${params.length}::timestamptz`);
    }
    if (startedToExclusiveIso) {
      params.push(startedToExclusiveIso);
      instantClauses.push(`started_at < $${params.length}::timestamptz`);
    }
    if (legacyFromDay) {
      params.push(legacyFromDay);
      legacyClauses.push(`local_day >= $${params.length}::date`);
    }
    if (legacyToDay) {
      params.push(legacyToDay);
      legacyClauses.push(`local_day <= $${params.length}::date`);
    }
    const instantExpr = instantClauses.length > 1
      ? `(${instantClauses.join(' AND ')})`
      : instantClauses[0];
    conditions.push(`(${instantExpr} OR (${legacyClauses.join(' AND ')}))`);
  }
  const selectExpr = summary ? SUMMARY_PROJECTION_SQL : 'data';
  const sql = `SELECT ${selectExpr} FROM post_runs WHERE ${conditions.join(' AND ')} ORDER BY started_at, id`;
  const result = params.length ? await db.query(sql, params) : await db.query(sql);
  return result.rows.map((row) => row.data);
}

export async function getScoredSession(db, id) {
  const result = await db.query(
    `SELECT data FROM post_runs WHERE id = $1 AND mode = 'test'`,
    [id],
  );
  return result.rows[0]?.data || null;
}

export async function listTrainingEntries(db, { strict: _strict = false } = {}) {
  const result = await db.query(
    `SELECT a.data
      FROM post_attempts a
       JOIN post_runs r ON r.id = a.run_id
      WHERE r.mode = 'training'
      ORDER BY r.started_at, r.id, a.position, a.id`,
  );
  return result.rows.map((row) => row.data);
}

const SCRUB_TABLES = new Set(['post_runs', 'post_attempts']);

async function batchUpdateJsonbData(client, table, updates) {
  if (!updates.length) return 0;
  if (!SCRUB_TABLES.has(table)) throw new Error(`Unsupported scrub table: ${table}`);
  await client.query(
    `UPDATE ${table} AS t
        SET data = u.data,
            updated_at = NOW()
       FROM UNNEST($1::text[], $2::jsonb[]) AS u(id, data)
      WHERE t.id = u.id`,
    [updates.map((u) => u.id), updates.map((u) => toPgJson(u.data))],
  );
  return updates.length;
}

/**
 * Scrub deleted Learn card content from stored sessions and training attempts
 * using an already-open transaction client.
 */
async function scrubLearnCardContentWithClient(client, { cardIds } = {}) {
  const uniqueIds = [...new Set((cardIds || []).filter((id) => typeof id === 'string' && id.length > 0))];
  if (!uniqueIds.length) return { sessionsUpdated: 0, attemptsUpdated: 0 };
  const cardIdSet = new Set(uniqueIds);
  const learnTypes = [...LEARN_DRILL_TYPES];

  const runRows = await client.query(
    `SELECT id, data
       FROM post_runs
      WHERE mode = 'test'
        AND jsonb_typeof(data->'tasks') = 'array'
        AND EXISTS (
          SELECT 1
            FROM jsonb_array_elements(data->'tasks') AS task
           WHERE jsonb_typeof(task) = 'object'
             AND COALESCE(task->>'type', task->>'drillType') = ANY($1::text[])
             AND jsonb_typeof(task->'questions') = 'array'
             AND EXISTS (
               SELECT 1
                 FROM jsonb_array_elements(task->'questions') AS q
                WHERE jsonb_typeof(q) = 'object'
                  AND jsonb_typeof(q->'cardId') = 'string'
                  AND q->>'cardId' = ANY($2::text[])
             )
        )
      FOR UPDATE`,
    [learnTypes, uniqueIds],
  );
  const runUpdates = [];
  for (const row of runRows.rows) {
    const result = scrubSessionTasks(row.data, (task) => scrubLearnCardRecord(task, cardIdSet));
    if (!result.changed) continue;
    runUpdates.push({ id: row.id, data: result.session });
  }
  const sessionsUpdated = await batchUpdateJsonbData(client, 'post_runs', runUpdates);

  const attemptRows = await client.query(
    `SELECT id, data
       FROM post_attempts
      WHERE drill_type = ANY($1::text[])
        AND jsonb_typeof(data->'questions') = 'array'
        AND EXISTS (
          SELECT 1
            FROM jsonb_array_elements(data->'questions') AS q
           WHERE jsonb_typeof(q) = 'object'
             AND jsonb_typeof(q->'cardId') = 'string'
             AND q->>'cardId' = ANY($2::text[])
        )
      FOR UPDATE`,
    [learnTypes, uniqueIds],
  );
  const attemptUpdates = [];
  for (const row of attemptRows.rows) {
    const result = scrubLearnCardRecord(row.data, cardIdSet);
    if (!result.changed) continue;
    attemptUpdates.push({ id: row.id, data: result.record });
  }
  const attemptsUpdated = await batchUpdateJsonbData(client, 'post_attempts', attemptUpdates);

  return { sessionsUpdated, attemptsUpdated };
}

export function scrubLearnCardContent(db, options) {
  return db.withTransaction((client) => scrubLearnCardContentWithClient(client, options));
}

/**
 * Scrub deleted custom Memory item content from stored sessions and training
 * attempts using an already-open transaction client.
 */
async function scrubMemoryItemContentWithClient(client, { memoryItemId } = {}) {
  if (typeof memoryItemId !== 'string' || !memoryItemId) {
    return { sessionsUpdated: 0, attemptsUpdated: 0 };
  }
  const memoryTypes = [...SCRUBBABLE_MEMORY_DRILL_TYPES];

  const runRows = await client.query(
    `SELECT id, data
       FROM post_runs
      WHERE mode = 'test'
        AND jsonb_typeof(data->'tasks') = 'array'
        AND EXISTS (
          SELECT 1
            FROM jsonb_array_elements(data->'tasks') AS task
           WHERE task->>'type' = ANY($1::text[])
             AND task->>'memoryItemId' = $2
        )
      FOR UPDATE`,
    [memoryTypes, memoryItemId],
  );
  const runUpdates = [];
  for (const row of runRows.rows) {
    const result = scrubSessionTasks(row.data, (task) => scrubMemoryItemRecord(task, memoryItemId));
    if (!result.changed) continue;
    runUpdates.push({ id: row.id, data: result.session });
  }
  const sessionsUpdated = await batchUpdateJsonbData(client, 'post_runs', runUpdates);

  const attemptRows = await client.query(
    `SELECT id, data
       FROM post_attempts
      WHERE drill_type = ANY($1::text[])
        AND data->>'memoryItemId' = $2
      FOR UPDATE`,
    [memoryTypes, memoryItemId],
  );
  const attemptUpdates = [];
  for (const row of attemptRows.rows) {
    const result = scrubMemoryItemRecord(row.data, memoryItemId);
    if (!result.changed) continue;
    attemptUpdates.push({ id: row.id, data: result.record });
  }
  const attemptsUpdated = await batchUpdateJsonbData(client, 'post_attempts', attemptUpdates);

  return { sessionsUpdated, attemptsUpdated };
}

export function scrubMemoryItemContent(db, options) {
  return db.withTransaction((client) => scrubMemoryItemContentWithClient(client, options));
}
