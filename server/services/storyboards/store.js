/**
 * Storyboard records — PostgreSQL/file backend facade.
 *
 * Storyboards are db-primary (`storyboards`). The collectionStore backend
 * keeps the domain runnable in tests and under the unsupported
 * MEMORY_BACKEND=file development escape hatch — the same split as FableLoom
 * (services/fableLoom/store.js).
 */

import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { createDualCollectionStore, createMemoizedDualStore } from '../../lib/dualCollectionStore.js';
import { POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';
import { sanitizeStoryboard, summarizeStoryboard } from '../../lib/storyboard/storyboardRecord.js';
import { STORYBOARD_ID_PATTERN } from '../../lib/storyboard/storyboardVocabulary.js';

function summarizeRows(rows) {
  return rows.map(sanitizeStoryboard).filter((board) => board && !board.deleted).map(summarizeStoryboard);
}

const { get: store } = createMemoizedDualStore(() => join(PATHS.data, 'storyboards'), (dir) => createDualCollectionStore({
  dir,
  type: 'storyboards',
  schemaVersion: 1,
  idPattern: STORYBOARD_ID_PATTERN,
  requirement: `Storyboards require PostgreSQL — ${POSTGRES_SETUP_HINT}`,
  loadDb: () => import('./db.js'),
  extendFileBackend: ({ listRaw }) => ({
    listIds: async () => (await listRaw()).filter((r) => typeof r.id === 'string').map((r) => r.id),
    listSummaries: async () => summarizeRows(await listRaw()),
    listSummaryPage: async ({ limit, offset }) => {
      const live = (await listRaw()).filter((r) => r.deleted !== true)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || String(a.id).localeCompare(String(b.id)));
      return { items: summarizeRows(live.slice(offset, offset + limit)), total: live.length };
    },
  }),
  extendPgBackend: (db) => ({
    listSummaries: db.listSummaries,
    listSummaryPage: db.listSummaryPage,
    listLiveIds: db.listLiveIds,
    listTombstoneIdsBefore: db.listTombstoneIdsBefore,
  }),
  delegateMethods: ['listSummaries', 'listSummaryPage', 'listLiveIds', 'listTombstoneIdsBefore'],
}));

export const readRaw = async (id) => store().readRaw(id);
export const readRawMany = async (ids) => store().readRawMany(ids);
export const listRaw = async () => store().listRaw();
export const writeRaw = async (id, record) => store().saveOneNow(id, record);
export const writeRawMany = async (entries) => store().saveManyNow(entries);
export const deleteRaw = async (id) => store().deleteOneNow(id);
export const deleteRawMany = async (ids) => store().deleteManyNow(ids);
export const queueStoryboardWrite = (id, fn) => store().queueRecordWrite(id, fn);
export const queueStoryboardBatch = (ids, fn) => store().queueRecordBatch(ids, fn);

/** All records, including tombstones, for the tombstone sweep. */
export const listIds = async () => store().listIds();
export const listLiveIds = async () => store().listLiveIds();
export const listTombstoneIdsBefore = async (beforeMs) => store().listTombstoneIdsBefore(beforeMs);

export const listSummaries = async () => store().listSummaries();

/** `{ items, total }` for one live page; PostgreSQL bounds it in SQL (#17475). */
export const listSummaryPage = async (page) => store().listSummaryPage(page);
