/**
 * Pipeline series — storage backend dispatcher (#1015).
 *
 * Delegates PostgreSQL (`pipeline_series`) and dev/test file (`collectionStore`)
 * dispatch, per-id write queuing, sanitization, and verification to
 * `createDualCollectionStore`. Every record write/delete bumps the shared
 * pipeline mutation epoch so federation fingerprints reflect PG-backed edits.
 * `recordDir(id)` always resolves to the on-disk path because
 * `manuscript-review.json` siblings remain file-primary.
 */

import { join } from 'node:path';
import { PATHS } from '../../../lib/fileUtils.js';
import { POSTGRES_SETUP_HINT } from '../../../lib/pgFileFacade.js';
import { createDualCollectionStore, createMemoizedDualStore } from '../../../lib/dualCollectionStore.js';
import { bumpPipelineMutationEpoch } from '../syncEpoch.js';

const TYPE_SCHEMA_VERSION = 1;
const ID_PATTERN = /^ser-[A-Za-z0-9-]+$/;

const memo = createMemoizedDualStore(
  () => join(PATHS.data, 'pipeline-series'),
  (dir, sanitizeRecord) => createDualCollectionStore({
    dir,
    type: 'pipelineSeries',
    schemaVersion: TYPE_SCHEMA_VERSION,
    idPattern: ID_PATTERN,
    validatorName: 'pipelineSeriesStore',
    requirement: `Pipeline series require PostgreSQL — ${POSTGRES_SETUP_HINT}`,
    migrate: async () => {
      const { migrateSeriesToDB } = await import('../../../scripts/migrateSeriesToDB.js');
      await migrateSeriesToDB();
    },
    loadDb: () => import('./db.js'),
    sanitizeRecord,
    onMutate: bumpPipelineMutationEpoch,
    pgVerifyMessage: 'collection "pipelineSeries" @ postgres (#1015)',
    extendFileBackend: ({ cs }) => ({
      listNames: async () => (await cs.loadAll()).filter((r) => !r.deleted)
        .map(({ id, name, updatedAt }) => ({ id, name, updatedAt })),
      listSummaries: async () => (await cs.loadAll()).filter((r) => !r.deleted)
        .map(({ id, name, universeId, logline, coverImage, origin, issueCountTarget, arc, createdAt, updatedAt }) =>
          ({ id, name, universeId, logline, coverImage, origin, issueCountTarget, arc: { shape: arc?.shape }, createdAt, updatedAt })),
    }),
    extendPgBackend: (db) => ({
      listLiveIds: db.listLiveIds,
      listTombstoneIdsBefore: db.listTombstoneIdsBefore,
      listNames: db.listNames,
      listSummaries: db.listSummaries,
    }),
    delegateMethods: ['listLiveIds', 'listTombstoneIdsBefore', 'listNames', 'listSummaries'],
  }),
);

/** Get the series store facade (synchronous — backend selection is deferred into each method). */
export function getSeriesStore(sanitizeRecord) {
  return memo.get(sanitizeRecord);
}

/** Reset the memoized facade — test seam only (does NOT reset the epoch). */
export function _resetSeriesStore() {
  memo.reset();
}
