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
import { failedAttemptPatch, isPublishedOnDisk } from './lastGoodResult.js';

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
 * records on boot without launching any new work (the GLB render, rig and retarget
 * are user-triggered only — AGENTS.md no-cold-bootstrap policy). A stage whose
 * earlier result is still on disk goes back to `ready` with the interruption in
 * `error`; only a stage that never published reads `failed` (#23656). The same rule
 * restores records an older build stored as `failed` over a published artifact, so
 * no migration is needed. A rig/retarget sub-record is settled independently of the
 * top-level status, so a `ready` mesh keeps its mesh fields.
 */
export async function recoverInterruptedModels() {
  const result = await query(
    `SELECT data FROM image_to_3d_models WHERE deleted = FALSE AND (status = 'generating'
       OR (status = 'failed' AND data->>'assetPath' IS NOT NULL)
       OR data->'rig'->>'status' IN ('rigging', 'failed')
       OR data->'retarget'->>'status' IN ('retargeting', 'failed'))`,
  );
  let recovered = 0;
  for (const row of result.rows) {
    const current = rowToModel(row);
    // Disk checks stay out of the (synchronous) row mutator.
    const [meshOnDisk, rigOnDisk, retargetOnDisk] = await Promise.all([
      isPublishedOnDisk(current.assetPath),
      isPublishedOnDisk(current.rig?.assetPath),
      isPublishedOnDisk(current.retarget?.assetPath),
    ]);
    await mutateModel(current.id, (fresh) => {
      const now = new Date().toISOString();
      let next = fresh;
      let changed = false;
      const meshPublished = meshOnDisk && Boolean(fresh.assetPath);
      if (fresh.status === 'generating') {
        const message = 'Render was interrupted by a server restart. Generate again to retry.';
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
        next = { ...next, ...failedAttemptPatch(meshPublished, { error: message, generationOperationId: null }), runs };
        changed = true;
      } else if (fresh.status === 'failed' && meshPublished) {
        next = { ...next, status: 'ready' };
        changed = true;
      }
      if (fresh.rig?.status === 'rigging') {
        next = { ...next, rig: { ...fresh.rig, ...failedAttemptPatch(rigOnDisk && Boolean(fresh.rig.rigId), { error: 'Rigging was interrupted by a server restart. Rig again to retry.', completedAt: now }) } };
        changed = true;
      } else if (fresh.rig?.status === 'failed' && rigOnDisk && fresh.rig.rigId) {
        next = { ...next, rig: { ...fresh.rig, status: 'ready' } };
        changed = true;
      }
      if (fresh.retarget?.status === 'retargeting') {
        next = { ...next, retarget: { ...fresh.retarget, ...failedAttemptPatch(retargetOnDisk && Boolean(fresh.retarget.retargetId), { error: 'Animation retarget was interrupted by a server restart. Retarget again to retry.', completedAt: now }) } };
        changed = true;
      } else if (fresh.retarget?.status === 'failed' && retargetOnDisk && fresh.retarget.retargetId) {
        next = { ...next, retarget: { ...fresh.retarget, status: 'ready' } };
        changed = true;
      }
      if (!changed) return null;
      recovered += 1;
      return next;
    });
  }
  return { recovered };
}
