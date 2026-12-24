/** Keep a pool asset reserved between its last selection check and physical deletion. */
import { TAKE_SLOT } from '../../lib/musicVideo/musicVideoLayers.js';
import { ServerError } from '../../lib/errorHandler.js';

export const KIND_OF_SLOT = { image: 'image', endImage: 'image', video: 'video' };

export const usedKeys = (project) => new Set((project?.scenes || []).flatMap((scene) => Object.entries(TAKE_SLOT)
  .map(([slot, field]) => (scene[field] ? `${KIND_OF_SLOT[slot]}:${scene[field]}` : null)).filter(Boolean)));

/** The slots using `key`, as `project/scene/field` names. */
export const slotsUsing = (project, key) => (project?.scenes || []).flatMap((scene) => Object.entries(TAKE_SLOT)
  .filter(([slot, field]) => scene[field] && `${KIND_OF_SLOT[slot]}:${scene[field]}` === key)
  .map(([, field]) => `${project.id}/${scene.sceneId}/${field}`));

const deletingPoolKeys = new Map();
export const isPoolDeletionReserved = key => deletingPoolKeys.has(key);

/**
 * Called during project write admission. `heldBy` names the slots (`slotsUsing`) that already use the key and may keep it,
 * so their projects still save; any other slot is refused. Empty when the caller checked that no shot uses the key.
 */
export function reservePoolDeletion(key, heldBy = []) {
  deletingPoolKeys.set(key, new Set(heldBy));
  return () => deletingPoolKeys.delete(key);
}

/** The same store boundary covers local edits and incoming peer records. */
export function assertPoolDeletionAllowsSave(project) {
  if (project.deleted) return;
  if ([...deletingPoolKeys].some(([key, heldBy]) => slotsUsing(project, key).some((slot) => !heldBy.has(slot)))) {
    throw new ServerError('A shot selects an asset being deleted from the music video pool', { status: 409, code: 'POOL_ASSET_IN_USE' });
  }
}
