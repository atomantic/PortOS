/**
 * Creative Director — project state CRUD (backend dispatcher).
 *
 * Historically this module was the file-backed store directly. As of Phase 3
 * (#997) Creative Director projects live in PostgreSQL (creative_director_projects),
 * and this module became a thin dispatcher — mirroring memoryBackend.js — so
 * the 8 import sites and every test mock that targets `./local.js` keep working
 * unchanged.
 *
 * Backend selection (same posture as the memory backend):
 *   - PostgreSQL (projectsDB.js) for normal installs.
 *   - File (projectsFile.js) only via MEMORY_BACKEND=file (escape hatch) or
 *     isTestRunner() (NODE_ENV=test OR VITEST) — both UNSUPPORTED for
 *     production. Tests boot without a DB, so they exercise the file backend
 *     and need no Postgres. A suite that simulates production must clear
 *     VITEST; Vitest sets it in every worker.
 *
 * The first PG init runs a one-time, marker-gated import of any legacy
 * data/creative-director-projects.json rows into the table (see
 * server/scripts/migrateCreativeDirectorToDB.js), so the boot recovery scan — the first
 * caller — sees migrated projects.
 *
 * `trimRuns` is re-exported from projectsLogic.js for the migration + any caller
 * that imported it from here historically.
 */

import { createRecordStoreBackendSelector } from '../../lib/pgFileFacade.js';
import { emitRecordUpdated, emitRecordDeleted, emitRecordInvalidated, autoSubscribeRecordToAllPeers } from '../sharing/recordEvents.js';
import { resolveIngredientsByIds, linkIngredientsToCreativeDirector } from '../catalog/catalogDB.js';
import { buildCastFromIngredients } from './catalogSeed.js';
import { loadLateBoundService } from '../../lib/lateBoundServices.js';
import { surfaceCommissionProjectBlocked } from '../creativeCommissions/surface.js';

import { restoreProjectRecord } from './projectsLogic.js';

export { startingImageFilename } from './projectsLogic.js';

// Shared dispatcher (#2899). The boot DB gate in server/index.js fail-fasts when
// Postgres is required but missing, but the boot RECOVERY scan
// (recoverInFlightProjects) calls in here BEFORE that gate runs ensureSchema() —
// so an upgrade install may not have the creative_director_projects table yet at
// first call. The selector runs ensureSchema() itself (idempotent, mirroring
// memoryBackend.js) so the backend is self-sufficient regardless of boot
// ordering, then `onDbReady` runs the one-time legacy-JSON import before the PG
// backend loads, so the first caller sees migrated projects.
const { selectBackend, getBackendName } = createRecordStoreBackendSelector({
  label: 'Creative Director',
  loadFileBackend: () => import('./projectsFile.js'),
  loadDbBackend: () => import('./projectsDB.js'),
  onDbReady: async () => {
    const { migrateCreativeDirectorToDB } = await import('../../scripts/migrateCreativeDirectorToDB.js');
    await migrateCreativeDirectorToDB();
  },
});

/** Name of the active backend, or null before first call (for diagnostics/tests). */
export function getProjectsBackendName() {
  return getBackendName();
}

// Announce a newly-created project to the per-record peer-sync pipeline (#1564):
// emit the 'updated' event so any existing subscription pushes it, AND
// auto-subscribe every creativeDirectorProjects-enabled peer so brand-new
// projects (and their later tombstones) propagate. Routed through the
// recordEvents subscription adapter (a no-op until peerSync registers it at
// boot) so this store doesn't import peerSync — peerSync statically imports
// mergeProjectsFromSync from here, so importing it back would close a load-order
// cycle. Mirrors authors/index.js announceNewAuthor.
function announceNewProject(id) {
  emitRecordUpdated('creativeDirectorProject', id);
  autoSubscribeRecordToAllPeers('creativeDirectorProject', id).catch(() => {});
}

export async function listProjects(options = {}) {
  return (await selectBackend()).listProjects(options);
}

/** Live `{ id, name }` rows without hydrating project bodies (sidebar nav, ⌘K search). */
export async function listProjectNames(options) {
  return (await selectBackend()).listProjectNames(options);
}

export async function listProjectSummaries(ids, options) {
  const backend = await selectBackend();
  return ids ? backend.getProjectSummariesByIds(ids, options) : backend.listProjectSummaries(options);
}

/**
 * One page of live projects (oldest first by default, or newest updated first
 * when `sort: 'updated'`), sliced in storage so only the returned rows are
 * hydrated. `summary: true` projects card fields in storage without loading full
 * project blobs; `statusFilter` filters in storage before ordering/pagination;
 * `total` counts matching live projects.
 */
export async function listProjectPage({ limit, offset = 0, summary = false, sort, statusFilter } = {}) {
  return (await selectBackend()).listProjectPage({
    limit,
    offset,
    summary,
    sort,
    ...(statusFilter ? { statusFilter } : {}),
  });
}

export async function getProject(id, options = {}) {
  return (await selectBackend()).getProject(id, options);
}

/** Batch fetch by id (#4148) — see the backends for the per-store implementation. */
export async function getProjectsByIds(ids, options = {}) {
  return (await selectBackend()).getProjectsByIds(ids, options);
}

/** Narrow status-only batch fetch (`{ id, status, failureReason }`) without hydrating project blobs. */
export async function getProjectStatusesByIds(ids, options = {}) {
  return (await selectBackend()).getProjectStatusesByIds(ids, options);
}

/** Every LIVE project a Creative Commission spawned — see the backends. */
export async function listProjectsByCommissionId(commissionId) {
  return (await selectBackend()).listProjectsByCommissionId(commissionId);
}

/** Live project ids (or all when includeDeleted) — used by tombstone GC sweeps. */
export async function listProjectIds(options = {}) {
  return (await selectBackend()).listProjectIds(options);
}

export async function createProject(input) {
  // Catalog "Remix into → Creative Director" handoff (#1808): resolve any seeded
  // ingredient ids to live records, fold them into the project as structured
  // `cast` (grounds the treatment prompt + per-scene casting), then link them
  // durably via catalog_ingredient_refs (ref_kind='creative-director') so the
  // Catalog "Appears in" panel and the convergence contract see one data model.
  // `catalogIngredientIds` is consumed here and never persisted on the record —
  // buildProjectRecord only reads named fields, so the raw id list drops out.
  const ingredients = await resolveIngredientsByIds(input.catalogIngredientIds);
  const seededInput = ingredients.length
    ? { ...input, cast: buildCastFromIngredients(ingredients) }
    : input;
  const project = await (await selectBackend()).createProject(seededInput);
  announceNewProject(project.id);
  if (ingredients.length > 0) {
    // Best-effort: the project is already created, so a ref-link failure must
    // not fail the request (mirrors storyBuilder's linkIngredientsToSeries).
    await linkIngredientsToCreativeDirector(project.id, ingredients)
      .then((linked) => console.log(`🎬 Linked ${linked.length} catalog ingredient(s) to Creative Director project ${project.id}`))
      .catch((err) => console.error(`❌ Failed to link catalog ingredients to CD project ${project.id}: ${err.message}`));
  }
  return project;
}

/** Re-point projects filing into any of `fromIds` at collection `toId` (a collection join). */
export async function repointProjectCollections(fromIds, toId) {
  const from = new Set(fromIds);
  const projects = (await listProjects()).filter((project) => from.has(project.collectionId));
  for (const project of projects) await updateProject(project.id, { collectionId: toId });
  return projects.length;
}

async function showCommissionWork(project) {
  const { fileFinishedCommissionProject } = await loadLateBoundService('commissionFinishedRun');
  await fileFinishedCommissionProject(project);
}

/** `userStop` marks a write the user asked for, which a commission does not announce. */
export async function updateProject(id, patch, { userStop = false } = {}) {
  const backend = await selectBackend();
  // A manual pause carries no reason. Read first so only the transition announces.
  const blocks = !userStop && (patch.status === 'failed' || (patch.status === 'paused' && Boolean(patch.failureReason)));
  // A music commission's tune is saved by its own hook, before or after the plan is complete.
  const finishes = patch.status === 'complete' || Boolean(patch.musicBed);
  const before = blocks || finishes ? await backend.getProject(id) : null;
  const next = await backend.updateProject(id, patch);
  const changed = before?.status !== next.status;
  if (blocks && next.commissionId && changed) await surfaceCommissionProjectBlocked(next);
  if (finishes && next.status === 'complete' && next.commissionId
    && (changed || before.finalVideoId !== next.finalVideoId || before.musicBed?.filename !== next.musicBed?.filename)) {
    await showCommissionWork(next);
  }
  // A standalone project reaches peers only via its per-record subscription —
  // without this emit a structural edit never propagates after the initial
  // subscribe. The hot-path render mutators (recordRun/updateRun) deliberately
  // do NOT emit (they fire many times per scene render); run-history converges
  // on the next structural push, which carries the whole record (runs included).
  emitRecordUpdated('creativeDirectorProject', next.id);
  return next;
}

export async function deleteProject(id) {
  const result = await (await selectBackend()).deleteProject(id);
  // Soft-delete tombstone — push the deletion to subscribed peers immediately.
  emitRecordDeleted('creativeDirectorProject', id);
  return result;
}

export async function setTreatment(id, treatmentInput) {
  const next = await (await selectBackend()).setTreatment(id, treatmentInput);
  emitRecordUpdated('creativeDirectorProject', id);
  // Scene reference frames (#1867): the user opts into first-pass gen at
  // auto-cast time (persisted as `generateFirstPass` on the project since the
  // treatment lands asynchronously, possibly much later). Now that a scene plan
  // exists, seed a first reference frame per scene. Fire-and-forget — no caller
  // should block on render-queue work. Fires here, on the domain write, rather
  // than in one route handler (#1938) so every setTreatment path (the agent
  // `/:id/treatment` PATCH, episodeVideo, liveDirector) honors the opt-in
  // instead of the flag silently no-op'ing for treatments that land another way.
  if (next?.generateFirstPass && next.workspace !== 'video') {
    const { enqueueFirstPassSceneFrames } = await loadLateBoundService('creativeFirstPassGen');
    enqueueFirstPassSceneFrames(next)
      .catch((e) => console.log(`⚠️ CD first-pass scene frames failed: ${e.message}`));
  }
  return next;
}

export async function setPlan(id, planInput, options) {
  const { assertVideoSourcesAvailable } = await import('./videoSources.js');
  await assertVideoSourcesAvailable(await getProject(id));
  const next = await (await selectBackend()).setPlan(id, planInput, options);
  emitRecordUpdated('creativeDirectorProject', id);
  return next;
}

export async function updatePlanStep(id, stepId, patch) {
  const backend = await selectBackend();
  const result = await backend.updatePlanStep(id, stepId, patch);
  // A run can pause or fail after some of its images, so each goes to the Ideas feed when it is done.
  if (patch.status === 'done' && result?.toolName === 'media_enqueueImageJob') {
    const project = await backend.getProject(id);
    if (project?.commissionId) await showCommissionWork(project);
  }
  emitRecordUpdated('creativeDirectorProject', id);
  return result;
}

export async function updateScene(id, sceneId, patch) {
  const result = await (await selectBackend()).updateScene(id, sceneId, patch);
  emitRecordUpdated('creativeDirectorProject', id);
  return result;
}

/** Merge an incoming batch of project records from a peer (LWW, tombstone-aware). */
export async function mergeProjectsFromSync(remoteProjects, options = {}) {
  const result = await (await selectBackend()).mergeProjectsFromSync(remoteProjects, options);
  if (result.applied) {
    for (const project of remoteProjects) emitRecordInvalidated('creativeDirectorProject', project?.id);
  }
  return result;
}

/** Hard-remove project tombstones older than the cutoff (called by tombstone GC). */
export async function pruneTombstonedProjects(olderThanMs) {
  return (await selectBackend()).pruneTombstonedProjects(olderThanMs);
}

export async function recordRun(id, runEntry) {
  const result = await (await selectBackend()).recordRun(id, runEntry);
  if (result) emitRecordInvalidated('creativeDirectorProject', id);
  return result;
}

export async function updateRun(id, runId, patch) {
  const result = await (await selectBackend()).updateRun(id, runId, patch);
  if (result) emitRecordInvalidated('creativeDirectorProject', id);
  return result;
}

/** Write a conflict-journal snapshot's fields back (projectsLogic.restoreProjectRecord). */
export async function restoreProject(id, patch) {
  const { project } = await mutateVideoProject(id, (current) => ({ project: restoreProjectRecord(current, patch) }));
  return project;
}

/** Atomic Video owner/review mutations share the owning backend's write boundary. */
export async function mutateVideoProject(id, mutate) {
  const result = await (await selectBackend()).mutateVideoProject(id, mutate);
  emitRecordUpdated('creativeDirectorProject', id);
  return result;
}
