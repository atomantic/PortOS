/**
 * Sync Orchestrator
 *
 * Unified coordinator for all data sync between PortOS peer instances.
 * Supports per-category sync: brain, memory, catalog, goals, character,
 * digitalTwin, meatspace, and media categories. Maintains per-peer cursors
 * and triggers sync on peer connect + interval.
 *
 * Status/coverage live in `dataSync/statusAndCoverage.js`, delta executors in
 * `dataSync/deltaSync.js`, snapshot executors in `dataSync/snapshotSync.js`,
 * peer HTTP/schema-gap helpers in `dataSync/peerSyncHttp.js`, and periodic
 * scheduler/GC loops in `dataSync/scheduler.js`. All public exports are
 * preserved here for callers.
 */

import { logFailureWithStack } from '../lib/failureLogging.js';
import { isNonBlankStr } from '../lib/textUtils.js';
import { instanceEvents } from './instanceEvents.js';
import { peerLogLabel, resolveEffectiveCategories } from './instances.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from './instanceIdentity.js';
import { peerRealtimeSyncSince } from './peer/peerSocketRelay.js';
import { pullMissingCatalogMediaBytes } from './catalog/catalogMediaBytesSync.js';
import * as dataSync from './dataSync.js';
import { getBackendName } from './memory/memoryBackend.js';
import { getPostgresCursorGeneration, readCursors, withCursors } from './syncCursors.js';
import { isPlainObjectShallow } from './dataSync/peerSyncHttp.js';
import { syncBrainFromPeer, syncMemoryFromPeer, syncCatalogFromPeer, detectCursorReset } from './dataSync/deltaSync.js';
import { syncDataCategoryFromPeer } from './dataSync/snapshotSync.js';
import { SYNC_INTERVAL_MS, createSyncScheduler } from './dataSync/scheduler.js';

export { getSyncStatus, categoriesCoveredByPeerSync } from './dataSync/statusAndCoverage.js';
export { BRAIN_TOMBSTONE_SWEEP_INTERVAL_MS } from './dataSync/scheduler.js';

// Categories whose changes reach peers as realtime frames (peerSyncEvents.js).
// From a peer with a live subscription the periodic tick re-pulls their
// snapshot only about this often as a safety net for missed frames.
export const SAFETY_NET_INTERVAL_MS = 5 * 60 * 1000;
const SAFETY_NET_CATEGORIES = new Set(['videoHistory']);

const syncingPeers = new Set();
// instanceId → Map<category, ms>: when the last converged snapshot of a
// safety-net category started in this process.
const safetyNetSyncedAt = new Map();

// Keep the persisted failure string bounded — cursors.json is rewritten every
// sync cycle, and the stack already went to stderr via logFailureWithStack.
const SYNC_ERROR_MAX_CHARS = 300;

function summarizeSyncFailure(messages) {
  const joined = messages.filter(Boolean).join('; ');
  if (!joined) return null;
  return joined.length > SYNC_ERROR_MAX_CHARS
    ? `${joined.slice(0, SYNC_ERROR_MAX_CHARS - 1)}…`
    : joined;
}

/**
 * Stamp the success/failure half of a per-peer cursor. `lastSyncAt` is a
 * SUCCESS marker — a failed cycle leaves the previous timestamp in place
 * (#7943) and records the reason.
 */
function applySyncOutcome(cursor, error) {
  if (error) {
    cursor.lastSyncSucceeded = false;
    cursor.lastSyncError = error;
    return;
  }
  cursor.lastSyncSucceeded = true;
  delete cursor.lastSyncError;
  cursor.lastSyncAt = new Date().toISOString();
}

// Only send cursor metadata to the Instances room, even if the store gains new fields.
function projectSyncCursor(cursor) {
  const { brainSeq, brainChecksum, brainChecksumTypes, memorySeq, memoryIncludesDeletions,
    catalogSeqs, checksums, lastSyncAt, lastSyncError, lastSyncSucceeded } = cursor;
  return { brainSeq, brainChecksum, brainChecksumTypes, memorySeq, memoryIncludesDeletions,
    catalogSeqs, checksums, lastSyncAt: lastSyncAt ?? null, lastSyncError: lastSyncError ?? null,
    lastSyncSucceeded };
}

// Fire-and-forget per-peer sync lifecycle events forwarded to instance subscribers.
function emitSyncProgress(payload) {
  if (typeof instanceEvents?.emit === 'function') instanceEvents.emit('sync:progress', payload);
}

/**
 * True when the periodic tick may skip a safety-net category for this peer: a
 * realtime subscription has been live since before the last converged snapshot,
 * and that snapshot is younger than about SAFETY_NET_INTERVAL_MS.
 */
function safetyNetSnapshotFresh(peerId, category, realtimeSince, now) {
  if (realtimeSince === null || !SAFETY_NET_CATEGORIES.has(category)) return false;
  const last = safetyNetSyncedAt.get(peerId)?.get(category);
  return last !== undefined && last >= realtimeSince && now >= last
    && now - last < SAFETY_NET_INTERVAL_MS - SYNC_INTERVAL_MS / 2;
}

/**
 * Sync all data from a single peer. `periodic` marks the background tick;
 * peer:online and a manual sync pull every category.
 */
export async function syncWithPeer(peer, { logStart = true, onCategoryFailure, peerOrdinal = null, periodic = false } = {}) {
  if (!peer.instanceId) return { brain: { totalApplied: 0 }, memory: { totalApplied: 0 } };

  const peerId = peer.instanceId;
  const logLabel = peerLogLabel(peerOrdinal);

  // Prevent concurrent syncs for the same peer
  if (syncingPeers.has(peerId)) return { brain: { totalApplied: 0 }, memory: { totalApplied: 0 } };
  syncingPeers.add(peerId);

  const reportApplied = (category, applied) => {
    if (applied > 0) emitSyncProgress({ phase: 'applied', peerId, category, applied });
  };

  let totalApplied = 0;
  let error = null;
  let completedCursor = null;

  // Per-cycle failure ledger (#7943): only a cycle where EVERY attempted
  // category failed withholds `lastSyncAt` and records the error.
  let attemptedCategories = 0;
  const categoryFailures = [];
  const recordCategoryFailure = (category, err) => {
    categoryFailures.push(`${category}: ${err?.message ?? String(err)}`);
    onCategoryFailure?.(category, err);
  };
  const cycleFailure = () => (attemptedCategories > 0 && categoryFailures.length === attemptedCategories
    ? summarizeSyncFailure(categoryFailures)
    : null);

  // Everything after acquiring the lock runs inside try so finally ALWAYS
  // releases `syncingPeers` and emits a terminal `complete`.
  try {
    const ourInstanceId = await getInstanceId().catch(() => null);
    const scopedInstanceId = isNonBlankStr(ourInstanceId) && ourInstanceId !== UNKNOWN_INSTANCE_ID
      ? ourInstanceId
      : null;

    const categories = resolveEffectiveCategories(peer);
    const enabledNames = Object.entries(categories).filter(([, on]) => on).map(([k]) => k);
    if (logStart) {
      console.log(`🔄 Sync starting with ${logLabel}: categories=${enabledNames.join(',') || 'none'}`);
    }
    emitSyncProgress({ phase: 'start', peerId });

    // Read cursor snapshot outside lock so network I/O doesn't block other peers.
    let cursorGeneration;
    const cursor = await readCursors((cursors) => {
      cursorGeneration = getPostgresCursorGeneration();
      const raw = { ...(cursors[peerId] || {}) };
      return detectCursorReset(raw, peer, peerOrdinal);
    });

    // --- Brain sync (delta-based) ---
    let brainResult = { brainSeq: cursor.brainSeq ?? 0, totalApplied: 0 };
    if (categories.brain) {
      attemptedCategories += 1;
      brainResult = await syncBrainFromPeer(peer, cursor, peerOrdinal);
      reportApplied('brain', brainResult.totalApplied);
    }

    // --- Memory sync (delta-based, PostgreSQL only) ---
    let memoryResult = { memorySeq: cursor.memorySeq ?? '0', totalApplied: 0 };
    if (categories.memory) {
      const isPostgres = getBackendName() === 'postgres';
      if (isPostgres) {
        attemptedCategories += 1;
        memoryResult = await syncMemoryFromPeer(peer, cursor, peerOrdinal);
        reportApplied('memory', memoryResult.totalApplied);
      }
    }

    // --- Catalog sync (delta-based, multi-table, PostgreSQL only) ---
    let catalogResult = { catalogSeqs: cursor.catalogSeqs, totalApplied: 0 };
    if (categories.catalog) {
      const isPostgres = getBackendName() === 'postgres';
      if (isPostgres) {
        attemptedCategories += 1;
        catalogResult = await syncCatalogFromPeer(peer, peerId, cursor, peerOrdinal);
        reportApplied('catalog', catalogResult.totalApplied);
        // Pull media bytes in the background so large downloads don't hold this sync lock.
        if (!catalogResult.blockedBySchema) void pullMissingCatalogMediaBytes(peer, { applied: catalogResult.totalApplied });
      }
    }

    // --- Snapshot-based category syncs (parallel) ---
    const dataCategoryResults = {};
    const snapshotStartedAt = Date.now();
    const realtimeSince = periodic ? peerRealtimeSyncSince(peer.id) : null;
    const enabledDataCats = dataSync.getSupportedCategories()
      .filter(cat => categories[cat] && !safetyNetSnapshotFresh(peerId, cat, realtimeSince, snapshotStartedAt));
    const cachedChecksums = cursor.checksums || {};

    if (enabledDataCats.length > 0) {
      attemptedCategories += enabledDataCats.length;
      const settled = await Promise.allSettled(
        enabledDataCats.map(cat =>
          syncDataCategoryFromPeer(peer, peerId, cat, cachedChecksums, scopedInstanceId)
            .catch(err => {
              logFailureWithStack(`⚠️ ${cat} sync with ${logLabel} failed`, err);
              recordCategoryFailure(cat, err);
              return { totalApplied: 0, checksum: null };
            })
        )
      );
      for (let i = 0; i < enabledDataCats.length; i++) {
        const result = settled[i].status === 'fulfilled' ? settled[i].value : { totalApplied: 0, checksum: null };
        dataCategoryResults[enabledDataCats[i]] = result;
        reportApplied(enabledDataCats[i], result.totalApplied);
        if (SAFETY_NET_CATEGORIES.has(enabledDataCats[i]) && result.checksum) {
          if (!safetyNetSyncedAt.has(peerId)) safetyNetSyncedAt.set(peerId, new Map());
          safetyNetSyncedAt.get(peerId).set(enabledDataCats[i], snapshotStartedAt);
        }
      }
    }

    // --- Single consolidated cursor write ---
    error = cycleFailure();
    completedCursor = await withCursors((cursors) => {
      if (!cursors[peerId]) cursors[peerId] = {};
      if (categories.brain) {
        cursors[peerId].brainSeq = brainResult.brainSeq;
        if (isNonBlankStr(brainResult.brainChecksum)) {
          cursors[peerId].brainChecksum = brainResult.brainChecksum;
          cursors[peerId].brainChecksumTypes = brainResult.brainChecksumTypes;
        }
      }
      // Keep a mid-cycle Postgres cursor rewind from a DB restore intact.
      const postgresCursorsCurrent = cursorGeneration === getPostgresCursorGeneration();
      if (postgresCursorsCurrent && memoryResult.memorySeq !== (cursor.memorySeq ?? '0')) cursors[peerId].memorySeq = memoryResult.memorySeq;
      if (postgresCursorsCurrent && memoryResult.includesDeletions) cursors[peerId].memoryIncludesDeletions = true;
      if (postgresCursorsCurrent && categories.catalog && !catalogResult.blockedBySchema && isPlainObjectShallow(catalogResult.catalogSeqs)) {
        cursors[peerId].catalogSeqs = catalogResult.catalogSeqs;
      }
      if (!cursors[peerId].checksums) cursors[peerId].checksums = {};
      for (const [cat, result] of Object.entries(dataCategoryResults)) {
        if (result.checksum || result.retryFullSnapshot) cursors[peerId].checksums[cat] = result.checksum;
      }
      applySyncOutcome(cursors[peerId], error);
      return projectSyncCursor(cursors[peerId]);
    });

    const parts = [];
    if (brainResult.totalApplied > 0) parts.push(`${brainResult.totalApplied} brain`);
    if (memoryResult.totalApplied > 0) parts.push(`${memoryResult.totalApplied} memory`);
    if (catalogResult.totalApplied > 0) parts.push(`${catalogResult.totalApplied} catalog`);
    for (const [cat, result] of Object.entries(dataCategoryResults)) {
      if (result.totalApplied > 0) parts.push(`${result.totalApplied} ${cat}`);
    }
    if (parts.length > 0) {
      console.log(`🔄 Synced with ${logLabel}: ${parts.join(', ')} changes`);
    }

    totalApplied = brainResult.totalApplied + memoryResult.totalApplied
      + catalogResult.totalApplied
      + Object.values(dataCategoryResults).reduce((sum, r) => sum + (r?.totalApplied || 0), 0);

    return { brain: brainResult, memory: memoryResult, catalog: catalogResult, ...dataCategoryResults };
  } catch (err) {
    error = summarizeSyncFailure([...categoryFailures, err?.message ?? String(err)]);
    completedCursor = await withCursors((cursors) => {
      if (!cursors[peerId]) cursors[peerId] = {};
      applySyncOutcome(cursors[peerId], error);
      return projectSyncCursor(cursors[peerId]);
    }).catch((writeErr) => {
      logFailureWithStack('⚠️ syncOrchestrator: persist peer sync failure state failed', writeErr);
      return null;
    });
    throw err;
  } finally {
    syncingPeers.delete(peerId);
    emitSyncProgress({ phase: 'complete', peerId, totalApplied, error, cursor: completedCursor });
  }
}

export const {
  syncAllPeers,
  initSyncOrchestrator,
  stopSyncOrchestrator,
} = createSyncScheduler({
  syncWithPeer,
  onReset: () => safetyNetSyncedAt.clear(),
});
