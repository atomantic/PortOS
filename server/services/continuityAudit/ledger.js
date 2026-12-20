/** Store project and universe continuity records and resolve shot bindings in current plan order.
 *
 * Storage: `db-primary` (machine-local PostgreSQL, included in database backups).
 * Reference stills remain in the gallery's asset store. Neither ledger nor
 * bindings federate implicitly with the source project.
 */

import { randomUUID } from 'node:crypto';
import { withLiveContinuityScope } from './scopeLifecycle.js';
import { resolveShotBindings } from '../../lib/continuity/continuityBindings.js';
import { query } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { toPgJson } from '../../lib/pgJson.js';
import { resolveGalleryImage } from '../../lib/pathSafety.js';
import { continuityBindingSchema, continuityEntitySchema, continuityLedgerSchema } from '../../lib/continuityValidation.js';

const missing = (name) => new ServerError(`${name} not found`, { status: 404, code: 'NOT_FOUND' });
const invalid = (message) => new ServerError(message, { status: 400, code: 'VALIDATION_ERROR' });

export function projectContinuityContext(kind, project) {
  const scenes = kind === 'music-video' ? project.scenes : project.treatment?.scenes;
  const shots = [...(scenes ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (kind === 'music-video') return { universeId: project.concept?.universeId ?? null, shots };
  const universeId = project.videoDraft?.sources?.find(source => source.kind === 'universe')?.id
    ?? project.directive?.constraints?.universeId ?? null;
  return { universeId, shots };
}

export async function loadContinuityScope({ kind, id }) {
  if (kind === 'universe') {
    const { getUniverse } = await import('../universeBuilder/crud.js');
    await getUniverse(id).catch(error => {
      if (error.code === 'NOT_FOUND') throw missing('Universe');
      throw error;
    });
    return { universeId: null, shots: [] };
  }
  const project = kind === 'music-video'
    ? await (await import('../musicVideo/projects/projects.js')).getStoredProjectRecord(id)
    : await (await import('../creativeDirector/local.js')).getProject(id);
  if (!project) throw missing('Project');
  return projectContinuityContext(kind, project);
}

export function requireShot(shots, shotId) {
  const index = shots.findIndex(shot => shot.sceneId === shotId);
  if (index < 0) throw missing('Shot');
  return index;
}

function checkReferenceImages(filenames = []) {
  if (filenames.some(filename => !resolveGalleryImage(filename))) {
    throw invalid('A reference still is missing from the image gallery');
  }
}

const entityFromRow = (row) => continuityEntitySchema.parse({
  ...row.data,
  id: row.id,
  scope: { kind: row.scope_kind, id: row.scope_id },
});

const bindingFromRow = (row) => continuityBindingSchema.parse({
  ...row.data, entityId: row.entity_id, shotId: row.shot_id,
});

export async function readContinuityLedger(scope, { shotId, context } = {}) {
  const { universeId, shots } = context ?? await loadContinuityScope(scope);
  if (shotId) requireShot(shots, shotId);
  const shotIds = shots.map(shot => shot.sceneId);
  // One statement gives the authoring view a consistent snapshot across entity
  // edits and binding changes, including foreign-key cascades.
  const { rows } = await query(
    `SELECT e.id, e.scope_kind, e.scope_id, e.data, COALESCE((
        SELECT jsonb_agg(jsonb_build_object('entity_id', b.entity_id, 'shot_id', b.shot_id, 'data', b.data))
        FROM shot_continuity_bindings b
        WHERE b.project_kind = $1 AND b.project_id = $2 AND b.entity_id = e.id
      ), '[]'::jsonb) AS bindings
      FROM continuity_entities e
      WHERE (e.scope_kind = $1 AND e.scope_id = $2)
         OR (e.scope_kind = 'universe' AND e.scope_id = $3)
      ORDER BY e.data->>'name', e.id`,
    [scope.kind, scope.id, universeId],
  );
  const allBindings = rows.flatMap(row => row.bindings.map(bindingFromRow));
  return continuityLedgerSchema.parse({
    entities: rows.map(entityFromRow),
    bindings: shotId ? resolveShotBindings(allBindings, shotIds, shotId) : allBindings,
    shotIds, universeId,
  });
}

export async function createContinuityEntity(scope, input) {
  await loadContinuityScope(scope);
  checkReferenceImages(input.referenceImages);
  const { rows: [row] } = await withLiveContinuityScope(scope, execute => execute(
    'INSERT INTO continuity_entities (id, scope_kind, scope_id, data) VALUES ($1, $2, $3, $4) RETURNING *',
    [randomUUID(), scope.kind, scope.id, toPgJson(input)],
  ));
  console.log('🎬 Created continuity entity');
  return entityFromRow(row);
}

export async function updateContinuityEntity({ kind, id, entityId }, input) {
  await loadContinuityScope({ kind, id });
  checkReferenceImages(input.referenceImages);
  const { rows: [row] } = await query(
    'UPDATE continuity_entities SET data = $4 WHERE scope_kind = $1 AND scope_id = $2 AND id = $3 RETURNING *',
    [kind, id, entityId, toPgJson(input)],
  );
  if (!row) throw missing('Continuity entity');
  console.log('🎬 Updated continuity entity');
  return entityFromRow(row);
}

export async function deleteContinuityEntity({ kind, id, entityId }) {
  const { rowCount } = await query(
    'DELETE FROM continuity_entities WHERE scope_kind = $1 AND scope_id = $2 AND id = $3',
    [kind, id, entityId],
  );
  if (!rowCount) throw missing('Continuity entity');
  console.log('🎬 Deleted continuity entity');
}

export async function setContinuityBinding({ kind, id, shotId, entityId }, input) {
  const { universeId, shots } = await loadContinuityScope({ kind, id });
  const start = requireShot(shots, shotId);
  if (input.range.kind === 'through' && requireShot(shots, input.range.shotId) < start) {
    throw invalid('The range must end at or after its starting shot');
  }
  const { durationSeconds, startSec, endSec } = shots[start];
  const duration = durationSeconds ?? (endSec > startSec ? endSec - startSec : null);
  if (input.fromSeconds !== null && duration != null && input.fromSeconds >= duration) {
    throw invalid('The transition must start within its shot');
  }
  checkReferenceImages(input.override?.referenceImages);
  const { rows: [row] } = await withLiveContinuityScope({ kind, id }, execute => execute(
    `INSERT INTO shot_continuity_bindings (project_kind, project_id, shot_id, entity_id, data)
      SELECT $1, $2, $3, id, $5 FROM continuity_entities
      WHERE id = $4 AND ((scope_kind = $1 AND scope_id = $2) OR (scope_kind = 'universe' AND scope_id = $6))
        AND ($7::boolean = FALSE OR data->>'type' = 'state_transition')
      ON CONFLICT (project_kind, project_id, shot_id, entity_id) DO UPDATE SET data = EXCLUDED.data
      RETURNING *`,
    [kind, id, shotId, entityId, toPgJson(input), universeId, input.fromSeconds !== null],
  ));
  if (!row) throw invalid('The entity must be in this ledger, and only state transitions can begin at a timestamp');
  return bindingFromRow(row);
}

export async function removeContinuityBinding({ kind, id, shotId, entityId }) {
  await query('DELETE FROM shot_continuity_bindings WHERE project_kind = $1 AND project_id = $2 AND shot_id = $3 AND entity_id = $4',
    [kind, id, shotId, entityId]);
}
