/**
 * Tabletop game records — PostgreSQL/file backend facade with per-record write serialization.
 *
 * Tabletop games are db-primary in normal installs (`db.js`). The
 * collectionStore backend keeps the domain runnable in tests and under the
 * unsupported MEMORY_BACKEND=file development escape hatch.
 */

import { join } from 'path';
import { PATHS } from '../../lib/fileUtils.js';
import { createCollectionStore } from '../../lib/collectionStore.js';
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { createPgFileFacade, resolvePgBackend, POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';

const TYPE_SCHEMA_VERSION = 1;
const ID_PATTERN = /^tabletop-[A-Za-z0-9-]{1,80}$/;
export const isValidTabletopId = (id) => typeof id === 'string' && ID_PATTERN.test(id);

function assertId(id) {
  if (!isValidTabletopId(id)) {
    throw new Error(`tabletop: invalid record id "${id}"`);
  }
}

function makeFileBackend() {
  const collection = createCollectionStore({
    dir: join(PATHS.data, 'tabletop'),
    type: 'tabletop',
    schemaVersion: TYPE_SCHEMA_VERSION,
    idPattern: ID_PATTERN,
  });
  return {
    name: 'file',
    readRaw: (id) => collection.loadOneRaw(id),
    listRaw: () => collection.loadAll(),
    writeRaw: (id, record) => collection.saveOneNow(id, record),
    deleteRaw: (id) => collection.deleteOneNow(id),
  };
}

const facade = createPgFileFacade({
  makeFile: makeFileBackend,
  makePg: () => resolvePgBackend({
    requirement: `Tabletop games require PostgreSQL — ${POSTGRES_SETUP_HINT}`,
    loadDb: () => import('./db.js'),
    makePg: (db) => ({ name: 'postgres', ...db }),
  }),
});

const queueRecordWrite = createRecordWriteQueue(assertId);

export const readRaw = async (id) => {
  assertId(id);
  return (await facade.getBackend()).readRaw(id);
};

export const listRaw = async () => (await facade.getBackend()).listRaw();

export const writeRaw = async (id, record) => {
  assertId(id);
  return (await facade.getBackend()).writeRaw(id, record);
};

export const deleteRaw = async (id) => {
  assertId(id);
  return (await facade.getBackend()).deleteRaw(id);
};

export const queueTabletopWrite = (id, fn) => queueRecordWrite(id, fn);
