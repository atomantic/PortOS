/** Public Brain storage API shared by local features and peer sync. */
import { clearSettingsCache, withLiveSettingsRestore } from './storage/settingsStore.js';
import { brainEvents, clearRecordIndexes, withLiveRecordRestore } from './storage/recordStore.js';

export * from './storage/entityFacades.js';
export * from './storage/peerMerge.js';
export { ensureBrainDir, loadMeta, saveMeta, updateMeta } from './storage/settingsStore.js';
export {
  BRAIN_ENTITY_TYPES, BRAIN_STORE_SCHEMA_VERSION, brainCollectionStores, brainEvents,
  create, generateId, getAll, getById, getRawRecords, listLiveIds, listStoredIds,
  now, query, remove, update, updateMany, updateWith, upsertWithId,
} from './storage/recordStore.js';

export const withLiveRestore = restore => withLiveRecordRestore(() => withLiveSettingsRestore(restore));

/**
 * Invalidate the settings cache and every projection
 * index. Entity store BODIES still read through to disk, so there is no
 * whole-record entity cache to clear.
 */
export function invalidateAllCaches() {
  clearSettingsCache();
  clearRecordIndexes();
  // Live restores replace files without record events. Drop derived caches too,
  // without turning cache invalidation into a write or federation announcement.
  brainEvents.emit('caches:invalidated');
}
