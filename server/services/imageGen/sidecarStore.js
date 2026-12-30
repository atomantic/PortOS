/**
 * The gallery image sidecar store: read one `<stem>.metadata.json` (or the
 * `<file>.metadata.json` spelling), and edit it under the per-file queue every
 * sidecar writer shares. Kept light so the sync paths can serialize their own
 * sidecar edits (e.g. the supplier a pull records) with prompt and visibility
 * edits, without loading the render graph in local.js.
 */
import { sidecarPathForImage } from '../../lib/assetHash.js';
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { atomicWrite, PATHS, safeJSONParse, tryReadFile, tryReadFileStrict } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { projectImageInputProvenance } from '../../lib/image/imageInputProvenance.js';

// Returns `{ path, metadata }`. `path` is the resolved sidecar location, or
// the preferred Portos location on miss — callers writing back land at the
// canonical path automatically.
export async function readImageSidecar(filename, { strict = false } = {}) {
  const portosSidecar = sidecarPathForImage(filename);
  const altSidecar = join(PATHS.images, `${filename}.metadata.json`);
  for (const path of [portosSidecar, altSidecar]) {
    let raw;
    if (strict) {
      const read = await tryReadFileStrict(path);
      if (!read.ok) throw new ServerError('Image metadata could not be read.', { status: 409, code: 'IMAGE_METADATA_UNAVAILABLE' });
      raw = read.value;
    } else raw = await tryReadFile(path);
    if (raw != null) {
      // Older CLI sidecars named the driver's inputs as provider inputs,
      // although they did not record the separate image-tool call.
      // Correct the read projection without rewriting an existing sidecar.
      // Bulk background writers must not treat unreadable metadata as an
      // empty record and overwrite it. Explicit edits retain legacy behavior.
      const parsed = safeJSONParse(raw, strict ? null : {});
      if (strict && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
        throw new ServerError('Image metadata is invalid; repair it before automatic prompt analysis.', { status: 409, code: 'IMAGE_METADATA_INVALID' });
      }
      return { path, metadata: projectImageInputProvenance(parsed) };
    }
  }
  return { path: portosSidecar, metadata: {} };
}

export async function refreshImageIndex(filename) {
  await import('../mediaAssetIndex/index.js')
    .then(m => m.indexImage({ filename }))
    .catch(err => console.error(`❌ Media index image refresh failed: ${err.message}`));
}

// Sidecar edits are whole-file read→modify→replace cycles; atomicWrite stops a
// torn file but not two edits (prompt + visibility) reading the same copy and
// the later write dropping the earlier field. One tail per gallery filename
// covers both sidecar spellings, and the index refresh stays inside the turn.
export const sidecarEditQueue = createKeyCachedQueue();

// Whether the image or either sidecar spelling is on disk. A stale edit queued
// after deletion must not recreate its sidecar/index, but a sidecar-only record stays editable.
export async function imageEntryPresent(filename) {
  const present = await Promise.all([
    join(PATHS.images, filename),
    sidecarPathForImage(filename),
    join(PATHS.images, `${filename}.metadata.json`),
  ].map(path => stat(path).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  })));
  return present.some(Boolean);
}

// `mutate` edits the metadata in place; returning null leaves the file as it was.
// `reindex: false` skips the index refresh for non-searchable fields (the hash cache).
export function editImageSidecar(filename, mutate, { reindex = true, strict = false } = {}) {
  // Admit before joining the queue so a cut drains every already-requested
  // edit, including one waiting for an earlier edit's index refresh.
  return withBackupAssetPublication(() => sidecarEditQueue(filename, async () => {
    const { path: sidecarPath, metadata } = await readImageSidecar(filename, { strict });
    const result = mutate(metadata);
    if (result === null) return null;
    if (!await imageEntryPresent(filename)) throw new ServerError('Image not found', { status: 404, code: 'NOT_FOUND' });
    await atomicWrite(sidecarPath, metadata);
    if (reindex) await refreshImageIndex(filename);
    return result;
  }));
}
