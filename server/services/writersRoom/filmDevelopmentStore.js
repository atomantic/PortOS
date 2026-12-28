/**
 * Film Development library — the per-work library document and its files.
 *
 *   data/film-development/<workId>/library.json            metadata
 *   data/film-development/<workId>/dev/<artifactId>/v<N>.<ext>   immutable versions
 *
 * Storage: `file-primary` (library.json) + immutable version files — machine-local,
 * never federated. The library is keyed by the Writers Room work id only (not a
 * draft, render job or Music Video record), sits OUTSIDE the statically served
 * `/data/writers-room/works` mount so stored HTML/SVG reach the browser only
 * through the sandboxing file route, and is not part of the work's peer-sync
 * manifest or Film bundle: a peer or imported copy of the work gets no dangling
 * pointers. Versions are never overwritten and deletes are soft. The folder is
 * covered by the rsync snapshot backup; publications run under backup asset
 * admission (filmDevelopment.js) so a snapshot sees a version file with its record.
 *
 * Every write to one work's library runs on that work's queue: the read, the
 * file publication and the document write cannot interleave with another.
 */

import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { createDevArtifactModel } from '../../lib/devArtifacts/devArtifactModel.js';
import { atomicWrite, readJSONFile } from '../../lib/fileUtils.js';
import { isPathInsideDir } from '../../lib/pathSafety.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { FILM_DEVELOPMENT_KINDS, FILM_DEVELOPMENT_STATUSES, FILM_DEVELOPMENT_TYPES } from '../../lib/film/filmDevelopmentValidation.js';
import { createDevArtifactFileStore } from '../devArtifacts/devArtifactFileStore.js';
import { WORK_ID_RE } from './_shared.js';

export const FILM_DEVELOPMENT_ROOT = 'film-development';

export const filmDevelopmentModel = createDevArtifactModel({
  kinds: FILM_DEVELOPMENT_KINDS,
  statuses: FILM_DEVELOPMENT_STATUSES,
  types: FILM_DEVELOPMENT_TYPES,
  idPrefix: 'fdv-',
  noteIdPrefix: 'fdvn-',
  // Film stores its own library outside the screenplay and pages it for the editor.
  maxArtifacts: Infinity,
  maxVersions: Infinity,
  versionReview: true,
});

export const filmDevelopmentFiles = createDevArtifactFileStore({ root: FILM_DEVELOPMENT_ROOT, ownerLabel: 'work id' });

const withLibraryWrite = createKeyCachedQueue();

export function assertWorkId(workId) {
  if (typeof workId !== 'string' || !WORK_ID_RE.test(workId)) {
    throw new ServerError('Invalid work id', { status: 400, code: 'VALIDATION_ERROR' });
  }
}

export const libraryPath = (workId) => {
  assertWorkId(workId);
  return join(filmDevelopmentFiles.devArtifactRoot(), workId, 'library.json');
};

/** The work's library, `{ workId, devArtifacts, updatedAt }`; an absent file is an empty library. */
export async function readLibrary(workId) {
  const empty = { workId, devArtifacts: [], updatedAt: null };
  const doc = await readJSONFile(libraryPath(workId), empty, { strict: true, allowArray: false });
  if (!doc || typeof doc !== 'object' || doc.workId !== workId || !Array.isArray(doc.devArtifacts)) {
    throw new ServerError('The Development library on this machine is unreadable', { status: 500, code: 'UNREADABLE_STORE' });
  }
  return doc;
}

/**
 * Serialized read-modify-write of one work's library. `mutate(library)` returns
 * `{ project, ... }` (the model's naming for the updated container) or
 * `{ skipPersist: true }`; the document is written before onCommitted is called and the result resolves.
 */
export function mutateLibrary(workId, mutate, { onCommitted } = {}) {
  const path = libraryPath(workId);
  return withLibraryWrite(workId, async () => {
    const out = await mutate(await readLibrary(workId));
    if (out?.skipPersist) return out;
    await atomicWrite(path, { ...out.project, workId });
    onCommitted?.(out);
    return { ...out, library: { ...out.project, workId } };
  });
}

/**
 * Absolute path of a stored version file, or null when the stored path does not
 * sit inside THIS work's folder: a hand-edited library cannot serve another
 * work's file (or anything else) by naming it.
 */
export function resolveWorkFile(workId, relativePath) {
  const abs = filmDevelopmentFiles.resolveDevArtifactFile(relativePath);
  if (!abs) return null;
  return isPathInsideDir(join(filmDevelopmentFiles.devArtifactRoot(), workId, 'dev'), abs) ? abs : null;
}
