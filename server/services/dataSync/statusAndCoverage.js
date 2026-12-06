/**
 * Peer sync status reporting (local sequences, cursors, optional checksums)
 * and per-direction peer-sync coverage calculation.
 */

import * as brainSyncLog from '../brain/brainSyncLog.js';
import * as memorySync from '../memory/memorySync.js';
import * as catalogSync from '../catalog/catalogSync.js';
import * as dataSync from '../dataSync.js';
import { getBackendName } from '../memory/memoryBackend.js';
import { loadCursors } from '../syncCursors.js';
import { isNonBlankStr } from '../../lib/textUtils.js';
import { fetchPeer } from './peerSyncHttp.js';

const RECORD_KIND_TO_CATEGORY = Object.freeze({
  universe: 'universe',
  series: 'pipeline',
  mediaCollection: 'mediaCollections',
});

const emptyCoverage = () => ({ universe: new Set(), pipeline: new Set(), mediaCollections: new Set() });

// Our own last-failure string is LOCAL diagnostics: it carries whatever an
// exception on this machine happened to say, and `/api/instances/sync-status`
// is reachable by any tailnet machine. The self-view (`cursors`) keeps it;
// the peer-facing `cursorForYou` projection drops it.
function redactLocalCursorState(cursor) {
  if (!cursor || typeof cursor !== 'object') return cursor;
  const { lastSyncError, lastSyncSucceeded, ...rest } = cursor;
  return rest;
}

/**
 * Get sync status: local sequences + per-peer cursors + optional local checksums.
 */
export async function getSyncStatus({ includeChecksums = false, forPeer = null } = {}) {
  const isPostgres = getBackendName() === 'postgres';
  const snapshotCategories = includeChecksums ? dataSync.getSupportedCategories() : [];
  // Scope served checksums to the REQUESTING peer (#1077 Bug 3) so per-record
  // subscribable categories match the peer's scoped cursor. Absent `forPeer`
  // keeps the unscoped global checksum (forPeerId: undefined).
  const forPeerId = isNonBlankStr(forPeer) ? forPeer : undefined;
  const [brainSeq, memorySeq, catalogSeqs, cursors, ...checksumResults] = await Promise.all([
    Promise.resolve(brainSyncLog.getCurrentSeq()),
    isPostgres ? memorySync.getMaxSequence() : Promise.resolve(null),
    isPostgres ? catalogSync.getMaxSequences().catch(() => null) : Promise.resolve(null),
    loadCursors(),
    ...snapshotCategories.map(cat => dataSync.getChecksum(cat, { forPeerId }).catch(() => null))
  ]);
  const local = { brainSeq, memorySeq, catalogSeqs };
  if (includeChecksums) {
    local.checksums = {};
    for (let i = 0; i < snapshotCategories.length; i++) {
      local.checksums[snapshotCategories[i]] = checksumResults[i]?.checksum ?? null;
    }
  }
  const result = { local, cursors };
  // When a peer passes its own instanceId as `forPeer`, return our cursor into
  // that peer's data (its push-frontier toward us), or null if never synced.
  if (isNonBlankStr(forPeer)) {
    result.cursorForYou = redactLocalCursorState(cursors[forPeer] ?? null);
  }
  return result;
}

/**
 * Per-direction peer-sync coverage for a peer, by snapshot CATEGORY.
 *
 * Returns `{ outbound, inbound }` where each is
 * `{ universe: Set<id>, pipeline: Set<id>, mediaCollections: Set<id> }`:
 *   - `outbound`: records WE push to the peer per-record.
 *   - `inbound`: records the PEER pushes to US per-record (queried best-effort
 *     from `/api/peer-sync/subscriptions?peerId=<ourId>`; empty on failure).
 */
export async function categoriesCoveredByPeerSync(peerId, peer = null, ourInstanceId = null) {
  // Dynamic import keeps `sharing/peerSync.js` (which transitively pulls every
  // merge*FromSync service + recordEvents) off the orchestrator's load graph.
  const { getOutboundCoverageForPeer } = await import('../sharing/peerSync.js');
  const outbound = await getOutboundCoverageForPeer(peerId).catch(() => emptyCoverage());

  const inbound = emptyCoverage();
  if (peer && isNonBlankStr(ourInstanceId)) {
    const res = await fetchPeer(peer, `/api/peer-sync/subscriptions?peerId=${encodeURIComponent(ourInstanceId)}`);
    const subs = Array.isArray(res?.subscriptions) ? res.subscriptions : [];
    for (const sub of subs) {
      const cat = RECORD_KIND_TO_CATEGORY[sub?.recordKind];
      if (cat && isNonBlankStr(sub?.recordId)) inbound[cat].add(sub.recordId);
    }
  }
  return { outbound, inbound };
}
