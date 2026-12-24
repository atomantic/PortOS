/**
 * Development artifact files on disk, for any owner (a Music Video project,
 * a Film work).
 *
 * Every version of a development artifact is one immutable file:
 *
 *   data/<root>/<ownerId>/dev/<artifactId>/v<N>.<ext>
 *
 * The owner record holds only the data-relative path, so a version is never
 * overwritten and a clone that carried the metadata over keeps pointing at
 * bytes that still exist. Writes stage to an fsynced temp file in the owner's
 * folder and publish with a no-replace move.
 *
 * Every path read back from a record is re-resolved and checked to sit inside
 * `data/<root>/`, so a hand-edited record cannot point a file route at an
 * arbitrary file, nor at another owner type's root. `<root>` must never be a
 * statically served `/data/**` mount (lib/assetRoutePrefixes.js): stored HTML
 * and SVG reach the browser only through the owner's sandboxing file route.
 */

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { copyFileGuarded, ensureDir, syncDirectory, unlinkGuarded, writeFileGuarded } from '../../lib/fileCore.js';
import { moveWithoutReplace } from '../../lib/noReplaceMove.js';
import { isPathInsideDir } from '../../lib/pathSafety.js';
import { PATHS } from '../../lib/paths.js';

// An owner/artifact id is used as a path segment; nothing else may be.
const SEGMENT = /^[A-Za-z0-9_-]{1,100}$/;
const ROOT_NAME = /^[a-z0-9-]{1,40}$/;

const invalid = (message) => new ServerError(message, { status: 400, code: 'VALIDATION_ERROR' });

function assertSegment(value, what) {
  if (typeof value !== 'string' || !SEGMENT.test(value)) throw invalid(`Invalid ${what}`);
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
 * Bind the store to `data/<root>/`. `ownerLabel` names the owner id in
 * validation errors ("project id", "work id").
 */
export function createDevArtifactFileStore({ root, ownerLabel = 'project id' }) {
  if (!ROOT_NAME.test(root)) throw new Error(`createDevArtifactFileStore: invalid root "${root}"`);

  /** Root of every development file of this owner type. */
  const devArtifactRoot = () => join(PATHS.data, root);

  /** The data-relative path a version will be stored at. */
  function devArtifactRelativePath(ownerId, artifactId, version, ext) {
    assertSegment(ownerId, ownerLabel);
    assertSegment(artifactId, 'artifact id');
    if (!Number.isInteger(version) || version < 1) throw invalid('Invalid version');
    if (!/^[a-z0-9]{1,5}$/.test(ext)) throw invalid('Invalid extension');
    return `${root}/${ownerId}/dev/${artifactId}/v${version}.${ext}`;
  }

  /** Absolute path for a stored data-relative path, or null when it escapes the root. */
  function resolveDevArtifactFile(relativePath) {
    if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0')) return null;
    const abs = resolve(PATHS.data, relativePath);
    return isPathInsideDir(devArtifactRoot(), abs) ? abs : null;
  }

  /**
   * Stage version bytes to a unique, fsynced temp file on the same filesystem
   * as the final immutable path so `publishDevArtifactFile` can link it into
   * place without holding a record lock during I/O. Returns `{ stagedPath, bytes }`.
   */
  async function stageDevArtifactFile({ projectId, ownerId = projectId, buffer = null, tempPath = null }) {
    assertSegment(ownerId, ownerLabel);
    if (buffer == null && !tempPath) throw invalid('Artifact file source is required');
    const stagingDir = join(devArtifactRoot(), ownerId, 'dev');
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
  async function publishDevArtifactFile(stagedPath, { projectId, ownerId = projectId, artifactId, version, ext }) {
    const file = devArtifactRelativePath(ownerId, artifactId, version, ext);
    const abs = resolveDevArtifactFile(file);
    if (!abs) throw invalid('Invalid artifact path');
    const parentDir = dirname(abs);
    await ensureDir(parentDir);
    await moveWithoutReplace(stagedPath, abs);
    await syncDirectory(parentDir);
    return { file, abs };
  }

  /** Remove a staging temp file that was not published. */
  async function discardStagedDevArtifactFile(stagedPath) {
    if (typeof stagedPath !== 'string' || !stagedPath || stagedPath.includes('\0')) return;
    const abs = resolve(stagedPath);
    if (isPathInsideDir(devArtifactRoot(), abs)) await unlinkGuarded(abs).catch(() => {});
  }

  /**
   * Store one version's bytes atomically without replacing an existing version file.
   * `source` is either `{ buffer }` (generated) or `{ tempPath }` (an upload the
   * caller removes). Returns `{ file, bytes }`.
   */
  async function writeDevArtifactFile({ projectId, ownerId = projectId, artifactId, version, ext, buffer = null, tempPath = null }) {
    const file = devArtifactRelativePath(ownerId, artifactId, version, ext);
    if (!resolveDevArtifactFile(file)) throw invalid('Invalid artifact path');
    const { stagedPath, bytes } = await stageDevArtifactFile({ ownerId, buffer, tempPath });
    try {
      const published = await publishDevArtifactFile(stagedPath, { ownerId, artifactId, version, ext });
      return { file: published.file, bytes };
    } catch (err) {
      await discardStagedDevArtifactFile(stagedPath);
      throw err;
    }
  }

  /** Remove an uncommitted version file exclusively created by this write. */
  async function discardDevArtifactFile(file) {
    const abs = resolveDevArtifactFile(file);
    if (abs) await unlinkGuarded(abs).catch(() => {});
  }

  return {
    devArtifactRoot,
    resolveDevArtifactFile,
    stageDevArtifactFile,
    publishDevArtifactFile,
    discardStagedDevArtifactFile,
    writeDevArtifactFile,
    discardDevArtifactFile,
  };
}
