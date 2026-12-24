/**
 * Tabletop game records — PostgreSQL/file backend facade with per-record write serialization.
 *
 * Tabletop games are db-primary in normal installs (`db.js`). The
 * collectionStore backend keeps the domain runnable in tests and under the
 * unsupported MEMORY_BACKEND=file development escape hatch.
 */

import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { createDualCollectionStore, createMemoizedDualStore } from '../../lib/dualCollectionStore.js';
import { POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';

const ID_PATTERN = /^tabletop-[A-Za-z0-9-]{1,80}$/;
export const isValidTabletopId = (id) => typeof id === 'string' && ID_PATTERN.test(id);

const { get: store } = createMemoizedDualStore(() => join(PATHS.data, 'tabletop'), (dir) => createDualCollectionStore({
  dir,
  type: 'tabletop',
  schemaVersion: 1,
  idPattern: ID_PATTERN,
  requirement: `Tabletop games require PostgreSQL — ${POSTGRES_SETUP_HINT}`,
  loadDb: () => import('./db.js'),
}));

export const readRaw = async (id) => store().readRaw(id);
export const listRaw = async () => store().listRaw();
export const writeRaw = async (id, record) => store().saveOneNow(id, record);
export const deleteRaw = async (id) => store().deleteOneNow(id);
export const queueTabletopWrite = (id, fn) => store().queueRecordWrite(id, fn);
