/** Keep a pool asset reserved between its last selection check and physical deletion. */
import { TAKE_SLOT } from '../../lib/musicVideo/musicVideoLayers.js';
import { ServerError } from '../../lib/errorHandler.js';

export const KIND_OF_SLOT = { image: 'image', endImage: 'image', video: 'video' };

export const usedKeys = (project) => new Set((project?.scenes || []).flatMap((scene) => Object.entries(TAKE_SLOT)
  .map(([slot, field]) => (scene[field] ? `${KIND_OF_SLOT[slot]}:${scene[field]}` : null)).filter(Boolean)));

const deletingPoolKeys = new Set();
export const isPoolDeletionReserved = key => deletingPoolKeys.has(key);

/** Called during project write admission, after checking that no shot uses the key. */
export function reservePoolDeletion(key) {
  deletingPoolKeys.add(key);
  return () => deletingPoolKeys.delete(key);
}

/** The same store boundary covers local edits and incoming peer records. */
export function assertPoolDeletionAllowsSave(project) {
  if (deletingPoolKeys.size && !project.deleted && [...usedKeys(project)].some(isPoolDeletionReserved)) {
    throw new ServerError('A shot selects an asset being deleted from the music video pool', { status: 409, code: 'POOL_ASSET_IN_USE' });
  }
}
