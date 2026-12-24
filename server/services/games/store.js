/**
 * Game records — PostgreSQL/file backend facade.
 *
 * Games are db-primary in normal installs. The collectionStore backend keeps
 * the domain runnable in tests and under the unsupported MEMORY_BACKEND=file
 * development escape hatch. Compiled manifest assets live beside the record
 * directory under data/games/<id>/manifests on both backends.
 */

import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { emitToOperators } from '../socketIo.js';
import { createDualCollectionStore, createMemoizedDualStore } from '../../lib/dualCollectionStore.js';
import { POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';

const ID_PATTERN = /^game-[A-Za-z0-9-]{1,80}$/;
export const isValidGameId = (id) => typeof id === 'string' && ID_PATTERN.test(id);

const { get: store } = createMemoizedDualStore(() => join(PATHS.data, 'games'), (dir) => createDualCollectionStore({
  dir,
  type: 'games',
  schemaVersion: 1,
  idPattern: ID_PATTERN,
  requirement: `Games require PostgreSQL — ${POSTGRES_SETUP_HINT}`,
  loadDb: () => import('./db.js'),
  pgVerifyMessage: 'collection "games" @ postgres (#3177)',
}));

export const readRaw = async (id) => store().readRaw(id);
export const listRaw = async () => store().listRaw();
export const writeRaw = async (id, record) => store().saveOneNow(id, record);
export const deleteRaw = async (id) => store().deleteOneNow(id);
export const queueGameWrite = (id, fn) => store().queueRecordWrite(id, fn);

export const gameRecordDir = (id) => {
  const facade = store();
  facade.assertId(id);
  return facade.recordDir(id);
};

/** Announce a committed Game write so every open Games page reconciles (#23072). */
export const notifyGameChanged = (id, change) => emitToOperators('games:changed', { id, change });

export const verifySchemaVersion = async () => {
  const facade = store();
  await facade.prepare();
  return facade.verifySchemaVersion();
};
