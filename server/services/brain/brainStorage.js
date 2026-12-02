/** Public Brain storage API shared by local features and peer sync. */
import { clearLogCaches, withLiveLogRestore } from './storage/logStore.js';
import { brainEvents, clearRecordIndexes, withLiveRecordRestore } from './storage/recordStore.js';

export * from './storage/entityFacades.js';
export * from './storage/peerMerge.js';
export {
  createDigest, createReview, ensureBrainDir, getDigests, getLatestDigest, getLatestReview,
  getReviews, loadMeta, saveMeta, updateMeta,
} from './storage/logStore.js';
export {
  BRAIN_ENTITY_TYPES, BRAIN_STORE_SCHEMA_VERSION, brainCollectionStores, brainEvents,
  create, generateId, getAll, getById, getRawRecords, listLiveIds, listStoredIds,
  now, query, remove, update, updateMany, updateWith, upsertWithId,
} from './storage/recordStore.js';

export const withLiveRestore = restore => withLiveRecordRestore(() => withLiveLogRestore(restore));

/**
 * Invalidate the non-collection caches (meta + JSONL logs) and every projection
 * index. Entity store BODIES still read through to disk, so there is no
 * whole-record entity cache to clear.
 */
export function invalidateAllCaches() {
  clearLogCaches();
  clearRecordIndexes();
  // Live restores replace files without record events. Drop derived caches too,
  // without turning cache invalidation into a write or federation announcement.
  brainEvents.emit('caches:invalidated');
}
