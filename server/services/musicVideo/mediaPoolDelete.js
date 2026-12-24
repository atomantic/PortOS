/**
 * Cross-project media deletion for music videos: forget deleted stills and clips
 * on every project that held them, and the asset manager's pool "Delete".
 *
 * Split from mediaPool.js so the pool's pure and filing helpers, which the
 * project store (projects.js) imports, never import the store back; these
 * workflows sit above both.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { assertMediaKeysDeletable } from '../mediaUsage.js';
import { forgetPoolAssets, getMusicVideoMediaPool } from './mediaPool.js';
import { KIND_OF_SLOT, isPoolDeletionReserved, reservePoolDeletion, usedKeys } from './mediaPoolWriteGuard.js';
import { listProjects, mutateProjectRecord, withProjectMediaMutation } from './projects/projects.js';
import { dropDeletedSceneMedia } from './projects/projectBoardEdits.js';
import { requireProject } from './requireProject.js';

/**
 * After stills or clips (`<image|video>:<ref>` keys) are deleted from the
 * media library: forget them on every music video that held them (unused
 * takes, marks, collection rows), in one pass per project, so nothing points
 * at a file that is gone. Best-effort, like the other filing.
 */
export async function forgetDeletedMusicVideoAssets(keys, { mutateProjectRecord: admittedMutation } = {}) {
  const gone = new Set(keys);
  try {
    const { getCollection, musicVideoCollectionId, bulkUpdateCollectionItems } = await import('../mediaCollections.js');
    for (const project of await listProjects({ stored: true })) {
      const held = Object.keys(project.assetMarks || {}).some((key) => gone.has(key))
        || (project.scenes || []).some((scene) => (scene.takes || []).some((take) => gone.has(`${KIND_OF_SLOT[take?.kind]}:${take?.assetId}`)))
        || Object.values(project.castAndSets?.images || {}).some((image) => (image?.history || []).some((id) => gone.has(`image:${id}`)));
      // The take removal files dropped takes into the collection, so the rows go after it.
      if (held) await (admittedMutation || mutateProjectRecord)(project.id, (current) => forgetPoolAssets(current, keys));
      const collection = await getCollection(musicVideoCollectionId(project.id)).catch(() => null);
      const rows = (collection?.items || []).map((item) => `${item.kind}:${item.ref}`).filter((key) => gone.has(key));
      if (rows.length) await bulkUpdateCollectionItems(collection.id, { remove: rows });
    }
  } catch (err) {
    console.error(`❌ music-video media pool: forgetting ${keys.length} deleted asset(s) failed: ${err.message}`);
  }
}

// Whether the copy on this machine is gone (or hidden) after a deleteMediaAnywhere result.
const poolCopyGone = (result) => result.status === 'deleted'
  || (result.status === 'deleted-remote' && result.hiddenHere === true)
  || (result.status === 'pending' && result.removedHere === true);

const assetKey = ({ kind, assetId }) => `${kind}:${assetId}`;
const refuseUsed = count => {
  throw new ServerError(`${count} of these ${count === 1 ? 'is' : 'are'} on a shot, being deleted, or not made for this video`,
    { status: 409, code: 'POOL_ASSET_IN_USE' });
};

/**
 * Delete unused stills and clips of a video from the media library (the asset
 * manager's "Delete"): only assets in the video's pool, so a shot's still or
 * clip and media this video never made are refused. Each delete goes to the
 * machine that owns the asset (deleteMediaAnywhere), then the batch is forgotten
 * on every music video (forgetDeletedMusicVideoAssets). Other records using one
 * (Film, Storyboards, Mood Boards, Catalog, ...) refuse the batch with 409
 * MEDIA_IN_USE unless `force`. Resolves `{ deleted, items }`,
 * one result per item with its delete status.
 */
export function deleteMusicVideoPoolAssets(project, items, { force = false } = {}) {
  return deleteAdmittedAssets(async () => {
    const keys = items.map(assetKey);
    const current = await requireProject(project.id);
    const pool = new Set((await getMusicVideoMediaPool(current)).items.map(assetKey));
    const usedAnywhere = await musicVideoUsedKeys();
    const refused = keys.filter(key => !pool.has(key) || usedAnywhere.has(key) || isPoolDeletionReserved(key));
    if (refused.length) refuseUsed(refused.length);
    // Music-video uses are the usedKeys check above; every other record is the cross-app index.
    await assertMediaKeysDeletable(keys, { force, ignoreSources: ['music-video'] });
    return items;
  });
}

/**
 * Delete the file of one take from the media library (the shot card's Delete): files go to the Trash on the machine that
 * owns them. The shot's own selection never blocks it: the slot is left empty. A file any record uses, this shot
 * included, is refused with 409 MEDIA_IN_USE unless `force`. Resolves the deleteMediaAnywhere result, with
 * `{ scene, edit }` once the copy here is gone; without them (a delete waiting for its owner) the take stays.
 */
export async function deleteSceneTakeMedia(id, sceneId, takeId, { force = false } = {}) {
  const project = await requireProject(id);
  const take = project.scenes?.find((scene) => scene.sceneId === sceneId)?.takes?.find((entry) => entry.takeId === takeId);
  if (!take) throw new ServerError('Take not found', { status: 404, code: 'NOT_FOUND' });
  const item = { kind: KIND_OF_SLOT[take.kind], assetId: take.assetId };
  await assertMediaKeysDeletable([assetKey(item)], { force });
  const [{ deleteMediaAnywhere }, { withBackupAssetPublication }] = await Promise.all([
    import('../mediaRemoteDelete.js'), import('../../lib/backupSnapshotBoundary.js')]);
  return withBackupAssetPublication(async () => {
    // A file that is already gone still has to leave the shot.
    const result = await deleteMediaAnywhere(item.kind, item.assetId, { forgetInMusicVideos: false })
      .catch((err) => { if (err?.code === 'NOT_FOUND') return { status: 'deleted' }; throw err; });
    if (!poolCopyGone(result)) return result;
    const dropped = await dropDeletedSceneMedia(id, sceneId, item);
    await forgetDeletedMusicVideoAssets([assetKey(item)]);
    return { ...result, ...dropped };
  });
}

/** Every still and clip a music video shot uses now. */
export const musicVideoUsedKeys = async () => new Set((await listProjects({ stored: true })).flatMap(project => [...usedKeys(project)]));

/**
 * Delete the `{ kind, assetId }` items that `admit()` returns. `admit` runs its in-use checks inside the music video
 * write queue, and no shot can pick an admitted item until its file is gone. `onError(item, err)` returns the result of
 * an item that failed, so the rest of the batch goes on; without it the first failure ends the batch. `recheck(item)` runs
 * right before each file goes and keeps the file (status `in-use`) when it resolves false: only music videos honor the
 * reservation, so another record can pick a file while an earlier one is deleted. `hereOnly` as in deleteMediaAnywhere.
 */
export async function deleteAdmittedAssets(admit, { onError, recheck, hereOnly = false } = {}) {
  const { withBackupAssetPublication } = await import('../../lib/backupSnapshotBoundary.js');
  // Backup admission precedes the project boundary, matching gallery/history
  // deletion; one lease covers physical deletion and project cleanup.
  return withBackupAssetPublication(async () => {
    const { items, releases } = await withProjectMediaMutation(async () => {
      const admitted = await admit();
      // Reserve the entire batch before releasing the write queue for physical deletion.
      return { items: admitted, releases: [...new Set(admitted.map(assetKey))].map(reservePoolDeletion) };
    });
    const results = [];
    const forget = [];
    try {
      const { deleteMediaAnywhere } = await import('../mediaRemoteDelete.js');
      for (const item of items) {
        if (recheck && !(await recheck(item))) {
          results.push({ kind: item.kind, assetId: item.assetId, status: 'in-use', gone: false });
          continue;
        }
        // The owner deletes first; a peer-owned asset is never tombstoned here ahead of it.
        const result = await deleteMediaAnywhere(item.kind, item.assetId, { forgetInMusicVideos: false, hereOnly })
          .catch((err) => {
            if (err?.code === 'NOT_FOUND') return { status: 'deleted' };
            if (onError) return onError(item, err);
            throw err;
          });
        const gone = poolCopyGone(result);
        results.push({ kind: item.kind, assetId: item.assetId, ...result, gone });
        if (gone) forget.push(assetKey(item));
      }
    } finally {
      // Even when a later deletion fails, forget the completed prefix. Keep the
      // failed item's evidence, and let the original error reach the caller.
      try {
        if (forget.length) await withProjectMediaMutation(admitted => forgetDeletedMusicVideoAssets(forget, admitted));
      } finally {
        for (const release of releases) release();
      }
    }
    return { deleted: forget.length, items: results };
  });
}
