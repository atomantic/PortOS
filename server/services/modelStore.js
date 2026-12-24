/**
 * Shared PostgreSQL JSON-row store for 3D model and World Project records.
 *
 * Each row keeps the full record in `data` JSONB, with name/status/timestamps/deleted
 * mirrored as columns for list queries and audit triggers. The domain db modules
 * build one store each and keep only what really differs (record defaults, recovery).
 */

import { query, withTransaction } from '../lib/db.js';
import { ServerError } from '../lib/errorHandler.js';
import { toPgJson } from '../lib/pgJson.js';
import { modelLifecycleEvents } from './modelLifecycleEvents.js';

// `table` is interpolated into SQL, so it must come from this fixed list.
const ALLOWED_TABLES = new Set(['threejs_models', 'image_to_3d_models', 'blender_models', 'world_projects']);

export const rowToModel = (row) => row?.data ?? null;

const MAX_RUNS = 30;

/** A record keeps its newest runs only. */
export const trimRuns = (runs) => runs.slice(-MAX_RUNS);

/** `runs` with the run for `operationId` patched, trimmed to the newest `MAX_RUNS`. */
export function updateRun(runs, operationId, patch) {
  return trimRuns((Array.isArray(runs) ? runs : []).map((run) => (
    run.operationId === operationId ? { ...run, ...patch } : run
  )));
}

/**
 * The fields a failed or interrupted attempt writes onto its stage. `attempt` holds
 * what describes the attempt (error, reason, timing) and is always applied;
 * `failureOnly` holds fields that would otherwise overwrite the published artifact's
 * own description (a retarget's clip and mode) and applies only when nothing was
 * published, so the published fields (`assetPath`, `rigId`, clip file, metrics)
 * survive untouched.
 */
export function failedAttemptPatch(published, attempt, failureOnly = {}) {
  return published
    ? { status: 'ready', ...attempt }
    : { status: 'failed', ...attempt, ...failureOnly };
}

const SQL_KEY = /^[A-Za-z][A-Za-z0-9]*$/;
const checkKey = (key) => {
  if (!SQL_KEY.test(key)) throw new Error(`Invalid summary key: ${key}`);
  return key;
};

/**
 * SQL expression projecting `data` down to a list-row summary, so the heavy JSONB leaves
 * (specs, build histories, runs) never leave PostgreSQL. `keys` copy top-level fields,
 * `nested` copies leaf fields of an object field (`{ rig: ['status'] }`), `flags` map a
 * boolean name to the field whose presence it reports (`{ hasSpec: 'spec' }`). Keys are
 * interpolated, so they must come from code and are checked against `SQL_KEY`.
 * Absent fields are stripped, so a summary row reads like the full record minus the bulk.
 */
export function buildSummarySql({ keys = [], nested = {}, flags = {} }) {
  const parts = [`'id', id`, `'name', name`, `'status', status`, ...keys.map((key) => `'${checkKey(key)}', data->'${key}'`)];
  for (const [field, leaves] of Object.entries(nested)) {
    checkKey(field);
    const picked = leaves.map((leaf) => `'${checkKey(leaf)}', data->'${field}'->'${leaf}'`);
    parts.push(`'${field}', CASE WHEN jsonb_typeof(data->'${field}') = 'object' THEN jsonb_build_object(${picked.join(', ')}) END`);
  }
  for (const [flag, field] of Object.entries(flags)) {
    checkKey(flag);
    checkKey(field);
    parts.push(`'${flag}', (data->'${field}' IS NOT NULL AND jsonb_typeof(data->'${field}') <> 'null')`);
  }
  return `jsonb_strip_nulls(jsonb_build_object(${parts.join(', ')}))`;
}

export function createJsonRowStore({ table, label, changedEvent, emitter = modelLifecycleEvents, deriveStatus, orderBy = 'updated_at DESC', summary }) {
  if (!ALLOWED_TABLES.has(table)) throw new Error(`Unknown model table: ${table}`);
  const projection = summary ? buildSummarySql(summary) : null;
  // `summary: true` is only valid for a store that declared a projection.
  const selectColumn = (wantSummary) => {
    if (!wantSummary) return 'data';
    if (!projection) throw new Error(`${label} has no summary projection`);
    return `${projection} AS data`;
  };

  async function persist(exec, model) {
    await exec(
      `INSERT INTO ${table} (id, name, status, data, created_at, updated_at, deleted, deleted_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         status = EXCLUDED.status,
         data = EXCLUDED.data,
         updated_at = EXCLUDED.updated_at,
         deleted = EXCLUDED.deleted,
         deleted_at = EXCLUDED.deleted_at`,
      [
        model.id,
        model.name,
        model.status,
        toPgJson(model),
        model.createdAt,
        model.updatedAt,
        model.deleted === true,
        model.deletedAt || null,
      ],
    );
    return model;
  }

  /** `summary: true` returns the declared projection (`rowToModel` reads it as `data`). */
  async function listModels({ includeDeleted = false, summary: wantSummary = false } = {}) {
    const column = selectColumn(wantSummary);
    const result = includeDeleted
      ? await query(`SELECT ${column} FROM ${table} ORDER BY ${orderBy}`)
      : await query(`SELECT ${column} FROM ${table} WHERE deleted = FALSE ORDER BY ${orderBy}`);
    return result.rows.map(rowToModel);
  }

  /** One live page (`LIMIT`/`OFFSET` in SQL) plus the live total. */
  async function listModelsPage({ limit, offset, summary: wantSummary = false }) {
    const [page, count] = await Promise.all([
      query(`SELECT ${selectColumn(wantSummary)} FROM ${table} WHERE deleted = FALSE ORDER BY ${orderBy} LIMIT $1 OFFSET $2`, [limit, offset]),
      query(`SELECT COUNT(*)::int AS total FROM ${table} WHERE deleted = FALSE`),
    ]);
    return { items: page.rows.map(rowToModel), total: count.rows[0].total };
  }

  async function getModel(id, { includeDeleted = false } = {}) {
    const result = await query(`SELECT data FROM ${table} WHERE id = $1`, [id]);
    const model = rowToModel(result.rows[0]);
    if (!model || (!includeDeleted && model.deleted)) return null;
    return model;
  }

  /** Persist a freshly built record and announce it. */
  async function insertRecord(record) {
    await persist(query, record);
    emitter.emit(changedEvent, { id: record.id });
    return record;
  }

  async function mutateModel(id, mutate, { includeDeleted = false } = {}) {
    let changed = false;
    const model = await withTransaction(async (client) => {
      const result = await client.query(`SELECT data FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
      const current = rowToModel(result.rows[0]);
      if (!current || (!includeDeleted && current.deleted)) {
        throw new ServerError(`${label} not found`, { status: 404, code: 'NOT_FOUND' });
      }
      // A caller can include related rows in the same transaction.
      const next = await mutate(current, client);
      if (!next) return current;
      if (deriveStatus) next.status = deriveStatus(next);
      next.updatedAt = new Date().toISOString();
      await persist(client.query.bind(client), next);
      changed = true;
      return next;
    });
    // Notify only after COMMIT: a listener can immediately read the persisted row.
    if (changed) emitter.emit(changedEvent, { id });
    return model;
  }

  async function deleteModel(id) {
    const now = new Date().toISOString();
    await mutateModel(id, (current) => ({
      ...current,
      status: current.status === 'generating' ? 'canceled' : current.status,
      deleted: true,
      deletedAt: now,
    }));
    return { ok: true };
  }

  return { listModels, listModelsPage, getModel, insertRecord, mutateModel, deleteModel };
}
