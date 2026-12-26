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
import {
  compareTabletopSummaries, isValidTabletopId, summarizeRawTabletopGame, TABLETOP_ID_PATTERN,
} from './summary.js';

export { isValidTabletopId };

const summarizeFileRows = (rows) => rows
  .map(summarizeRawTabletopGame)
  .filter(Boolean)
  .sort(compareTabletopSummaries);

const { get: store, reset } = createMemoizedDualStore(() => join(PATHS.data, 'tabletop'), (dir) => createDualCollectionStore({
  dir,
  type: 'tabletop',
  schemaVersion: 1,
  idPattern: TABLETOP_ID_PATTERN,
  requirement: `Tabletop games require PostgreSQL — ${POSTGRES_SETUP_HINT}`,
  loadDb: () => import('./db.js'),
  extendFileBackend: ({ listRaw }) => ({
    listSummaries: async () => summarizeFileRows(await listRaw()),
    listSummaryPage: async ({ limit, offset }) => {
      const summaries = summarizeFileRows(await listRaw());
      return { items: summaries.slice(offset, offset + limit), total: summaries.length };
    },
  }),
  extendPgBackend: (db) => ({
    listSummaries: db.listSummaries,
    listSummaryPage: db.listSummaryPage,
  }),
  delegateMethods: ['listSummaries', 'listSummaryPage'],
}));

export const readRaw = async (id) => store().readRaw(id);
export const listRaw = async () => store().listRaw();
export const listSummaries = async () => store().listSummaries();
export const listSummaryPage = async (page) => store().listSummaryPage(page);
export const writeRaw = async (id, record) => store().saveOneNow(id, record);
export const deleteRaw = async (id) => store().deleteOneNow(id);
export const queueTabletopWrite = (id, fn) => store().queueRecordWrite(id, fn);
export const _resetTabletopBackend = reset;
