/**
 * Universe Builder — storage backend dispatcher (#1014).
 *
 * Delegates PostgreSQL (`universes` + `universe_runs`) and dev/test file
 * (`collectionStore`) dispatch, per-id write queuing, sanitization, and
 * verification to `createDualCollectionStore`. Record writes/deletes bump the
 * `universe` change token for federation invisibility; local-only render-history
 * runs serialize on a dedicated single-tail queue and deliberately do NOT bump
 * the sync epoch.
 */

import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { createDualCollectionStore, createMemoizedDualStore } from '../../lib/dualCollectionStore.js';
import { bumpChangeToken, getChangeToken } from '../changeToken.js';

const TYPE_SCHEMA_VERSION = 5;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** True when `id` matches the universe record-id allowlist (collectionStore parity). */
export const isValidUniverseId = (id) => typeof id === 'string' && ID_PATTERN.test(id);

/** Current universe mutation epoch — folded into dataSync's fingerprint. */
export function getUniverseMutationEpoch() {
  return getChangeToken('universe');
}

const runsOf = (ti) => (Array.isArray(ti.config?.runs) ? ti.config.runs : []);

const memo = createMemoizedDualStore(
  () => join(PATHS.data, 'universes'),
  (dir, sanitizeRecord) => {
    // Single-tail queue for local-only run-log writes (append / cascade-remove).
    const queueRunWrite = createFileWriteQueue();
    const base = createDualCollectionStore({
      dir,
      type: 'universes',
      schemaVersion: TYPE_SCHEMA_VERSION,
      idPattern: ID_PATTERN,
      validatorName: 'universeStore',
      requirement: `Universe Builder requires PostgreSQL — ${POSTGRES_SETUP_HINT}`,
      migrate: async () => {
        const { migrateUniversesToDB } = await import('../../scripts/migrateUniversesToDB.js');
        await migrateUniversesToDB();
      },
      loadDb: () => import('./db.js'),
      sanitizeRecord,
      onMutate: () => bumpChangeToken('universe'),
      pgVerifyMessage: 'collection "universes" @ postgres (#1014)',
      extendFileBackend: ({ cs, listRaw }) => ({
        countUniverses: async ({ includeDeleted = false } = {}) => {
          const records = await listRaw();
          return includeDeleted ? records.length : records.filter((r) => r?.deleted !== true).length;
        },
        listNames: async () => (await listRaw())
          .filter((r) => r && r.deleted !== true)
          .map((r) => ({ id: r.id, name: r.name, createdAt: r.createdAt })),
        listSummaries: async () => (await listRaw())
          .filter((r) => r && r.deleted !== true)
          .map((legacyRecord) => ({ legacyRecord })),
        listStyles: async () => (await listRaw())
          .filter((r) => r && r.deleted !== true)
          .map((r) => ({
            id: r.id,
            name: r.name,
            influences: r.influences,
            visualProfile: r.visualProfile,
            stylePrompt: r.stylePrompt,
            negativePrompt: r.negativePrompt,
            createdAt: r.createdAt,
          })),
        loadRuns: async (universeId = null) => {
          const ti = await cs.loadTypeIndex();
          const runs = runsOf(ti);
          const scoped = universeId ? runs.filter((r) => r?.universeId === universeId) : runs;
          // Match PG `created_at DESC, id DESC` order; copy before sorting.
          return [...scoped].sort((a, b) =>
            (b?.createdAt || '').localeCompare(a?.createdAt || '')
            || (b?.id || '').localeCompare(a?.id || ''));
        },
        appendRun: async (run) => {
          const ti = await cs.loadTypeIndex();
          const runs = [...runsOf(ti), run];
          const capped = runs.length > 200 ? runs.slice(-200) : runs;
          await cs.saveTypeIndex({ config: { runs: capped } });
        },
        removeRunsForUniverses: async (universeIds) => {
          const drop = new Set(universeIds || []);
          const ti = await cs.loadTypeIndex();
          const filtered = runsOf(ti).filter((r) => !drop.has(r?.universeId));
          await cs.saveTypeIndex({ config: { runs: filtered } });
        },
      }),
      extendPgBackend: (db) => ({
        listLiveIds: db.listLiveIds,
        listTombstoneIdsBefore: db.listTombstoneIdsBefore,
        countUniverses: db.countUniverses,
        listNames: db.listNames,
        listSummaries: db.listSummaries,
        listStyles: db.listStyles,
        loadRuns: db.loadRuns,
        appendRun: db.appendRun,
        removeRunsForUniverses: db.removeRunsForUniverses,
      }),
      delegateMethods: [
        'listLiveIds', 'listTombstoneIdsBefore', 'listRaw',
        'countUniverses', 'listNames', 'listSummaries', 'listStyles',
        'loadRuns', 'appendRun', 'removeRunsForUniverses',
      ],
    });

    return {
      ...base,
      writeRecord: base.saveOneNow,
      transactionCommitted: () => bumpChangeToken('universe'),
      deleteRecord: base.deleteOneNow,
      appendRun: (run) => queueRunWrite(() => base.appendRun(run)),
      removeRunsForUniverses: (ids) => queueRunWrite(() => base.removeRunsForUniverses(ids)),
    };
  },
);

/** Get the universe store facade (synchronous — backend selection is deferred into each method). */
export function getUniverseStore(sanitizeRecord) {
  return memo.get(sanitizeRecord);
}

/** Reset the memoized facade — test seam only (does NOT reset the epoch). */
export function _resetUniverseStore() {
  memo.reset();
}
