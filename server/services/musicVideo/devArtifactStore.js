/**
 * Music Video — development artifact files on disk.
 *
 * Every version of a development artifact is one immutable file:
 *
 *   data/music-video/<projectId>/dev/<artifactId>/v<N>.<ext>
 *
 * The project record holds only the data-relative path (devArtifacts.js), so a
 * version is never overwritten and a clone that carried the metadata over keeps
 * pointing at bytes that still exist. The folder is covered by the rsync
 * snapshot backup like every other `data/` subtree, and is NOT part of the
 * project's peer-sync asset manifest (the metadata is wire-local, see
 * devArtifacts.js).
 *
 * Storage: `asset-file-db-indexed` — never federated: immutable version files,
 * metadata on the project record's wire-local `devArtifacts[]`. Versions are
 * never overwritten and deletes are soft, so cloned metadata keeps valid
 * pointers; both halves are backed up (Postgres dump + rsync snapshot).
 *
 * Every path read back from a record is re-resolved and checked to sit inside
 * `data/music-video/`, so a hand-edited record cannot point the file route at
 * an arbitrary file.
 */

import { randomUUID } from 'crypto';
import { constants } from 'fs';
import { open, stat } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { ServerError } from '../../lib/errorHandler.js';
import { copyFileGuarded, ensureDir, syncDirectory, unlinkGuarded, writeFileGuarded } from '../../lib/fileCore.js';
import { moveWithoutReplace } from '../../lib/noReplaceMove.js';
import { isPathInsideDir } from '../../lib/pathSafety.js';
import { PATHS } from '../../lib/paths.js';

// A project/artifact id is used as a path segment; nothing else may be.
const SEGMENT = /^[A-Za-z0-9_-]{1,100}$/;

/** Root of every music-video development file. */
export const devArtifactRoot = () => join(PATHS.data, 'music-video');

function assertSegment(value, what) {
  if (typeof value !== 'string' || !SEGMENT.test(value)) {
    throw new ServerError(`Invalid ${what}`, { status: 400, code: 'VALIDATION_ERROR' });
  }
}

/** The data-relative path a version will be stored at. */
function devArtifactRelativePath(projectId, artifactId, version, ext) {
  assertSegment(projectId, 'project id');
  assertSegment(artifactId, 'artifact id');
  if (!Number.isInteger(version) || version < 1) throw new ServerError('Invalid version', { status: 400, code: 'VALIDATION_ERROR' });
  if (!/^[a-z0-9]{1,5}$/.test(ext)) throw new ServerError('Invalid extension', { status: 400, code: 'VALIDATION_ERROR' });
  return `music-video/${projectId}/dev/${artifactId}/v${version}.${ext}`;
}

/** Absolute path for a stored data-relative path, or null when it escapes the root. */
export function resolveDevArtifactFile(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0')) return null;
  const abs = resolve(PATHS.data, relativePath);
  return isPathInsideDir(devArtifactRoot(), abs) ? abs : null;
}

async function syncFile(filePath) {
  // Windows FlushFileBuffers requires a writable handle; POSIX allows fsync on O_RDONLY
  // (including read-only source copies preserved by copyFile).
  const handle = await open(filePath, process.platform === 'win32' ? 'r+' : 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Stage version bytes to a unique, fsynced temp file on the same filesystem
 * as the final immutable path so `publishDevArtifactFile` can link it into
 * place without holding a record lock during I/O. Returns `{ stagedPath, bytes }`.
 */
export async function stageDevArtifactFile({ projectId, buffer = null, tempPath = null }) {
  assertSegment(projectId, 'project id');
  if (buffer == null && !tempPath) {
    throw new ServerError('Artifact file source is required', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const stagingDir = join(devArtifactRoot(), projectId, 'dev');
  await ensureDir(stagingDir);
  const stagedPath = join(stagingDir, `.stage-${process.pid}-${randomUUID()}.tmp`);
  try {
    if (buffer != null) {
      await writeFileGuarded(stagedPath, buffer, { flag: 'wx', flush: true });
    } else {
      await copyFileGuarded(tempPath, stagedPath, constants.COPYFILE_EXCL);
      await syncFile(stagedPath);
    }
    const { size } = await stat(stagedPath);
    return { stagedPath, bytes: size };
  } catch (err) {
    await unlinkGuarded(stagedPath).catch(() => {});
    throw err;
  }
}

/**
 * Atomically publish a staged file to its immutable `v<N>.<ext>` path without
 * replacing an existing file (fails with `MOVE_DEST_EXISTS`, cause `EEXIST`).
 */
export async function publishDevArtifactFile(stagedPath, { projectId, artifactId, version, ext }) {
  const file = devArtifactRelativePath(projectId, artifactId, version, ext);
  const abs = resolveDevArtifactFile(file);
  if (!abs) throw new ServerError('Invalid artifact path', { status: 400, code: 'VALIDATION_ERROR' });
  const parentDir = dirname(abs);
  await ensureDir(parentDir);
  await moveWithoutReplace(stagedPath, abs);
  await syncDirectory(parentDir);
  return { file, abs };
}

/** Remove a staging temp file that was not published. */
export async function discardStagedDevArtifactFile(stagedPath) {
  if (typeof stagedPath !== 'string' || !stagedPath || stagedPath.includes('\0')) return;
  const abs = resolve(stagedPath);
  if (isPathInsideDir(devArtifactRoot(), abs)) await unlinkGuarded(abs).catch(() => {});
}

/**
 * Store one version's bytes atomically without replacing an existing version file.
 * `source` is either `{ buffer }` (generated) or `{ tempPath }` (an upload the
 * caller removes). Returns `{ file, bytes }`.
 */
export async function writeDevArtifactFile({ projectId, artifactId, version, ext, buffer = null, tempPath = null }) {
  const file = devArtifactRelativePath(projectId, artifactId, version, ext);
  if (!resolveDevArtifactFile(file)) throw new ServerError('Invalid artifact path', { status: 400, code: 'VALIDATION_ERROR' });
  const { stagedPath, bytes } = await stageDevArtifactFile({ projectId, buffer, tempPath });
  try {
    const published = await publishDevArtifactFile(stagedPath, { projectId, artifactId, version, ext });
    return { file: published.file, bytes };
  } catch (err) {
    await discardStagedDevArtifactFile(stagedPath);
    throw err;
  }
}

/** Remove an uncommitted version file exclusively created by this write. */
export async function discardDevArtifactFile(file) {
  const abs = resolveDevArtifactFile(file);
  if (abs) await unlinkGuarded(abs).catch(() => {});
}
