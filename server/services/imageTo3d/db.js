/**
 * PostgreSQL store for image-to-3D model records (issue #2952).
 *
 * The full record lives in `data` JSONB; name/status/timestamps/deleted are
 * mirrored columns for list queries and audit triggers. Mirrors the shape of
 * `server/services/threejsModels/db.js` — the two are sibling media records
 * (procedural JS source vs. a neural GLB mesh). The binary GLB itself stays on
 * disk (data/image-to-3d/<id>/model.glb) and is referenced by path.
 */

import { randomUUID } from 'crypto';
import { query } from '../../lib/db.js';
import { createJsonRowStore, rowToModel } from '../modelStore.js';

const store = createJsonRowStore({ table: 'image_to_3d_models', label: 'Image-to-3D model', changedEvent: 'image-to-3d:changed' });
export const { listModels, getModel, mutateModel, deleteModel } = store;

/** One live page (newest first, `LIMIT`/`OFFSET` in SQL) plus the live total. */
export async function listModelsPage({ limit, offset }) {
  const [page, count] = await Promise.all([
    query('SELECT data FROM image_to_3d_models WHERE deleted = FALSE ORDER BY updated_at DESC, id ASC LIMIT $1 OFFSET $2', [limit, offset]),
    query('SELECT COUNT(*)::int AS total FROM image_to_3d_models WHERE deleted = FALSE'),
  ]);
  return { items: page.rows.map(rowToModel), total: count.rows[0].total };
}

export async function listGeneratingModelSummaries() {
  const result = await query(
    "SELECT id, name FROM image_to_3d_models WHERE deleted = FALSE AND status = 'generating' ORDER BY updated_at DESC",
  );
  return result.rows;
}

export async function createModel(input) {
  const now = new Date().toISOString();
  const model = {
    id: `image3d-${randomUUID()}`,
    schemaVersion: 1,
    name: input.name,
    target: input.target,
    sourceImage: {
      filename: input.filename,
      path: `/data/images/${encodeURIComponent(input.filename)}`,
    },
    status: 'draft',
    assetPath: null,
    // The published auto-skin artifact for this mesh, or `null` when it has never been
    // rigged (`services/rigging/autoSkin.js` owns the shape). The whole record lives in
    // the `data` JSONB column, so this needs no table change — but every install that
    // predates rigging has records with the key ABSENT, so readers must treat absent and
    // `null` the same and never assume the field exists.
    rig: null,
    // The stored AR Quick Look export's served path, or `null` when the model has
    // never been exported for AR (#5756). Same absent-vs-null contract as `rig`:
    // every record created before this feature has the key MISSING, so read it as
    // `record.usdzPath` truthiness and never assume it exists.
    usdzPath: null,
    error: null,
    generationOperationId: null,
    runs: [],
    createdAt: now,
    updatedAt: now,
    generatedAt: null,
    deleted: false,
    deletedAt: null,
  };
  return store.insertRecord(model);
}

/**
 * A render/rig/retarget child cannot survive the PortOS process. Mark interrupted
 * records failed-retryable on boot without launching any new work (the GLB render,
 * rig and retarget are user-triggered only — AGENTS.md no-cold-bootstrap policy).
 * A rig/retarget sub-record is failed independently of the top-level status, so a
 * `ready` mesh keeps its mesh fields and only its stuck rig/retarget flips.
 */
export async function recoverInterruptedModels() {
  const result = await query(
    `SELECT data FROM image_to_3d_models WHERE deleted = FALSE AND (status = 'generating'
       OR data->'rig'->>'status' = 'rigging' OR data->'retarget'->>'status' = 'retargeting')`,
  );
  let recovered = 0;
  for (const row of result.rows) {
    const current = rowToModel(row);
    await mutateModel(current.id, (fresh) => {
      const now = new Date().toISOString();
      let next = fresh;
      let changed = false;
      if (fresh.status === 'generating') {
        const runs = Array.isArray(fresh.runs) ? [...fresh.runs] : [];
        const activeIndex = runs.findLastIndex((run) => run.status === 'running');
        if (activeIndex !== -1) {
          runs[activeIndex] = {
            ...runs[activeIndex],
            status: 'failed',
            error: 'Render was interrupted by a server restart',
            completedAt: now,
          };
        }
        next = {
          ...next,
          status: 'failed',
          error: 'Render was interrupted by a server restart. Generate again to retry.',
          generationOperationId: null,
          runs,
        };
        changed = true;
      }
      if (fresh.rig?.status === 'rigging') {
        next = { ...next, rig: { ...fresh.rig, status: 'failed', error: 'Rigging was interrupted by a server restart. Rig again to retry.', completedAt: now } };
        changed = true;
      }
      if (fresh.retarget?.status === 'retargeting') {
        next = { ...next, retarget: { ...fresh.retarget, status: 'failed', error: 'Animation retarget was interrupted by a server restart. Retarget again to retry.', completedAt: now } };
        changed = true;
      }
      if (!changed) return null;
      recovered += 1;
      return next;
    });
  }
  return { recovered };
}
