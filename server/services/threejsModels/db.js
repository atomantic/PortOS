/**
 * PostgreSQL store for Three.js procedural-model workspaces.
 *
 * The full record lives in data JSONB. Name/status/timestamps/deleted are
 * mirrored columns for list queries and audit triggers.
 *
 * Storage: `db-primary` — machine-local, not federated yet; soft-delete columns let
 * federation be added without a record-shape migration. Image bytes stay in `data/images/`
 * and Three.js source is derived from the stored spec, never persisted separately.
 */

import { randomUUID } from 'node:crypto';
import { query } from '../../lib/db.js';
import { GENERAL_FAMILY_ID } from '../../lib/threejs/threejsModelFamilies.js';
import { createJsonRowStore, failedAttemptPatch, rowToModel } from '../modelStore.js';

const store = createJsonRowStore({
  table: 'threejs_models',
  label: 'Three.js model',
  changedEvent: 'threejs-model:changed',
  // What the library cards and the Blender film picker read; `hasSpec` stands in for the spec itself.
  summary: { keys: ['sourceImage', 'providerId', 'model', 'family', 'createdAt', 'updatedAt', 'error'], flags: { hasSpec: 'spec' } },
});
export const { listModels, getModel, mutateModel, deleteModel } = store;

export async function createModel(input) {
  const now = new Date().toISOString();
  const model = {
    id: `threejs-${randomUUID()}`,
    schemaVersion: 1,
    name: input.name,
    sourceImage: {
      filename: input.filename,
      path: `/data/images/${encodeURIComponent(input.filename)}`,
    },
    // Extra views of the subject ({filename, role, label}); additive — an older
    // record reads back undefined, which every consumer treats as none.
    referenceImages: Array.isArray(input.referenceImages) ? input.referenceImages : [],
    prompt: input.prompt || '',
    providerId: input.providerId,
    model: input.model || null,
    // Reasoning-effort override for effort-capable providers. Additive JSON
    // field — records written before this shipped simply read back `undefined`,
    // which every consumer treats the same as "no override".
    effort: input.effort || null,
    // Subject-family checklist to narrow generation with. Additive JSON field
    // with the same contract as `effort`: a record written before this shipped
    // reads back `undefined`, which every consumer treats as `general` — the
    // no-checklist default that leaves the prompt unchanged.
    family: input.family || GENERAL_FAMILY_ID,
    status: 'draft',
    spec: null,
    // Assembly-coverage findings for `spec`, written alongside it by
    // `evaluateThreejsPartCoverage`. Records written before this field existed
    // read back as undefined; every consumer treats that as "not evaluated".
    coverage: null,
    // Cross-section findings for `spec`, written alongside it by
    // `evaluateThreejsFlatness`. Same additive-field contract as `coverage`:
    // an older record reads back undefined, which every consumer treats as
    // "not evaluated" rather than "passed".
    flatness: null,
    // Cross-part penetration findings for `spec`, written alongside it by
    // `evaluateThreejsPenetration`. Same additive-field contract as `coverage`
    // and `flatness`: an older record reads back undefined, which every consumer
    // treats as "not evaluated" rather than "no parts interpenetrate".
    penetration: null,
    // Rig-readiness report for `spec`, written alongside it by
    // `evaluateThreejsRigReadiness`. Same additive-field contract as `coverage`
    // and `flatness`: a record written before this shipped reads back undefined,
    // which every consumer renders as an unevaluated STATIC assembly — never as
    // "articulation-ready".
    rig: null,
    // Clip inventory AND playback findings for `spec.animation`, written
    // alongside it by `summarizeThreejsAnimation`. Same additive-field contract
    // as `coverage` and `rig`: a record written before clips shipped reads back
    // undefined, which every consumer renders as an unevaluated STATIC assembly
    // with nothing to play — never as "no clips were declared". A record written
    // before the playback gate shipped carries no `findings` key, which
    // contributes no refinement feedback rather than reading as a clean pass.
    animation: null,
    // Material-plausibility findings for `spec`, written alongside it by
    // `evaluateThreejsMaterialPlausibility`. Same additive-field contract as
    // `coverage` and `flatness`: an older record reads back undefined, which
    // every consumer treats as "not evaluated" rather than "plausible".
    materialPlausibility: null,
    // Physical-conformance findings for `spec`, written alongside it by
    // `evaluateThreejsPhysicalAudit`. Same additive-field contract: an older
    // record reads back undefined, which every consumer treats as "not evaluated".
    physicalAudit: null,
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
 * A provider child cannot survive the PortOS process. Mark interrupted records
 * retryable on boot without launching any new AI work.
 */
export async function recoverInterruptedModels() {
  const result = await query(
    `SELECT data FROM threejs_models WHERE deleted = FALSE AND (status = 'generating'
       OR (status = 'failed' AND data->'spec' IS NOT NULL AND data->'spec' != 'null'::jsonb))`,
  );
  let recovered = 0;
  for (const row of result.rows) {
    const current = rowToModel(row);
    await mutateModel(current.id, (fresh) => {
      const repair = fresh.status === 'failed' && Boolean(fresh.spec);
      if (fresh.status !== 'generating' && !repair) return null;
      recovered += 1;
      if (repair) return { ...fresh, status: 'ready' };
      const runs = Array.isArray(fresh.runs) ? [...fresh.runs] : [];
      const activeIndex = runs.findLastIndex((run) => run.status === 'running');
      if (activeIndex !== -1) {
        runs[activeIndex] = {
          ...runs[activeIndex],
          status: 'failed',
          error: 'Generation was interrupted by a server restart',
          completedAt: new Date().toISOString(),
        };
      }
      return {
        ...fresh,
        ...failedAttemptPatch(Boolean(fresh.spec), {
          error: 'Generation was interrupted by a server restart. Generate again to retry.',
          generationOperationId: null,
        }),
        runs,
      };
    });
  }
  return { recovered };
}
