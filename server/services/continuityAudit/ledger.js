/** Store project and universe continuity records and resolve shot bindings in current plan order.
 *
 * Storage: `db-primary` (machine-local PostgreSQL, included in database backups).
 * Reference stills remain in the gallery's asset store. Neither ledger nor
 * bindings federate implicitly with the source project.
 *
 * Film entities belong to the work and its bindings to one saved draft version, keyed by the
 * screenplay's explicit shot IDs. A new version starts with a copy (see `snapshotDraft`).
 */

import { randomUUID } from 'node:crypto';
import { staleFilmDraft, withLiveContinuityScope } from './scopeLifecycle.js';
import { continuityCoverageGaps, continuityRangeIssues, resolveShotBindings } from '../../lib/continuity/continuityBindings.js';
import { query } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { filmScript, isFilmSceneHeading, stableFilmShotIds } from '../../lib/film/filmScript.js';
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

/** A Film work's continuity scope from its already-parsed shots, in script order. */
export function filmContinuityContext(work, draftId, scenes, stable = stableFilmShotIds(scenes)) {
  return {
    universeId: work.universeId ?? null,
    draftId,
    activeDraftId: work.activeDraftVersionId,
    shots: scenes.map(scene => ({
      sceneId: scene.sceneId,
      durationSeconds: scene.endSec - scene.startSec,
      stable: stable.has(scene.sceneId),
      // A provisional shot is neither rendered nor bindable, so it takes no part in scene coverage.
      sceneHeading: stable.has(scene.sceneId) && isFilmSceneHeading(scene.heading) ? scene.heading : null,
    })),
  };
}

/** A Film work's shots for one saved draft (the active one when `draftId` is absent). */
async function loadFilmContext(workId, draftId) {
  const { getWork, readDraftFile } = await import('../writersRoom/workManifest.js');
  const work = await getWork(workId);
  if (work.kind !== 'screenplay') throw missing('Film');
  const resolved = draftId ?? work.activeDraftVersionId;
  if (!resolved || !work.drafts?.some(draft => draft.id === resolved)) throw missing('Draft version');
  const { scenes } = filmScript(await readDraftFile(workId, resolved));
  return filmContinuityContext(work, resolved, scenes);
}

export async function loadContinuityScope({ kind, id, draftId }) {
  if (draftId !== undefined && kind !== 'film') throw invalid('Only a Film shot names a draft version');
  if (kind === 'universe') {
    const { getUniverse } = await import('../universeBuilder/crud.js');
    await getUniverse(id).catch(error => {
      if (error.code === 'NOT_FOUND') throw missing('Universe');
      throw error;
    });
    return { universeId: null, shots: [] };
  }
  if (kind === 'film') return loadFilmContext(id, draftId);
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

// Unversioned kinds store their bindings under draft ''.
const draftKey = context => context.draftId ?? '';

export async function readContinuityLedger(scope, { shotId, context } = {}) {
  context ??= await loadContinuityScope(scope);
  const { universeId, shots } = context;
  if (shotId) requireShot(shots, shotId);
  const shotIds = shots.map(shot => shot.sceneId);
  // One statement gives the authoring view a consistent snapshot across entity
  // edits and binding changes, including foreign-key cascades.
  const { rows } = await query(
    `SELECT e.id, e.scope_kind, e.scope_id, e.data, COALESCE((
        SELECT jsonb_agg(jsonb_build_object('entity_id', b.entity_id, 'shot_id', b.shot_id, 'data', b.data))
        FROM shot_continuity_bindings b
        WHERE b.project_kind = $1 AND b.project_id = $2 AND b.draft_id = $4 AND b.entity_id = e.id
      ), '[]'::jsonb) AS bindings
      FROM continuity_entities e
      WHERE (e.scope_kind = $1 AND e.scope_id = $2)
         OR (e.scope_kind = 'universe' AND e.scope_id = $3)
      ORDER BY e.data->>'name', e.id`,
    [scope.kind, scope.id, universeId, draftKey(context)],
  );
  const allBindings = rows.flatMap(row => row.bindings.map(bindingFromRow));
  const entities = rows.map(entityFromRow);
  // Only Film shots carry a scene heading; the other kinds report no coverage gaps.
  const shotScenes = shots.map(shot => (scope.kind === 'film' ? shot.sceneHeading : null));
  return continuityLedgerSchema.parse({
    entities,
    bindings: shotId ? resolveShotBindings(allBindings, shotIds, shotId) : allBindings,
    shotIds, shotScenes, universeId,
    draftId: context.draftId ?? null,
    rangeIssues: continuityRangeIssues(allBindings, shotIds),
    coverageGaps: continuityCoverageGaps({ entities, bindings: allBindings, shotIds, shotScenes }),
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

/**
 * Film binding edits take the work's write queue, so a draft save, version snapshot or switch
 * never interleaves with one. Only the active version is editable: earlier versions stay as
 * they were saved, and a provisional shot (no `[[SHOT]]` note) has no identity to bind to.
 */
async function withBindingScope(shot, write) {
  if (shot.kind !== 'film') return write(await loadContinuityScope(shot), shot);
  const { queueWorkWrite } = await import('../writersRoom/_shared.js');
  return queueWorkWrite(shot.id, async () => {
    const context = await loadContinuityScope(shot);
    if (context.draftId !== context.activeDraftId) throw staleFilmDraft();
    return write(context, { ...shot, draftId: context.draftId });
  });
}

function requireBindableShot(shots, shotId) {
  const index = requireShot(shots, shotId);
  if (shots[index].stable === false) {
    throw new ServerError('Give this shot its own [[SHOT <id> …]] note before binding continuity to it.', {
      status: 422, code: 'CONTINUITY_SHOT_PROVISIONAL',
    });
  }
  return index;
}

export function setContinuityBinding(shot, input) {
  return withBindingScope(shot, async ({ universeId, shots, draftId }, scope) => {
    const { kind, id, shotId, entityId } = scope;
    const start = requireBindableShot(shots, shotId);
    if (input.range.kind === 'through' && requireBindableShot(shots, input.range.shotId) < start) {
      throw invalid('The range must end at or after its starting shot');
    }
    const { durationSeconds, startSec, endSec } = shots[start];
    const duration = durationSeconds ?? (endSec > startSec ? endSec - startSec : null);
    if (input.fromSeconds !== null && duration != null && input.fromSeconds >= duration) {
      throw invalid('The transition must start within its shot');
    }
    checkReferenceImages(input.override?.referenceImages);
    const { rows: [row] } = await withLiveContinuityScope(scope, execute => execute(
      `INSERT INTO shot_continuity_bindings (project_kind, project_id, draft_id, shot_id, entity_id, data)
        SELECT $1, $2, $8, $3, id, $5 FROM continuity_entities
        WHERE id = $4 AND ((scope_kind = $1 AND scope_id = $2) OR (scope_kind = 'universe' AND scope_id = $6))
          AND ($7::boolean = FALSE OR data->>'type' = 'state_transition')
        ON CONFLICT (project_kind, project_id, draft_id, shot_id, entity_id) DO UPDATE SET data = EXCLUDED.data
        RETURNING *`,
      [kind, id, shotId, entityId, toPgJson(input), universeId, input.fromSeconds !== null, draftId ?? ''],
    ));
    if (!row) throw invalid('The entity must be in this ledger, and only state transitions can begin at a timestamp');
    return bindingFromRow(row);
  });
}

const deleteBinding = ({ kind, id, shotId, entityId }, draftId) => query(`DELETE FROM shot_continuity_bindings
  WHERE project_kind = $1 AND project_id = $2 AND draft_id = $5 AND shot_id = $3 AND entity_id = $4`,
[kind, id, shotId, entityId, draftId]);

export async function removeContinuityBinding(shot) {
  if (shot.kind !== 'film') await deleteBinding(shot, '');
  else await withBindingScope(shot, (_context, scoped) => deleteBinding(scoped, scoped.draftId));
}
