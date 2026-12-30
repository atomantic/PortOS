/**
 * Pipeline issues — storage backend dispatcher (#1015).
 *
 * Delegates PostgreSQL (`pipeline_issues`) and dev/test file (`collectionStore`)
 * dispatch, sanitization, ID validation, and verification to
 * `createDualCollectionStore`. Every record write/delete bumps the shared
 * pipeline mutation epoch so federation fingerprints reflect PG-backed edits.
 */

import { join } from 'node:path';
import { PATHS } from '../../../lib/fileUtils.js';
import { POSTGRES_SETUP_HINT } from '../../../lib/pgFileFacade.js';
import { createFileWriteQueue } from '../../../lib/fileWriteQueue.js';
import {
  createDualCollectionStore,
  createMemoizedDualStore,
  isTombstoneBefore,
} from '../../../lib/dualCollectionStore.js';
import { TEXT_STAGE_IDS } from '../../../lib/pipeline/pipelineStages.js';
import { bumpPipelineMutationEpoch } from '../syncEpoch.js';
import {
  ISSUE_STATUSES,
  ISSUE_TITLE_MAX,
  ISSUE_SERIES_ID_MAX,
} from '../../../lib/pipeline/pipelineIssueConfig.js';
import { isStr, trimTo } from '../../../lib/textUtils.js';
import { mirrorTimestamp } from '../../../lib/pgTimestamp.js';

// Chronological sort key matching PostgreSQL's `updated_at` TIMESTAMPTZ mirror
// column (`mirrorTimestamp(updatedAt, mirrorTimestamp(createdAt, fallbackNow))`).
// Intentional: orders timezone offsets and noncanonical ISO formats by actual
// instant rather than lexical string order.
export const recentSummarySortMs = (raw, fallbackNow) => {
  const createdAt = mirrorTimestamp(raw?.createdAt, fallbackNow);
  return Date.parse(mirrorTimestamp(raw?.updatedAt, createdAt));
};

// Scalar-only summary projection matching `sanitizeIssue` validity, defaults,
// and timestamp fallback so the file backend has exact parity with SQL before
// status filtering, counting, sorting, and limiting.
export const sanitizeRecentSummary = (raw, fallbackNow) => {
  if (!raw || typeof raw !== 'object' || raw.deleted === true) return null;
  if (!isStr(raw.id) || !raw.id) return null;
  const seriesId = trimTo(raw.seriesId, ISSUE_SERIES_ID_MAX);
  if (!seriesId) return null;
  const title = trimTo(raw.title, ISSUE_TITLE_MAX);
  if (!title) return null;
  const createdAt = isStr(raw.createdAt) ? raw.createdAt : fallbackNow;
  return {
    id: raw.id,
    seriesId,
    number: Number.isFinite(raw.number) ? Math.max(0, Math.floor(raw.number)) : 0,
    title,
    status: ISSUE_STATUSES.includes(raw.status) ? raw.status : 'draft',
    updatedAt: isStr(raw.updatedAt) ? raw.updatedAt : createdAt,
  };
};

const extractIssueCover = (stages) => {
  if (!stages || typeof stages !== 'object' || Array.isArray(stages)) return null;
  const comicPages = stages.comicPages;
  if (!comicPages || typeof comicPages !== 'object' || Array.isArray(comicPages)) return null;
  const cover = comicPages.cover;
  return cover && typeof cover === 'object' && !Array.isArray(cover) ? cover : null;
};

const hasStageTextContent = (stages) => {
  if (!stages || typeof stages !== 'object' || Array.isArray(stages)) return false;
  return TEXT_STAGE_IDS.some((stageId) => {
    const stage = stages[stageId];
    if (!stage || typeof stage !== 'object' || Array.isArray(stage)) return false;
    return (typeof stage.input === 'string' && stage.input.trim().length > 0)
      || (typeof stage.output === 'string' && stage.output.trim().length > 0);
  });
};

const projectIssueSummary = (r) => ({
  id: r.id,
  seriesId: r.seriesId,
  number: r.number,
  title: r.title,
  status: r.status,
  seasonId: r.seasonId,
  arcPosition: r.arcPosition,
  arcRole: r.arcRole,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
  deleted: r.deleted,
  ephemeral: r.ephemeral,
  cover: extractIssueCover(r.stages),
  hasTextContent: hasStageTextContent(r.stages),
});

// Strip history before file-backend sanitization; PG already removes it in
// SQL. Detail, exports, and inbound merge need full records. Sanitized lean
// lists still expose runHistory: [].
export const stripRunHistoryFromIssue = (issue) => {
  if (!issue || typeof issue !== 'object' || !issue.stages) return issue;
  const strippedStages = {};
  for (const [stageId, stage] of Object.entries(issue.stages)) {
    strippedStages[stageId] = stage?.runHistory?.length ? { ...stage, runHistory: [] } : stage;
  }
  return { ...issue, stages: strippedStages };
};

const TYPE_SCHEMA_VERSION = 1;
const ID_PATTERN = /^iss-[A-Za-z0-9-]+$/;

const memo = createMemoizedDualStore(
  () => join(PATHS.data, 'pipeline-issues'),
  (dir, sanitizeRecord) => {
    // Single-tail type-index queue retained for collection-store callers;
    // issue service mutations share the per-series and per-id tails in issuesShared.
    const queueTypeIndexWrite = createFileWriteQueue();
    const base = createDualCollectionStore({
      dir,
      type: 'pipelineIssues',
      schemaVersion: TYPE_SCHEMA_VERSION,
      idPattern: ID_PATTERN,
      validatorName: 'pipelineIssuesStore',
      requirement: `Pipeline issues require PostgreSQL — ${POSTGRES_SETUP_HINT}`,
      migrate: async () => {
        const { migrateIssuesToDB } = await import('../../../scripts/migrateIssuesToDB.js');
        await migrateIssuesToDB();
      },
      loadDb: () => import('./db.js'),
      sanitizeRecord,
      onMutate: bumpPipelineMutationEpoch,
      pgVerifyMessage: 'collection "pipelineIssues" @ postgres (#1015)',
      extendFileBackend: ({ cs, listRaw }) => ({
        listIds: async ({ includeDeleted = true } = {}) => {
          const ids = await cs.listIds();
          if (includeDeleted) return ids;
          const records = await Promise.all(ids.map((id) => cs.loadOneRaw(id)));
          return ids.filter((_, i) => records[i] != null && records[i].deleted !== true);
        },
        getDeletionStatus: async (id) => {
          const record = await cs.loadOneRaw(id);
          return record ? record.deleted === true : null;
        },
        listSeriesIdsForIssues: async (ids) => {
          const parents = new Set();
          for (const id of ids) {
            const issue = await cs.loadOneRaw(id);
            if (issue) parents.add(issue.seriesId);
          }
          return [...parents];
        },
        listLiveIssueSeriesIds: async () => [...new Set((await cs.loadAll()).filter((r) => !r.deleted).map((r) => r.seriesId))],
        listTombstoneIdsBefore: async (beforeMs) => (await cs.loadAll()).filter((r) => isTombstoneBefore(r, beforeMs)).map((r) => r.id),
        deleteTombstonesBefore: async (ids, beforeMs) => {
          const removed = [];
          for (const id of ids) {
            await cs.queueRecordWrite(id, async () => {
              if (!isTombstoneBefore(await cs.loadOneRaw(id), beforeMs)) return;
              await cs.deleteOneNow(id);
              removed.push(id);
            });
          }
          return removed;
        },
        listRawBySeries: async (seriesId) => (await listRaw()).filter((r) => r.seriesId === seriesId),
        listRawBySeriesIds: async (seriesIds) => {
          if (seriesIds.length === 0) return [];
          const wanted = new Set(seriesIds);
          return (await listRaw()).filter((r) => wanted.has(r.seriesId));
        },
        listSummariesBySeries: async (seriesId) => (await listRaw())
          .filter((r) => r && typeof r === 'object' && r.deleted !== true && r.seriesId === seriesId)
          .map(projectIssueSummary),
        listRecentSummaries: async ({ limit = 10, statuses = null } = {}) => {
          if (Array.isArray(statuses) && statuses.length === 0) return { items: [], total: 0 };
          const safeLimit = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 10));
          const fallbackNow = new Date().toISOString();
          const live = (await listRaw())
            .map((r) => {
              const summary = sanitizeRecentSummary(r, fallbackNow);
              return summary ? { summary, sortMs: recentSummarySortMs(r, fallbackNow) } : null;
            })
            .filter(Boolean);
          const matching = Array.isArray(statuses)
            ? live.filter(({ summary }) => statuses.includes(summary.status))
            : live;
          const head = [...matching]
            .sort((a, b) => (b.sortMs - a.sortMs) || b.summary.id.localeCompare(a.summary.id))
            .slice(0, safeLimit)
            .map(({ summary }) => summary);
          return {
            items: head,
            total: matching.length,
          };
        },
        writeRaw: (id, record) => cs.saveOne(id, record),
      }),
      extendPgBackend: (db) => ({
        getDeletionStatus: db.getDeletionStatus,
        listLiveIssueSeriesIds: db.listLiveIssueSeriesIds,
        listSeriesIdsForIssues: db.listSeriesIdsForIssues,
        listTombstoneIdsBefore: db.listTombstoneIdsBefore,
        deleteTombstonesBefore: db.deleteTombstonesBefore,
        listRawBySeries: db.listRawBySeries,
        listRawBySeriesIds: db.listRawBySeriesIds,
        listSummariesBySeries: db.listSummariesBySeries,
        listRecentSummaries: db.listRecentSummaries,
      }),
      delegateMethods: [
        'listSeriesIdsForIssues', 'getDeletionStatus', 'listLiveIssueSeriesIds',
        'listTombstoneIdsBefore', 'deleteTombstonesBefore',
        'listRaw', 'listRawBySeries', 'listRawBySeriesIds', 'listSummariesBySeries', 'listRecentSummaries',
      ],
    });

    const sanitizeList = (raw, { withHistory = true } = {}) => raw
      .map((r) => base.sanitize(withHistory ? r : stripRunHistoryFromIssue(r)))
      .filter((r) => r != null);

    return {
      ...base,
      deleteTombstonesBefore: async (ids, beforeMs) => {
        const removed = await base.deleteTombstonesBefore(ids, beforeMs);
        if (removed.length) bumpPipelineMutationEpoch();
        return removed;
      },
      loadAll: async (options) => sanitizeList(await base.listRaw(options), options),
      loadAllForSeries: async (seriesId, options) => sanitizeList(await base.listRawBySeries(seriesId, options), options),
      loadAllForSeriesIds: async (seriesIds, options) => sanitizeList(await base.listRawBySeriesIds(seriesIds, options), options),
      deleteOne: base.deleteOneNow, // issues delete from inside queueTypeIndexWrite / Promise.all batches
      queueTypeIndexWrite,
    };
  },
);

/** Get the issues store facade (synchronous — backend selection is deferred into each method). */
export function getIssuesStore(sanitizeRecord) {
  return memo.get(sanitizeRecord);
}

/** Reset the memoized facade — test seam only (does NOT reset the epoch). */
export function _resetIssuesStore() {
  memo.reset();
}
