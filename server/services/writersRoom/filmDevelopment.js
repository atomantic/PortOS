/**
 * Film Development library workflow: list, import, restore, relink, notes, review and soft delete over the shared dev-artifact model.
 *
 * Film Development library workflow: list, import (new file or new version),
 * restore an earlier version, relink, notes, per-version review and soft
 * delete, over the shared dev-artifact model (lib/devArtifactModel.js) and the
 * per-work library store (filmDevelopmentStore.js).
 *
 * The library belongs to the Writers Room work, never to a draft: a file can
 * optionally link to one draft revision and to stable shot IDs, and those
 * links are kept verbatim when a shot is renamed or removed (the client shows
 * them as unresolved). Nothing here touches the screenplay, takes, cast,
 * previz, soundtrack or finishing.
 *
 * An upload stages its bytes to a unique fsynced temp file before the library
 * lock and publishes to its immutable `v<N>.<ext>` path via no-replace move
 * only after every guard passes under the lock.
 */

import { access } from 'fs/promises';
import { extname } from 'path';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { canonicalDevArtifactExt } from '../../lib/devArtifacts/devArtifactModel.js';
import { unlinkGuarded } from '../../lib/fileCore.js';
import { MOVE_DEST_EXISTS } from '../../lib/noReplaceMove.js';
import { writersRoomEvents } from '../writersRoomEvents.js';
import { getWork } from './local.js';
import {
  assertWorkId, filmDevelopmentFiles, filmDevelopmentModel, mutateLibrary, readLibrary, resolveWorkFile,
} from './filmDevelopmentStore.js';

const {
  addDevArtifactNote, addDevArtifactVersion, deleteDevArtifact, devArtifactTypeFor, devArtifactVersion,
  findDevArtifact, liveDevArtifacts, newDevArtifactId, nextDevArtifactVersion, replaceDevArtifact,
  resolveDevArtifactNote, reviewDevArtifact,
} = filmDevelopmentModel;

export const UNSUPPORTED_TYPE_MESSAGE = 'Unsupported file type — accepted: PNG, JPG, SVG, Markdown, MP4, HTML';
const conflict = () => new ServerError('Another version of this file was saved at the same time — try again', { status: 409, code: 'DEV_ARTIFACT_CONFLICT' });

function publish(workId, artifactId = null) {
  writersRoomEvents.emit('film-development', { workId, artifactId });
}

/** The live work (404 when missing or deleted); the library is only reachable through it. */
async function requireWork(workId) {
  assertWorkId(workId);
  return getWork(workId);
}

/** A draft link must name one of this work's own revisions when it is set. */
function assertDraftLink(work, draftId) {
  if (draftId == null) return;
  if (!(work.drafts || []).some((d) => d.id === draftId)) {
    throw new ServerError('That draft revision is not part of this work', { status: 422, code: 'VALIDATION_ERROR' });
  }
}

const exists = (abs) => (abs ? access(abs).then(() => true, () => false) : Promise.resolve(false));

/**
 * Present the library for the client: live files only, each version marked
 * `missing` when its bytes are not on this machine (a restored backup without
 * the folder, a hand-removed file), so the panel can say so instead of a blank.
 */
async function presentLibrary(workId, library) {
  const devArtifacts = await Promise.all(liveDevArtifacts(library).map(async (artifact) => {
    const versions = await Promise.all((artifact.versions || []).map(async (v) => ({
      ...v, missing: !(await exists(resolveWorkFile(workId, v.file))),
    })));
    return { ...artifact, missing: versions.find((v) => v.version === artifact.version)?.missing ?? true, versions };
  }));
  return { workId, devArtifacts, updatedAt: library.updatedAt || null };
}

export async function getFilmDevelopmentLibrary(workId) {
  await requireWork(workId);
  return presentLibrary(workId, await readLibrary(workId));
}

async function respond(workId, out, extra = {}) {
  const library = await presentLibrary(workId, out.library);
  const artifact = out.artifact && !out.artifact.deleted
    ? library.devArtifacts.find((a) => a.id === out.artifact.id) || null
    : null;
  return { library, ...(out.artifact ? { artifact } : {}), ...extra };
}

/**
 * Store bytes as a new file or as the next version of `artifactId`. `source`
 * is `{ tempPath }` (an upload) — the staged copy is published under the lock.
 */
async function storeVersion(workId, {
  artifactId = null, kind, title, ext, tempPath, source, status = null, notes = [], links = null,
}) {
  const canonicalExt = canonicalDevArtifactExt(ext);
  const mimeType = devArtifactTypeFor(canonicalExt);
  if (!mimeType) throw new ServerError(UNSUPPORTED_TYPE_MESSAGE, { status: 400, code: 'VALIDATION_ERROR' });
  const work = await requireWork(workId);
  if (links) assertDraftLink(work, links.draftId);
  const initial = await readLibrary(workId);
  if (artifactId) findDevArtifact(initial, artifactId);
  const id = artifactId || newDevArtifactId();
  const version = nextDevArtifactVersion(initial, artifactId);
  const out = await withBackupAssetPublication(async () => {
    let staged = await filmDevelopmentFiles.stageDevArtifactFile({ ownerId: workId, tempPath });
    let createdFile = null;
    let committed = false;
    try {
      const result = await mutateLibrary(workId, async (current) => {
        if (artifactId) findDevArtifact(current, artifactId);
        // A concurrent write took this version number: refuse rather than point two versions at one file.
        if (nextDevArtifactVersion(current, artifactId) !== version) throw conflict();
        const { bytes } = staged;
        const { file } = await filmDevelopmentFiles.publishDevArtifactFile(staged.stagedPath, {
          ownerId: workId, artifactId: id, version, ext: canonicalExt,
        });
        staged = null;
        createdFile = file;
        return addDevArtifactVersion(current, {
          artifactId, id: artifactId ? null : id, kind, title, file, mimeType, bytes, source, status, notes,
          extra: artifactId ? null : { links: { draftId: links?.draftId ?? null, shotIds: links?.shotIds ?? [] } },
        });
      });
      committed = true;
      return result;
    } catch (err) {
      if (createdFile && !committed && err?.code !== 'DEV_ARTIFACT_CONFLICT') await filmDevelopmentFiles.discardDevArtifactFile(createdFile);
      if (err?.code === MOVE_DEST_EXISTS) throw conflict();
      throw err;
    } finally {
      if (staged) await filmDevelopmentFiles.discardStagedDevArtifactFile(staged.stagedPath);
    }
  });
  console.log(`🗂️ Film development ${out.artifact.id.slice(4, 12)} v${version} saved for ${workId.slice(0, 16)} (${out.artifact.kind}, ${mimeType})`);
  publish(workId, out.artifact.id);
  return out;
}

/**
 * Import an uploaded file. The temp upload is always removed. `notes` are
 * strings or `{ text, target }` recorded against the new version.
 */
export async function importFilmDevelopmentFile(workId, {
  tempPath, originalName, artifactId = null, kind, title, status = null, notes = [], draftId, shotIds,
}) {
  try {
    const ext = extname(String(originalName || '')).slice(1).toLowerCase();
    const out = await storeVersion(workId, {
      artifactId,
      kind,
      title: title || String(originalName || '').replace(/\.[^.]+$/, ''),
      ext,
      tempPath,
      source: 'upload',
      status,
      notes: notes.map((n) => (typeof n === 'string' ? { text: n } : n)),
      links: artifactId ? null : { draftId: draftId ?? null, shotIds: shotIds ?? [] },
    });
    return respond(workId, out);
  } finally {
    await unlinkGuarded(tempPath).catch(() => {});
  }
}

/** Make an earlier version current again, as a new version carrying the same bytes. */
export async function restoreFilmDevelopmentVersion(workId, artifactId, version) {
  await requireWork(workId);
  const artifact = findDevArtifact(await readLibrary(workId), artifactId);
  const entry = devArtifactVersion(artifact, version);
  const abs = resolveWorkFile(workId, entry.file);
  if (!(await exists(abs))) throw new ServerError(`Version ${version} is not on this machine`, { status: 404, code: 'DEV_ARTIFACT_FILE_MISSING' });
  const ext = extname(entry.file).slice(1);
  // The stored version is copied to staging (never moved): v<version> stays put.
  const out = await storeVersion(workId, { artifactId, kind: artifact.kind, ext, tempPath: abs, source: `restore:v${entry.version}` });
  return respond(workId, out);
}

/**
 * Resolve the file to serve for a version (`version` null = current).
 * Returns `{ path, mimeType, artifact, version, filename }`.
 */
export async function resolveFilmDevelopmentDownload(workId, artifactId, version = null) {
  await requireWork(workId);
  const artifact = findDevArtifact(await readLibrary(workId), artifactId);
  const entry = devArtifactVersion(artifact, version);
  const path = resolveWorkFile(workId, entry.file);
  if (!path) throw new ServerError('Development file path is invalid', { status: 404, code: 'NOT_FOUND' });
  const safeTitle = String(artifact.title || 'development').replace(/[^\w .-]+/g, '-').replace(/\s+/g, '-').slice(0, 80) || 'development';
  return { path, mimeType: entry.mimeType, artifact, version: entry.version, filename: `${safeTitle}-v${entry.version}${extname(entry.file)}` };
}

/** Rename or relink. Links to shots are stored verbatim; a draft link must be one of the work's revisions. */
export async function updateFilmDevelopmentFile(workId, artifactId, { title, draftId, shotIds }) {
  const work = await requireWork(workId);
  if (draftId !== undefined) assertDraftLink(work, draftId);
  const out = await mutateLibrary(workId, (current) => {
    const artifact = findDevArtifact(current, artifactId);
    const now = new Date().toISOString();
    const links = { draftId: artifact.links?.draftId ?? null, shotIds: artifact.links?.shotIds ?? [] };
    const next = {
      ...artifact,
      ...(title ? { title } : {}),
      links: {
        draftId: draftId !== undefined ? draftId : links.draftId,
        shotIds: shotIds !== undefined ? shotIds : links.shotIds,
      },
      updatedAt: now,
    };
    return { project: replaceDevArtifact(current, next, now), artifact: next };
  });
  publish(workId, artifactId);
  return respond(workId, out);
}

async function mutateFile(workId, artifactId, transform) {
  await requireWork(workId);
  const out = await mutateLibrary(workId, transform);
  publish(workId, artifactId);
  return out;
}

export async function addFilmDevelopmentNote(workId, artifactId, input) {
  const out = await mutateFile(workId, artifactId, (current) => addDevArtifactNote(current, artifactId, input));
  return respond(workId, out, { note: out.note });
}

export async function setFilmDevelopmentNoteResolved(workId, artifactId, noteId, resolved) {
  const out = await mutateFile(workId, artifactId, (current) => resolveDevArtifactNote(current, artifactId, noteId, resolved));
  return respond(workId, out, { note: out.note });
}

/** Approve / request changes for one version (the current one unless `version` names another). */
export async function reviewFilmDevelopmentFile(workId, artifactId, { status, note = null, version = null }) {
  const out = await mutateFile(workId, artifactId, (current) => reviewDevArtifact(current, artifactId, { status, note, version }));
  console.log(`🗂️ Film development ${artifactId.slice(4, 12)} v${version ?? out.artifact.version} marked ${status}`);
  return respond(workId, out);
}

export async function removeFilmDevelopmentFile(workId, artifactId) {
  const out = await mutateFile(workId, artifactId, (current) => deleteDevArtifact(current, artifactId));
  return respond(workId, { library: out.library });
}
