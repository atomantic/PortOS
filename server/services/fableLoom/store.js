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
import { createDualCollectionStore, createMemoizedDualStore } from '../../lib/dualCollectionStore.js';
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
      deleteRaw: (id) => queueMediaWrite(() => cs.deleteOneNow(id)),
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
export const listRaw = async () => store().listRaw();
export const writeRaw = async (id, record) => store().saveOneNow(id, record);
export const deleteRaw = async (id) => store().deleteOneNow(id);
export const queueLoomWrite = (id, fn) => store().queueRecordWrite(id, fn);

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
