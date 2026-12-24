/** Public Brain storage API shared by local features and peer sync. */
import { clearSettingsCache } from './storage/settingsStore.js';
import { clearRecordIndexes } from './storage/recordStore.js';

export * from './storage/entityFacades.js';
export * from './storage/peerMerge.js';
export { ensureBrainDir, loadMeta, saveMeta, updateMeta } from './storage/settingsStore.js';
export {
  BRAIN_ENTITY_TYPES, BRAIN_STORE_SCHEMA_VERSION, brainCollectionStores, brainEvents,
  create, generateId, getAll, getById, getByIdStrict, getRawRecords, listLiveIds, listStoredIds,
  now, query, remove, update, updateMany, updateWith, upsertWithId,
} from './storage/recordStore.js';

/** Test seam: drop the settings cache and every projection index after a test replaced the files. */
export function invalidateAllCaches() {
  clearSettingsCache();
  clearRecordIndexes();
}
