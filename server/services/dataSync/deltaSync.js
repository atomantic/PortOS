/**
 * Delta-based peer sync executors (brain, memory, catalog) and cursor reset
 * detection for the peer sync orchestrator.
 */

import { peerLogLabel } from '../instances/peerRecord.js';
import { logFailureWithStack } from '../../lib/failureLogging.js';
import { PORTOS_SCHEMA_VERSIONS } from '../../lib/schemaVersions.js';
import { isNonBlankStr } from '../../lib/textUtils.js';
import * as brainSync from '../brain/brainSync.js';
import { BRAIN_ENTITY_TYPES } from '../brain/brainStorage.js';
import * as brainReconcile from '../brain/brainReconcile.js';
import * as memorySync from '../memory/memorySync.js';
import * as catalogSync from '../catalog/catalogSync.js';
import { CATALOG_CURSOR_KINDS } from '../syncCursors.js';
import {
  fetchPeer,
  isPlainObjectShallow,
  safeBigInt,
  recordPeerSchemaGap,
  clearPeerSchemaGap,
} from './peerSyncHttp.js';

/**
 * Sync brain data from a peer (pull all changes since cursor, followed by
 * whole-brain anti-entropy checksum reconciliation for compacted entries).
 */
export async function syncBrainFromPeer(peer, cursor, peerOrdinal) {
  let brainSeq = cursor.brainSeq ?? 0;
  let totalApplied = 0;

  let hasMore = true;
  while (hasMore) {
    const data = await fetchPeer(peer, `/api/brain/sync?since=${brainSeq}&limit=100`);
    if (!data?.changes?.length) break;

    const result = await brainSync.applyRemoteChanges(data.changes);
    totalApplied += result.inserted + result.updated + result.deleted;
    // Guard against a peer that reports hasMore without advancing its cursor.
    if (!Number.isSafeInteger(data.maxSeq) || data.maxSeq <= brainSeq) {
      console.warn(`⚠️ Brain sync from ${peerLogLabel(peerOrdinal)}: cursor did not advance past ${brainSeq} — stopping this pull`);
      break;
    }
    brainSeq = data.maxSeq;
    hasMore = data.hasMore === true;
  }

  // Anti-entropy reconcile (#1077): delta sync alone diverges once log entries
  // are compacted away. Version the cached checksum by `BRAIN_ENTITY_TYPES` so
  // enrollment changes treat legacy caches as cold and force one reconcile.
  const typesSignature = [...BRAIN_ENTITY_TYPES].sort().join(',');
  const cachedChecksum =
    cursor.brainChecksumTypes === typesSignature ? (cursor.brainChecksum ?? null) : null;
  let brainChecksum = cachedChecksum;
  const remote = await fetchPeer(peer, '/api/brain/reconcile/checksum');
  const remoteChecksum = isNonBlankStr(remote?.checksum) ? remote.checksum : null;
  if (remoteChecksum && remoteChecksum !== cachedChecksum) {
    const localChecksum = await brainReconcile.getBrainChecksum().catch(() => null);
    if (remoteChecksum === localChecksum) {
      brainChecksum = remoteChecksum;
    } else {
      const snapshot = await fetchPeer(peer, '/api/brain/reconcile/snapshot');
      if (snapshot?.records) {
        const result = await brainReconcile.applyBrainSnapshot(snapshot);
        totalApplied += result.inserted + result.updated + result.deleted;
        brainChecksum = isNonBlankStr(snapshot.checksum) ? snapshot.checksum : remoteChecksum;
      }
    }
  }

  return { brainSeq, totalApplied, brainChecksum, brainChecksumTypes: typesSignature };
}

/**
 * Sync CoS memories from a peer (pull all changes since cursor).
 */
export async function syncMemoryFromPeer(peer, cursor, peerOrdinal) {
  let memorySeq = cursor.memorySeq ?? '0';
  let totalApplied = 0;
  let includesDeletions = cursor.memoryIncludesDeletions === true;

  let hasMore = true;
  while (hasMore) {
    const data = await fetchPeer(peer, `/api/memory/sync?since=${memorySeq}&limit=100&schemaVersion=${PORTOS_SCHEMA_VERSIONS.memoryHistory}&tombstoneVersion=1`);
    if (!Array.isArray(data?.memories)) break;
    if (Array.isArray(data.deletedIds) && !includesDeletions) {
      // An older reader may have passed purges while consuming a live-only feed.
      if (memorySeq !== '0') {
        memorySeq = '0';
        continue;
      }
      includesDeletions = true;
    }
    if (!data.memories.length && (data.deletedIds === undefined || (Array.isArray(data.deletedIds) && !data.deletedIds.length))) break;

    const result = await memorySync.applyRemoteChanges(data.memories, data.schemaVersion ?? 0, data.deletedIds);
    totalApplied += result.inserted + result.updated + (result.deleted ?? 0);
    // Invalid rows are dropped, not fatal: the cursor still advances past them.
    if (result.invalid) console.log(`⏭️ Memory sync from ${peerLogLabel(peerOrdinal)}: skipped ${result.invalid} invalid row(s) on this page`);
    // Peers older than v1.26.0 send the cursor as a number; newer ones send a string.
    const next = Number.isSafeInteger(data.maxSequence) && data.maxSequence >= 0 ? String(data.maxSequence) : data.maxSequence;
    if (typeof next !== 'string' || !/^\d+$/.test(next) || safeBigInt(next) <= safeBigInt(memorySeq)) {
      console.warn(`⚠️ Memory sync from ${peerLogLabel(peerOrdinal)}: cursor did not advance past ${memorySeq} — stopping this pull`);
      break;
    }
    memorySeq = next;
    hasMore = data.hasMore === true;
  }

  return { memorySeq, totalApplied, includesDeletions };
}

// Build `?since[scraps]=A&since[ingredients]=B&...` for the catalog `/sync` route.
function catalogSinceQuery(catalogSeqs) {
  const parts = CATALOG_CURSOR_KINDS.map((kind) => {
    const v = catalogSeqs?.[kind];
    const safe = typeof v === 'string' && /^\d+$/.test(v) ? v : '0';
    return `since[${kind}]=${encodeURIComponent(safe)}`;
  });
  return parts.join('&');
}

/**
 * Sync the creative-ingredients catalog from a peer (delta-based, multi-table,
 * PostgreSQL-only). Records schema-version mismatches on the peer record and
 * stops draining when blocked.
 */
export async function syncCatalogFromPeer(peer, peerId, cursor, peerOrdinal) {
  let catalogSeqs = isPlainObjectShallow(cursor.catalogSeqs) ? { ...cursor.catalogSeqs } : {};
  let totalApplied = 0;
  let blockedBySchema = null;

  let hasMore = true;
  // Run table-reset detection on the first fetch only; mid-drain quiet kinds
  // legitimately report a per-page max at/under our just-advanced cursor.
  let firstFetch = true;
  while (hasMore) {
    const data = await fetchPeer(peer, `/api/catalog/sync?${catalogSinceQuery(catalogSeqs)}&limit=100`);
    if (!data) break;

    // Detect peer catalog rebuild/restore by comparing saved cursors against
    // `tableMaxSequences` (real MAX per table, not `maxSequences`).
    if (firstFetch && isPlainObjectShallow(data.tableMaxSequences)) {
      let rewound = false;
      for (const kind of CATALOG_CURSOR_KINDS) {
        const ours = catalogSeqs[kind];
        const peerMax = data.tableMaxSequences[kind];
        if (typeof ours === 'string' && /^\d+$/.test(ours)
            && typeof peerMax === 'string' && /^\d+$/.test(peerMax)
            && BigInt(ours) > BigInt(peerMax)) {
          console.log(`🔄 Catalog cursor reset for ${peerLogLabel(peerOrdinal)} (${kind}): cursor ${ours} > peer table max ${peerMax}`);
          catalogSeqs[kind] = '0';
          rewound = true;
        }
      }
      if (rewound) continue;
    }
    firstFetch = false;

    let stats;
    try {
      stats = await catalogSync.applyRemoteChanges({ ...data, portosMeta: data.portosMeta });
    } catch (err) {
      if (err?.code === 'CATALOG_SCHEMA_VERSION_AHEAD') {
        blockedBySchema = err.diff;
        const ahead = Array.isArray(err.diff?.ahead) ? err.diff.ahead : [];
        const behind = Array.isArray(err.diff?.behind) ? err.diff.behind : [];
        await recordPeerSchemaGap(peerId, 'catalog', {
          ahead, behind, senderPortosVersion: data?.portosMeta?.portosVersion ?? null,
        }).catch((e) => logFailureWithStack('⚠️ syncOrchestrator: persist catalog schema gap failed', e));
        break;
      }
      throw err;
    }

    totalApplied += catalogSync.countAppliedFromStats(stats);

    const before = catalogSinceQuery(catalogSeqs);
    if (isPlainObjectShallow(data.maxSequences)) {
      for (const kind of CATALOG_CURSOR_KINDS) {
        // Retain cursor when rows failed (e.g. parent on a later page) or a
        // bilateral reservation froze this kind.
        if ((stats?.[kind]?.failed || 0) > 0 || (stats?.[kind]?.identityPending || 0) > 0) continue;
        const v = data.maxSequences[kind];
        if (typeof v === 'string' && /^\d+$/.test(v)) catalogSeqs[kind] = v;
      }
    }
    // Guard against a peer returning `hasMore: true` without advancing any cursor.
    if (catalogSinceQuery(catalogSeqs) === before) break;
    hasMore = data.hasMore === true;
  }

  if (!blockedBySchema) {
    await clearPeerSchemaGap(peerId, 'catalog')
      .catch((err) => logFailureWithStack('⚠️ syncOrchestrator: clear catalog schema gap failed', err));
  }

  return { catalogSeqs, totalApplied, blockedBySchema };
}

/**
 * Detect and reset stale cursors when peer's sequence has been reset
 * (e.g. database rebuild). Uses cached `remoteSyncSeqs` from periodic probing.
 */
export function detectCursorReset(cursor, peer, peerOrdinal) {
  const corrected = { ...cursor };
  const remote = peer.remoteSyncSeqs;
  if (!remote) return corrected;

  const remoteBrainRaw = remote.brainSeq;
  const hasNumericRemoteBrain = typeof remoteBrainRaw === 'number' &&
    Number.isFinite(remoteBrainRaw) &&
    remoteBrainRaw >= 0;
  if (hasNumericRemoteBrain) {
    const cursorBrain = corrected.brainSeq ?? 0;
    if (cursorBrain > 0 && cursorBrain > remoteBrainRaw) {
      console.log(`🔄 Brain cursor reset for ${peerLogLabel(peerOrdinal)}: cursor ${cursorBrain} > peer max ${remoteBrainRaw}`);
      corrected.brainSeq = 0;
    }
  }

  // Memory: BigInt comparison (BIGINT positions can exceed Number.MAX_SAFE_INTEGER)
  const remoteMemRaw = remote.memorySeq;
  const hasNumericRemoteMem = remoteMemRaw != null && (
    typeof remoteMemRaw === 'bigint' ||
    (typeof remoteMemRaw === 'number' && Number.isFinite(remoteMemRaw) && remoteMemRaw >= 0) ||
    (typeof remoteMemRaw === 'string' && /^\d+$/.test(remoteMemRaw.trim()))
  );
  if (hasNumericRemoteMem) {
    const cursorMemStr = corrected.memorySeq ?? '0';
    const cursorMem = safeBigInt(cursorMemStr);
    const peerMem = safeBigInt(remoteMemRaw);
    if (cursorMem > 0n && cursorMem > peerMem) {
      console.log(`🔄 Memory cursor reset for ${peerLogLabel(peerOrdinal)}: cursor ${cursorMemStr} > peer max ${String(remoteMemRaw)}`);
      corrected.memorySeq = '0';
    }
  }

  return corrected;
}
