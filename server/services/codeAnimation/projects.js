/** Production persistence is data-only; later stages own contained execution. */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PATHS } from '../../lib/paths.js';
import { pathExists } from '../../lib/fileCore.js';
import { moveToNativeTrash } from '../../lib/nativeTrash.js';
import { codeAnimationPackageSchema, summarizeCodeAnimationPackage } from '../../lib/codeAnimation/package.js';
import { codeAnimationProjectSchema, codeAnimationProjectPatchSchema } from '../../lib/codeAnimation/projects.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { emitCodeAnimationChanged } from './events.js';
import { codeAnimationFilmOwner } from './films.js';
import * as store from './projectStore.js';
import { stageProjectFiles, readProjectFiles, sourceHashOf, ownedStorageRetained } from './projectFiles.js';
import { activeStageRunIds, hasActiveStageRun } from './stages.js';
import { CREATIVE_ANNOTATION_KINDS } from '../../lib/mediaItemKey.js';

// runId → projectId of every package import still writing its files.
const activeImports = new Map();

export async function getProductionProject(id) {
  const project = await store.getProjectRecord(id);
  if (!project) throw new ServerError('Production project not found', { status: 404, code: 'NOT_FOUND' });
  return project;
}

export async function createProductionProject(input) {
  const project = await store.createProjectRecord(randomUUID(), validateRequest(codeAnimationProjectSchema, input));
  emitCodeAnimationChanged(project.id);
  return project;
}

export async function patchProductionProject(id, input) {
  const project = await store.patchProjectRecord(id, validateRequest(codeAnimationProjectPatchSchema, input));
  emitCodeAnimationChanged(id);
  return project;
}

const productionBusy = () => new ServerError('A job is still running for this production. Cancel it or let it finish, then delete the production.',
  { status: 409, code: 'CODE_ANIMATION_PRODUCTION_BUSY' });

// Files and row leave together, so a backup never holds one without the other.
const trashProduction = (id, directory) => withBackupAssetPublication(async () => {
  if (await pathExists(directory)) {
    await moveToNativeTrash([directory]).catch(error => {
      throw new ServerError(`Could not move the production's files to the Trash (${error.code || error.message}). Nothing was deleted.`, {
        status: 500, code: 'CODE_ANIMATION_TRASH_FAILED',
      });
    });
  }
  await store.deleteProjectRecord(id);
});

/**
 * Delete a film or a package project. Its own files (source, renders, runs) go to the system Trash
 * before the row is removed, so a refused Trash leaves it as it was. Finished videos in Media
 * History, its soundtrack, Catalog items and Music Video copies are separate items and stay.
 */
export async function deleteProductionProject(id) {
  const project = await getProductionProject(id);
  if (project.kind === 'film') {
    const owner = await codeAnimationFilmOwner(id);
    const [{ activeBlenderJobs, reserveBlenderSync }, { withBlenderRenderAdmission }] = await Promise.all([import('../film/jobs.js'), import('../film/queue.js')]);
    // On the film's render queue: a render asked for meanwhile waits, then finds no film. A sync is held off the same way.
    await withBlenderRenderAdmission(owner, async () => {
      const release = activeBlenderJobs(owner).length ? null : reserveBlenderSync(owner);
      if (!release) throw productionBusy();
      await trashProduction(id, owner.workspaceDir).finally(release);
    });
  } else {
    if (hasActiveStageRun(id) || [...activeImports.values()].includes(id)) throw productionBusy();
    await trashProduction(id, join(PATHS.data, 'code-animations', 'projects', id));
  }
  emitCodeAnimationChanged(id, 'deleted');
  console.log(`🗑️ Production ${id.slice(0, 8)} deleted`);
  return { id, deleted: true };
}

/** A page of productions; `rating` keeps it to the ones this machine's user rated that way. */
export async function listProductionProjects({ rating, ...page }) {
  if (!rating) return store.pageProjectRecords(page);
  const { listRatedRefs } = await import('../mediaAnnotations.js');
  const ids = await listRatedRefs(CREATIVE_ANNOTATION_KINDS.production, rating);
  if (!ids.length) return { items: [], total: 0, nextCursor: null };
  return store.pageProjectRecords({ ...page, ids });
}

export async function searchFilmProjects(searchQuery, limit = 5) {
  return store.searchFilmProjectRecords(searchQuery, limit);
}
export async function getProductionHistory(id, page) {
  await getProductionProject(id);
  await store.interruptImports(id, [...activeImports.keys()]);
  await store.interruptStageRuns(id, activeStageRunIds);
  return store.pageProjectHistory(id, page);
}

export async function importProductionPackage(projectId, input) {
  const pkg = validateRequest(codeAnimationPackageSchema, input);
  if ((await getProductionProject(projectId)).kind === 'film') throw new ServerError('Film projects use their authored workspace rather than source packages', { status: 409, code: 'FILM_PROJECT' });
  const runId = randomUUID();
  const revisionId = randomUUID();
  const totalBytes = summarizeCodeAnimationPackage(pkg).totalBytes;
  let staged = false;
  activeImports.set(runId, projectId);
  try {
    const allowed = await store.startImportRecord(runId, projectId, {
      kind: 'package-import', packageHash: pkg.revisionHash, executed: false,
      effective: null, stageRunIds: {}, totalBytes, ownedRevisionId: revisionId,
      relativePath: `code-animations/projects/${projectId}/revisions/${revisionId}`,
    });
    if (!allowed) {
      throw new ServerError('Package exceeds the project disk budget', { status: 409, code: 'CODE_ANIMATION_DISK_BUDGET' });
    }
    const storage = await stageProjectFiles(projectId, revisionId, pkg.files);
    staged = true;
    const revision = {
      id: revisionId, packageHash: pkg.revisionHash,
      sourceHash: sourceHashOf(pkg.files),
      totalBytes, schemaVersion: pkg.schemaVersion, manifest: pkg.manifest,
      files: pkg.files.map(({ content: _content, ...file }) => file),
      storage, createdAt: new Date().toISOString(),
    };
    // The revision row first names the write-once tree staged above, so it
    // commits under the backup lease (#9982).
    const saved = await withBackupAssetPublication(() => store.commitImportRecord(projectId, revision, runId));
    emitCodeAnimationChanged(projectId);
    return { project: saved, revision, runId, executed: false };
  } catch (error) {
    // Keep accepted work and the failed run. A staged orphan is retained on DB
    // failure, never mistaken for an accepted revision or automatically run.
    // Release the reservation only when no owned bytes can remain: the tree
    // was never created or its cleanup was confirmed. Staging that failed with
    // a refused cleanup keeps its partial bytes reserved.
    await store.failImportRecord(runId, error.code || 'IMPORT_FAILED', !staged && !ownedStorageRetained(error));
    emitCodeAnimationChanged(projectId);
    throw error;
  } finally {
    activeImports.delete(runId);
  }
}

export async function acceptProductionSource(projectId, revisionId) {
  const revision = await store.getRevisionRecord(projectId, revisionId);
  if (!revision) throw new ServerError('Revision not found', { status: 404, code: 'NOT_FOUND' });
  await readProjectFiles(projectId, revisionId, revision.files);
  const project = await store.acceptProjectRevision(projectId, revisionId);
  emitCodeAnimationChanged(projectId);
  return project;
}

export async function exportProductionPackage(projectId, revisionId) {
  const revision = await store.getRevisionRecord(projectId, revisionId);
  if (!revision) throw new ServerError('Revision not found', { status: 404, code: 'NOT_FOUND' });
  return validateRequest(codeAnimationPackageSchema, {
    schemaVersion: revision.schemaVersion, manifest: revision.manifest,
    files: await readProjectFiles(projectId, revisionId, revision.files),
    revisionHash: revision.packageHash,
  });
}

export async function exportProductionBrief(id) {
  const { manifest, budgets } = await getProductionProject(id);
  // Instance provider/connection ids, reference ids and managed paths stay local.
  return { schemaVersion: 1, manifest: { ...manifest, execution: { requested: null, effective: null } }, budgets };
}
