/**
 * Story Builder sessions — storage backend dispatcher (#1016).
 *
 * Delegates PostgreSQL (`story_builder_sessions`) and dev/test file
 * (`collectionStore`) dispatch, per-id write queuing, sanitization, and
 * verification to `createDualCollectionStore`. Every record write/delete bumps
 * the shared `storyBuilder` change token so federation fingerprints reflect
 * PG-backed edits.
 */

import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';
import { createDualCollectionStore, createMemoizedDualStore } from '../../lib/dualCollectionStore.js';
import { bumpChangeToken, getChangeToken } from '../changeToken.js';

const TYPE_SCHEMA_VERSION = 1;
const ID_PATTERN = /^stb-[A-Za-z0-9-]+$/;

/** Current Story Builder mutation epoch — folded into dataSync's fingerprint. */
export function getStoryBuilderMutationEpoch() {
  return getChangeToken('storyBuilder');
}

const memo = createMemoizedDualStore(
  () => join(PATHS.data, 'story-builder'),
  (dir, sanitizeRecord) => createDualCollectionStore({
    dir,
    type: 'storyBuilder',
    schemaVersion: TYPE_SCHEMA_VERSION,
    idPattern: ID_PATTERN,
    validatorName: 'storyBuilderStore',
    requirement: `Story Builder requires PostgreSQL — ${POSTGRES_SETUP_HINT}`,
    migrate: async () => {
      const { migrateStoryBuilderToDB } = await import('../../scripts/migrateStoryBuilderToDB.js');
      await migrateStoryBuilderToDB();
    },
    loadDb: () => import('./db.js'),
    sanitizeRecord,
    onMutate: () => bumpChangeToken('storyBuilder'),
    pgVerifyMessage: 'collection "storyBuilder" @ postgres (#1016)',
  }),
);

/** Get the Story Builder store facade (synchronous — backend selection is deferred into each method). */
export function getStoryBuilderStore(sanitizeRecord) {
  return memo.get(sanitizeRecord);
}

/** Reset the memoized facade — test seam only (does NOT reset the epoch). */
export function _resetStoryBuilderStore() {
  memo.reset();
}
