/**
 * FableLoom records — PostgreSQL/file backend facade.
 *
 * Looms are db-primary in normal installs (`fableloom_stories`). The
 * collectionStore backend keeps the domain runnable in tests and under the
 * unsupported MEMORY_BACKEND=file development escape hatch — same split as
 * games (server/services/games/store.js). Federation is backend-neutral and
 * operates through the sanitized record lifecycle above this facade.
 */

import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { createDualCollectionStore, createMemoizedDualStore, recordCommittedBatchIds } from '../../lib/dualCollectionStore.js';
import { POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';

const ID_PATTERN = /^loom-[A-Za-z0-9-]{1,80}$/;
export const isValidLoomId = (id) => typeof id === 'string' && ID_PATTERN.test(id);

const { get: store, reset } = createMemoizedDualStore(() => join(PATHS.data, 'fableloom'), (dir) => createDualCollectionStore({
  dir,
  type: 'fableloom',
  schemaVersion: 1,
  idPattern: ID_PATTERN,
  requirement: `FableLoom requires PostgreSQL — ${POSTGRES_SETUP_HINT}`,
  loadDb: () => import('./db.js'),
  validatorName: 'fableLoom',
  extendFileBackend: ({ cs, listRaw }) => {
    // Media retirement holds a collection-wide snapshot while record writes wait.
    const queueMediaWrite = createFileWriteQueue();
    return {
      listSummaries: async () => (await listRaw()).map((fileRecord) => ({ fileRecord })),
      withMediaReferences: (work) => queueMediaWrite(async () => work((await listRaw()).filter(r => r?.deleted !== true))),
      writeRaw: (id, record) => queueMediaWrite(() => cs.saveOneNow(id, record)),
      writeRawMany: (entries) => queueMediaWrite(async () => {
        const deduped = new Map(entries);
        const committedIds = [];
        try {
          for (const [id, record] of deduped) {
            await cs.saveOneNow(id, record);
            committedIds.push(id);
          }
        } catch (err) {
          recordCommittedBatchIds(err, committedIds);
          throw err;
        }
        return [...deduped.values()];
      }),
      deleteRaw: (id) => queueMediaWrite(() => cs.deleteOneNow(id)),
      deleteRawMany: (ids) => queueMediaWrite(async () => {
        const committedIds = [];
        try {
          for (const id of new Set(ids)) {
            await cs.deleteOneNow(id);
            committedIds.push(id);
          }
        } catch (err) {
          recordCommittedBatchIds(err, committedIds);
          throw err;
        }
      }),
    };
  },
  extendPgBackend: (db) => ({
    listSummaries: db.listSummaries,
    withMediaReferences: db.withMediaReferences,
    listLiveIds: db.listLiveIds,
    listTombstoneIdsBefore: db.listTombstoneIdsBefore,
  }),
  delegateMethods: ['listSummaries', 'withMediaReferences', 'listLiveIds', 'listTombstoneIdsBefore'],
}));

export const readRaw = async (id) => store().readRaw(id);
export const readRawMany = async (ids) => store().readRawMany(ids);
export const listRaw = async () => store().listRaw();
export const writeRaw = async (id, record) => store().saveOneNow(id, record);
export const writeRawMany = async (entries) => store().saveManyNow(entries);
export const deleteRaw = async (id) => store().deleteOneNow(id);
export const deleteRawMany = async (ids) => store().deleteManyNow(ids);
export const queueLoomWrite = (id, fn) => store().queueRecordWrite(id, fn);
export const queueLoomBatch = (ids, fn) => store().queueRecordBatch(ids, fn);

/** All records, including tombstones, for the tombstone sweep. */
export const listIds = async () => store().listIds();
export const listLiveIds = async () => store().listLiveIds();
export const listTombstoneIdsBefore = async (beforeMs) => store().listTombstoneIdsBefore(beforeMs);

export const listSummaries = async (options) => store().listSummaries(options);
export const withLoomMediaReferences = async (work) => store().withMediaReferences(work);

export const _resetFableLoomBackend = reset;

export const verifySchemaVersion = async () => {
  const facade = store();
  await facade.prepare();
  return facade.verifySchemaVersion();
};
