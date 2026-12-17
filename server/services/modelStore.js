/**
 * Shared PostgreSQL JSON-row store for 3D model records.
 *
 * Each row keeps the full record in `data` JSONB, with name/status/timestamps/deleted
 * mirrored as columns for list queries and audit triggers. The two domain db modules
 * build one store each and keep only what really differs (record defaults, recovery).
 */

import { query, withTransaction } from '../lib/db.js';
import { ServerError } from '../lib/errorHandler.js';
import { toPgJson } from '../lib/pgJson.js';
import { modelLifecycleEvents } from './modelLifecycleEvents.js';

// `table` is interpolated into SQL, so it must come from this fixed list.
const ALLOWED_TABLES = new Set(['threejs_models', 'image_to_3d_models', 'blender_models']);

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

export function createJsonRowStore({ table, label, changedEvent, emitter = modelLifecycleEvents, deriveStatus, orderBy = 'updated_at DESC' }) {
  if (!ALLOWED_TABLES.has(table)) throw new Error(`Unknown model table: ${table}`);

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

  async function listModels({ includeDeleted = false } = {}) {
    const result = includeDeleted
      ? await query(`SELECT data FROM ${table} ORDER BY ${orderBy}`)
      : await query(`SELECT data FROM ${table} WHERE deleted = FALSE ORDER BY ${orderBy}`);
    return result.rows.map(rowToModel);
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
      const next = mutate(current);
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

  return { listModels, getModel, insertRecord, mutateModel, deleteModel };
}
