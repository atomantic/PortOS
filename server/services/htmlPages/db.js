/**
 * PostgreSQL store for HTML Pages bench runs: one model's generated pages for the fixed creative brief, kept as a reference gallery.
 *
 * The full record, generated HTML included, lives in data JSONB (a run is at most five pages of bounded size). Status/timestamps/deleted are mirrored columns for list queries and audit triggers.
 *
 * Storage: `db-primary` — machine-local, not federated: a run describes what one local model produced on this hardware, the same stance as capability-test results. Soft-delete columns let federation be added without a record-shape migration.
 */

import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { toPgJson } from '../../lib/pgJson.js';
import { modelLifecycleEvents } from '../modelLifecycleEvents.js';
import { summarizeRun } from './summarizeRun.js';

const rowToRun = (row) => row?.data ?? null;

async function persist(exec, run) {
  const summary = summarizeRun(run);
  await exec(
    `INSERT INTO html_page_runs (id, backend, model_id, status, data, summary, created_at, updated_at, deleted, deleted_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10)
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status,
       data = EXCLUDED.data,
       summary = EXCLUDED.summary,
       updated_at = EXCLUDED.updated_at,
       deleted = EXCLUDED.deleted,
       deleted_at = EXCLUDED.deleted_at`,
    [run.id, run.backend, run.modelId, run.status, toPgJson(run), toPgJson(summary), run.createdAt, run.updatedAt, run.deleted === true, run.deletedAt || null],
  );
  return run;
}

/** Newest first. Reads the lightweight `summary` projection without detoasting `data`, falling back to `data` only for legacy rows where `summary` is NULL. */
export async function listRuns() {
  const result = await query(
    'SELECT summary, CASE WHEN summary IS NULL THEN data END AS legacy_data FROM html_page_runs WHERE deleted = FALSE ORDER BY created_at DESC',
  );
  return result.rows.map((row) => row.summary ?? (row.legacy_data ? summarizeRun(row.legacy_data) : null)).filter(Boolean);
}

export async function getRun(id, { includeDeleted = false } = {}) {
  const result = await query('SELECT data FROM html_page_runs WHERE id = $1', [id]);
  const run = rowToRun(result.rows[0]);
  if (!run || (!includeDeleted && run.deleted)) return null;
  return run;
}

export async function createRun({ backend, modelId, route = null, pageCount, themes, planPrompts = null, prompts = null, storyChallenge = null, storyTask = null, allowTools = false, toolAccess = 'restricted' }) {
  const now = new Date().toISOString();
  const run = {
    id: `htmlpages-${randomUUID()}`,
    schemaVersion: 1,
    backend,
    modelId,
    // A provider route ({ providerId, providerName, model, effort }) when `backend` is 'provider'; null for a local model.
    route,
    pageCount,
    // The person's brief for each page and the planning request each one sends. Each page records the page prompt it sent, which carries the model's plan. `prompts` holds pre-plan legacy requests or the fixed story challenge render text.
    themes,
    planPrompts,
    ...(prompts ? { prompts } : {}),
    ...(storyChallenge ? { storyChallenge } : {}),
    // A custom benchmark task's id, mode, length and labels, copied when the run starts.
    ...(storyTask ? { storyTask } : {}),
    // `allowTools` is the stored choice. `toolAccess` is what this run actually used: full, restricted, or forced (OpenCode MTPLX).
    allowTools: allowTools === true,
    toolAccess,
    status: 'queued',
    // Pages finished so far; `pages` fills in as each one returns.
    progress: { done: 0, total: pageCount },
    pages: [],
    detail: null,
    timings: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
    deleted: false,
    deletedAt: null,
  };
  await persist(query, run);
  modelLifecycleEvents.emit('html-page-run:changed', { id: run.id });
  return run;
}

/** Read-modify-write under a row lock. `mutate` returns the next record, or a falsy value for "no change". */
export async function mutateRun(id, mutate, { includeDeleted = false } = {}) {
  let changed = false;
  const run = await withTransaction(async (client) => {
    const result = await client.query('SELECT data FROM html_page_runs WHERE id = $1 FOR UPDATE', [id]);
    const current = rowToRun(result.rows[0]);
    if (!current || (!includeDeleted && current.deleted)) {
      throw new ServerError('HTML pages run not found', { status: 404, code: 'NOT_FOUND' });
    }
    const next = mutate(current);
    if (!next) return current;
    next.updatedAt = new Date().toISOString();
    await persist(client.query.bind(client), next);
    changed = true;
    return next;
  });
  // After COMMIT, so a listener can immediately read the persisted row.
  if (changed) modelLifecycleEvents.emit('html-page-run:changed', { id });
  return run;
}

export async function deleteRun(id) {
  const now = new Date().toISOString();
  const run = await mutateRun(id, (current) => ({ ...current, deleted: true, deletedAt: now }));
  return { id: run.id, deleted: true };
}
