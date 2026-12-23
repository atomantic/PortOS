/**
 * One shared read of the archived agent `metadata.json` files behind the CoS
 * Learning tab's stats (#16593): `scanArchivedAgents()` feeds both the feedback
 * stats and the reviewer verdict stats, so opening the tab reads each record once.
 * The PortOS Metrics outputs block shares the cache, reading only recent buckets.
 *
 * Each record is kept between requests as a small projection (its verdicts and,
 * when rated, its feedback, description and precomputed task type), never the
 * whole record: archived metadata can carry megabyte-scale summaries. A new or re-dated
 * index entry is read fresh; any archive write calls `invalidateArchivedRecord`,
 * and targeted invalidations drop only the affected IDs from the cache (falling
 * back to a full reset on an unscoped invalidation or invalidation-history overflow).
 * Concurrent callers at one epoch share a single pass. Nothing is filled until a stat asks.
 */

import { join } from 'node:path';
import { safeJSONParse, tryReadFileStrict } from '../../lib/fileUtils.js';
import { hasValidAgentFeedback, isAgentFeedbackUpdateTarget } from '../../lib/cos/cosAgentFeedback.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { extractTaskType } from '../../lib/taskTypeBucket.js';
import * as cosAgentIndex from './cosAgentIndex.js';

// Bounded fan-out so a long-lived install does not open every metadata file at once.
const ARCHIVE_READ_BATCH_SIZE = 50;
const scanFlight = createSingleFlight({ exclusive: true });
let cache = { epoch: -1, index: null, byId: new Map() };

function invalidationsSince(sinceEpoch) {
  // Minimal test mocks of cosAgentIndex.js may omit archivedRecordInvalidationsSince;
  // check own-property presence so Vitest's strict mock proxy does not throw.
  if (Object.hasOwn(cosAgentIndex, 'archivedRecordInvalidationsSince') && typeof cosAgentIndex.archivedRecordInvalidationsSince === 'function') {
    return cosAgentIndex.archivedRecordInvalidationsSince(sinceEpoch);
  }
  return { reset: sinceEpoch !== cosAgentIndex.archivedRecordCacheEpoch(), ids: [] };
}

/** The task-type bucket a rated run counts under in the feedback stats. */
export function feedbackTaskType(agent) {
  return extractTaskType({
    description: agent?.metadata?.taskDescription,
    metadata: agent?.metadata,
    taskType: agent?.metadata?.taskType,
  });
}

function project(agentId, date, raw) {
  return {
    date,
    verdicts: Array.isArray(raw?.metadata?.reviewVerdicts) ? raw.metadata.reviewVerdicts : null,
    feedbackAgent: hasValidAgentFeedback(raw)
      ? {
        id: raw.id || raw.agentId || agentId,
        feedback: raw.feedback,
        metadata: { taskDescription: raw.metadata?.taskDescription },
        feedbackTaskType: feedbackTaskType(raw),
      }
      : null,
    // The output-quality metric's view of a run the user can rate; absent otherwise.
    ...(isAgentFeedbackUpdateTarget(raw) && {
      ratable: {
        id: raw.id || raw.agentId || agentId,
        completedAt: raw.completedAt,
        feedback: hasValidAgentFeedback(raw)
          ? { rating: raw.feedback.rating, submittedAt: raw.feedback.submittedAt }
          : null,
      },
    }),
  };
}

async function readArchive(since) {
  const startEpoch = cosAgentIndex.archivedRecordCacheEpoch();
  const index = await cosAgentIndex.loadAgentIndex();
  if (cache.index !== index || cache.epoch < 0) {
    cache = { epoch: startEpoch, index, byId: new Map() };
  } else if (cache.epoch !== startEpoch) {
    const { reset, ids } = invalidationsSince(cache.epoch);
    if (reset) {
      cache = { epoch: startEpoch, index, byId: new Map() };
    } else {
      for (const agentId of ids) cache.byId.delete(agentId);
      cache.epoch = startEpoch;
    }
  }
  const { byId } = cache;
  for (const agentId of byId.keys()) if (!index.has(agentId)) byId.delete(agentId);
  const missing = [...index.entries()]
    .filter(([agentId, date]) => (!since || date >= since) && byId.get(agentId)?.date !== date);
  let unreadable = 0;
  for (let i = 0; i < missing.length; i += ARCHIVE_READ_BATCH_SIZE) {
    await Promise.all(missing.slice(i, i + ARCHIVE_READ_BATCH_SIZE).map(async ([agentId, date]) => {
      const { ok, value } = await tryReadFileStrict(join(cosAgentIndex.getAgentDir(agentId, date), 'metadata.json'));
      // Unreadable or unparseable is counted, not cached, so it is retried next time;
      // an absent file is cached as a record with nothing to contribute.
      if (!ok) { unreadable++; return; }
      const raw = value ? safeJSONParse(value, null, { allowArray: false }) : null;
      if (value && !raw) { unreadable++; return; }
      byId.set(agentId, project(agentId, date, raw));
    }));
  }
  // If an invalidation landed while this pass was in flight, drop any invalidated
  // entries (or the whole cache on a full reset) so stale bytes are never retained,
  // and leave cache.epoch at startEpoch so the next reader re-reads them.
  const midScan = invalidationsSince(startEpoch);
  if (midScan.reset) {
    if (cache.byId === byId) cache = { epoch: -1, index: null, byId: new Map() };
  } else if (midScan.ids.length > 0) {
    for (const agentId of midScan.ids) byId.delete(agentId);
  }
  return { byId, unreadable };
}

/**
 * `{ byId: Map<agentId, { date, verdicts, feedbackAgent, ratable? }>, unreadable }`,
 * where `unreadable` counts archived records that could not be read on this pass.
 * `since` (a `YYYY-MM-DD` bucket) limits which records are read; `byId` may still
 * hold older ones an earlier pass cached, so a windowed caller filters on `date`.
 */
export function scanArchivedAgents({ since = null } = {}) {
  return scanFlight.run(`${cosAgentIndex.archivedRecordCacheEpoch()}:${since}`, () => readArchive(since));
}
