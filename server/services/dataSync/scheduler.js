/**
 * Periodic peer sync scheduler loop, peer-online trigger, brain log compaction,
 * and tombstone GC ticks for the peer sync orchestrator.
 */

import { logFailureWithStack } from '../../lib/failureLogging.js';
import { formatPrunedByKind } from '../../lib/tombstoneKindLabels.js';
import { instanceEvents } from '../instanceEvents.js';
import { getPeers, peerLogLabel, resolveEffectiveCategories } from '../instances.js';
import * as brainSyncLog from '../brain/brainSyncLog.js';

export const SYNC_INTERVAL_MS = 60000;
// Tombstone sweeps ride the 60s tick at slower cadences (#6851); manual sweep
// routes stay unthrottled by calling sweepTombstones() directly.
const TOMBSTONE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
export const BRAIN_TOMBSTONE_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Check if a peer has any sync category enabled.
 * `enabled: false` stops everything (including `peer:online` triggers).
 */
export function hasAnySyncEnabled(peer) {
  if (peer.enabled === false) return false;
  const cats = resolveEffectiveCategories(peer);
  return Object.values(cats).some(Boolean);
}

/**
 * Create the scheduler loop controllers bound to the orchestrator's
 * `syncWithPeer` executor and per-process safety-net state reset hook.
 */
export function createSyncScheduler({ syncWithPeer, onReset }) {
  let syncTimer = null;
  let peerOnlineHandler = null;
  let lastOnlinePeerIds = null;
  // 0 = "never swept this process" so the first tick after boot/restart runs.
  let lastTombstoneSweepAt = 0;
  let lastBrainSweepAt = 0;

  async function syncAllPeers() {
    // Retry local brain writes whose sync-log append failed (#8351). Never rejects.
    await brainSyncLog.retryPendingAppends();
    const peers = await getPeers();
    const online = peers.filter(p => p.enabled && hasAnySyncEnabled(p) && p.status === 'online' && p.instanceId);

    const onlinePeerIds = [...new Set(online.map(p => p.instanceId))].sort();
    const membershipChanged = lastOnlinePeerIds !== null
      && (onlinePeerIds.length !== lastOnlinePeerIds.length
        || onlinePeerIds.some((peerId, index) => peerId !== lastOnlinePeerIds[index]));
    lastOnlinePeerIds = onlinePeerIds;

    if (membershipChanged) {
      if (online.length > 0) {
        const names = online.map((_, index) => peerLogLabel(index)).join(', ');
        console.log(`🔄 Sync cycle: ${online.length} peer${online.length === 1 ? '' : 's'} online (${names})`);
      } else {
        console.log('🔄 Sync cycle: peer membership changed (0 online)');
      }
    }

    let cycleFailed = false;
    const settled = await Promise.allSettled(online.map((p, index) => syncWithPeer(p, {
      logStart: membershipChanged,
      peerOrdinal: index,
      periodic: true,
      onCategoryFailure: () => { cycleFailed = true; },
    })));
    for (let i = 0; i < settled.length; i++) {
      const result = settled[i];
      if (result.status === 'rejected') {
        cycleFailed = true;
        logFailureWithStack(`❌ Sync with ${peerLogLabel(i)} failed`, result.reason);
      }
    }

    let cycleChanges = 0;
    for (const r of settled) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      cycleChanges += (r.value.brain?.totalApplied || 0) + (r.value.memory?.totalApplied || 0);
      for (const [k, v] of Object.entries(r.value)) {
        if (k === 'brain' || k === 'memory') continue;
        cycleChanges += v?.totalApplied || 0;
      }
    }
    if (cycleChanges > 0 || cycleFailed || membershipChanged) {
      console.log(`🔄 Sync cycle complete: ${cycleChanges} change${cycleChanges === 1 ? '' : 's'} applied across ${online.length} peer${online.length === 1 ? '' : 's'}`);
    }

    // Compact the sync log below the point every enabled brain peer has consumed
    // FROM US (`peer.remoteSyncSeqs.cursorForYou.brainSeq`, #1077 Bug 1). Peers
    // without a reported cursor contribute floor 0 so unconsumed deltas stay intact.
    const brainPeers = peers.filter(p => p.enabled && p.instanceId && resolveEffectiveCategories(p).brain);
    let minSeq = 0;
    if (brainPeers.length > 0) {
      const consumedSeqs = brainPeers.map(p => {
        const consumed = p.remoteSyncSeqs?.cursorForYou?.brainSeq;
        return typeof consumed === 'number' && Number.isFinite(consumed) && consumed >= 0 ? consumed : 0;
      });
      minSeq = Math.min(...consumedSeqs);
    }
    await brainSyncLog.compactLog(minSeq);
  }

  /**
   * Run a single tombstone GC sweep at most once per TOMBSTONE_SWEEP_INTERVAL_MS.
   * Stamps `lastTombstoneSweepAt` before awaiting to prevent re-entry; resets to
   * 0 on failure so transient errors retry on the next tick.
   */
  async function runTombstoneSweep() {
    const now = Date.now();
    if (lastTombstoneSweepAt !== 0 && now - lastTombstoneSweepAt < TOMBSTONE_SWEEP_INTERVAL_MS) return;
    lastTombstoneSweepAt = now;
    const result = await import('../sharing/tombstoneGc.js')
      .then(({ sweepTombstones }) => sweepTombstones())
      .catch((err) => {
        logFailureWithStack('❌ Tombstone sweep failed', err);
        lastTombstoneSweepAt = 0;
        return null;
      });
    const prunedSummary = formatPrunedByKind(result?.prunedByKind);
    if (prunedSummary) console.log(`🪦 Tombstone GC: pruned ${prunedSummary}`);
    if (result && result.collectionItemRemovals > 0) {
      console.log(`🪦 Tombstone GC: pruned ${result.collectionItemRemovals} collection item removal record${result.collectionItemRemovals === 1 ? '' : 's'}`);
    }
    if (result && result.orphanBaseHashes > 0) {
      console.log(`🧹 Tombstone GC: swept ${result.orphanBaseHashes} orphaned base-hash entr${result.orphanBaseHashes === 1 ? 'y' : 'ies'}`);
    }
    if (result && result.orphanSubscriptions > 0) {
      console.log(`🧹 Tombstone GC: swept ${result.orphanSubscriptions} orphaned peer subscription${result.orphanSubscriptions === 1 ? '' : 's'}`);
    }
  }

  /**
   * Run a single brain-tombstone GC sweep at most once per BRAIN_TOMBSTONE_SWEEP_INTERVAL_MS.
   */
  async function runBrainTombstoneSweep() {
    const now = Date.now();
    if (lastBrainSweepAt !== 0 && now - lastBrainSweepAt < BRAIN_TOMBSTONE_SWEEP_INTERVAL_MS) return;
    lastBrainSweepAt = now;
    const result = await import('../brain/brainTombstoneGc.js')
      .then(({ sweepBrainTombstones }) => sweepBrainTombstones())
      .catch((err) => {
        logFailureWithStack('❌ Brain tombstone sweep failed', err);
        return null;
      });
    if (result && result.pruned > 0) {
      console.log(`🪦 Brain tombstone GC: pruned ${result.pruned} tombstone${result.pruned === 1 ? '' : 's'}`);
    }
  }

  function initSyncOrchestrator() {
    lastTombstoneSweepAt = 0;
    lastBrainSweepAt = 0;
    lastOnlinePeerIds = null;
    onReset?.();
    peerOnlineHandler = (peer) => {
      if (!hasAnySyncEnabled(peer)) return;
      syncWithPeer(peer).catch(err => {
        logFailureWithStack(`❌ Sync with ${peerLogLabel(peer)} failed`, err);
      });
    };
    instanceEvents.on('peer:online', peerOnlineHandler);

    // Outer `.catch` handlers own unexpected async rejections (such as a failed
    // dynamic import) so the interval callback never leaks an unhandled rejection.
    syncTimer = setInterval(() => {
      syncAllPeers().catch(err => {
        logFailureWithStack('❌ Periodic sync failed', err);
      });
      runTombstoneSweep().catch(err => {
        logFailureWithStack('❌ Tombstone sweep tick failed', err);
      });
      runBrainTombstoneSweep().catch(err => {
        logFailureWithStack('❌ Brain tombstone sweep tick failed', err);
      });
    }, SYNC_INTERVAL_MS);

    console.log(`🔄 Sync orchestrator started (${SYNC_INTERVAL_MS / 1000}s interval)`);
  }

  function stopSyncOrchestrator() {
    lastTombstoneSweepAt = 0;
    lastBrainSweepAt = 0;
    lastOnlinePeerIds = null;
    onReset?.();
    if (peerOnlineHandler) {
      instanceEvents.removeListener('peer:online', peerOnlineHandler);
      peerOnlineHandler = null;
    }
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    console.log('🔄 Sync orchestrator stopped');
  }

  return { syncAllPeers, initSyncOrchestrator, stopSyncOrchestrator };
}
