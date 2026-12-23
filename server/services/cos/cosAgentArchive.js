/**
 * CoS Agent Archive Module
 *
 * State-eviction paths: archive stale completed agents out of state.json (they
 * stay on date-bucketed disk) and the destructive clear-completed sweep.
 * Extracted from the former monolithic cosAgents.js (issue #2530).
 *
 * The `cosAgents.js` barrel that used to re-export this module is retired
 * (#3450) — callers import from here directly.
 */

import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { randomUUID } from 'node:crypto';
import { readdir, rename, rm, rmdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { cosEvents } from './cosEvents.js';
import * as cosState from './cosState.js';
import { ownRecord } from '../../lib/objects.js';
import { atomicWrite, ensureDir } from '../../lib/fileUtils.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { loadAgentIndex, saveAgentIndex, recordArchivedAgentOrder, moveAgentDir, writeArchivedAgentMetadata } from './cosAgentIndex.js';
import { readProtectedCleanupOwners, scanArchivedVerifications } from './cosAgentLifecycle.js';
import { releaseAgentReservations } from '../agent/agentMaintenanceReservations.js';

const ARCHIVE_DISK_CONCURRENCY = 16;
const ARCHIVE_CLEANUP_CONCURRENCY = 32;

function currentRestoreGeneration() {
  return 'getRestoreGeneration' in cosState && typeof cosState.getRestoreGeneration === 'function'
    ? cosState.getRestoreGeneration()
    : 0;
}

// Archive stale completed agents from state.json.
// Completed agents are already persisted to per-agent metadata files on disk
// (metadata.json) by completeAgent(), so removing them from state.json only
// reduces the size of the in-memory state and the state.json file.
export async function archiveStaleAgents() {
  return withBackupAssetPublication(async () => {
    // Phase 1 (locked): claim eligible stale completed IDs in a short O(1) pass.
    const claimed = await cosState.withStateLock(async () => {
      const startRestoreGen = currentRestoreGeneration();
      const state = await cosState.loadState();
      const retentionMs = state.config.completedAgentRetentionMs ?? 86400000;
      const cutoff = Date.now() - retentionMs;

      const staleIds = Object.keys(state.agents).filter(id => {
        const agent = state.agents[id];
        if (agent.status !== 'completed') return false;
        const completedAt = agent.completedAt ? new Date(agent.completedAt).getTime() : 0;
        return completedAt > 0 && completedAt < cutoff;
      });

      if (staleIds.length === 0) return null;

      const idx = await loadAgentIndex();
      const candidates = staleIds.map(id => ({
        id,
        alreadyIndexed: idx.has(id),
        dateStr: state.agents[id].completedAt?.slice(0, 10) ?? null,
        agent: structuredClone(state.agents[id]),
      }));
      return { startRestoreGen, candidates };
    }, 'archiveStaleAgents:claim');

    if (!claimed) return { archived: 0 };

    // Phase 2 (unlocked): move directories and write metadata with bounded concurrency.
    const prepared = await mapWithConcurrency(claimed.candidates, ARCHIVE_DISK_CONCURRENCY, async candidate => {
      if (candidate.alreadyIndexed) {
        return { ...candidate, ready: true };
      }
      if (!candidate.dateStr) {
        return { ...candidate, ready: false };
      }
      const { id, agent, dateStr } = candidate;
      const bucketDir = join(cosState.AGENTS_DIR, dateStr);
      const flatDir = join(cosState.AGENTS_DIR, id);
      const targetDir = join(bucketDir, id);
      try {
        await ensureDir(bucketDir);
        const { output: _output, ...agentWithoutOutput } = agent;
        if (existsSync(flatDir) && !existsSync(targetDir)) {
          // Write metadata then move (byte-safe fallback that never deletes the
          // source unless the whole copy landed)
          await atomicWrite(join(flatDir, 'metadata.json'), agentWithoutOutput);
          await moveAgentDir(flatDir, targetDir);
          if (!existsSync(targetDir)) return { ...candidate, ready: false };
        } else if (!existsSync(join(targetDir, 'metadata.json'))) {
          await writeArchivedAgentMetadata(targetDir, agentWithoutOutput);
        }
        return { ...candidate, ready: true };
      } catch (err) {
        console.error(`❌ Failed to archive agent ${id}: ${err.message}`);
        return { ...candidate, ready: false };
      }
    });

    // Phase 3 (locked): re-verify state freshness, publish archive index membership,
    // and evict archived agents from state.json in crash-safe order.
    return cosState.withStateLock(async () => {
      if (currentRestoreGeneration() !== claimed.startRestoreGen) {
        return { archived: 0 };
      }
      const state = await cosState.loadState();
      const idx = await loadAgentIndex();
      const archived = [];
      const addedIndexIds = [];
      const evict = [];

      for (const item of prepared) {
        if (!item.ready) continue;
        const current = ownRecord(state.agents, item.id);
        if (!current || current.status !== 'completed'
          || current.startedAt !== item.agent.startedAt
          || current.completedAt !== item.agent.completedAt) {
          continue;
        }
        if (!idx.has(item.id)) {
          if (!item.dateStr || !existsSync(join(cosState.AGENTS_DIR, item.dateStr, item.id))) continue;
          idx.set(item.id, item.dateStr);
          addedIndexIds.push(item.id);
          archived.push({ ...current, id: item.id });
        }
        evict.push(item.id);
      }

      if (evict.length === 0) return { archived: 0 };

      // Publish archive membership before evicting the live record. Until then
      // the live record shadows its archive copy during safety checks.
      if (archived.length > 0 || addedIndexIds.length > 0) {
        try {
          await recordArchivedAgentOrder(archived);
          await saveAgentIndex();
        } catch (err) {
          for (const id of addedIndexIds) idx.delete(id);
          throw err;
        }
      }

      const agents = { ...state.agents };
      for (const id of evict) delete agents[id];
      await cosState.saveState({ ...state, agents }, { changedAgentIds: evict });
      console.log(`📦 Archived ${evict.length} stale agents from state.json (retained on disk)`);
      cosEvents.emit('agents:changed', { action: 'auto-archive', archived: evict.length });
      return { archived: evict.length };
    }, 'archiveStaleAgents:commit');
  });
}

// Clear completed agents from state, cache, and disk
export async function clearCompletedAgents() {
  return withBackupAssetPublication(async () => {
    // A previous clear may have stopped after detaching its trees.
    const entries = await readdir(cosState.AGENTS_DIR).catch(err => { if (err.code === 'ENOENT') return []; throw err; });
    const retired = entries.filter(name => /^\.cleared-[a-f0-9-]{36}$/.test(name)).map(name => join(cosState.AGENTS_DIR, name));
    try {
      return await stageCompletedAgentClear(retired);
    } finally {
      await mapWithConcurrency(retired, ARCHIVE_CLEANUP_CONCURRENCY, path =>
        rm(path, { recursive: true, force: true }).catch(err => console.error(`❌ Failed to remove retired agent archive: ${err.code || 'remove-failed'}`))
      );
    }
  });
}

async function stageCompletedAgentClear(retired) {
  const archiveScan = await scanArchivedVerifications();

  // Phase 1 (locked): remove unprotected completed agents from state and index.json
  // BEFORE detaching any disk directories.
  const plan = await cosState.withStateLock(async () => {
    const startRestoreGen = currentRestoreGeneration();
    const state = await cosState.loadState();
    const idx = await loadAgentIndex();
    const protectedOwners = await readProtectedCleanupOwners({ state, index: idx, archiveScan });

    // Remove unprotected completed agents from state; retain current cleanup/retry owners
    const stateCompleted = Object.keys(state.agents).filter(
      id => state.agents[id].status === 'completed'
    );
    const removableStateIds = [];
    const retainedIds = new Set();
    for (const id of stateCompleted) {
      if (protectedOwners.isProtected(id)) {
        retainedIds.add(id);
        continue;
      }
      removableStateIds.push(id);
      delete state.agents[id];
    }
    if (removableStateIds.length > 0) {
      await cosState.saveState(state, { changedAgentIds: removableStateIds });
    }

    const removedIndexEntries = [];
    const retainedDates = new Set();
    const allDates = new Set();
    for (const [id, date] of idx) {
      allDates.add(date);
      if (protectedOwners.isProtected(id)) {
        retainedIds.add(id);
        retainedDates.add(date);
      } else {
        removedIndexEntries.push([id, date]);
      }
    }

    const totalCleared = removedIndexEntries.length + removableStateIds.filter(id => !idx.has(id)).length;

    // Remove durable references before bytes; a failed index write must leave
    // the old archive trees readable and its in-memory lookup retryable.
    if (removedIndexEntries.length > 0) {
      for (const [id] of removedIndexEntries) idx.delete(id);
      try { await saveAgentIndex(); }
      catch (err) { for (const [id, date] of removedIndexEntries) idx.set(id, date); throw err; }
    }

    // Active date buckets (today UTC or dates referenced by remaining resident
    // agents) could receive a concurrent completion while Phase 2 runs unlocked.
    // Detach their individual agent dirs instead of renaming the whole bucket.
    const activeDates = new Set([new Date().toISOString().slice(0, 10)]);
    for (const agent of Object.values(state.agents)) {
      if (agent?.completedAt) activeDates.add(agent.completedAt.slice(0, 10));
      if (agent?.startedAt) activeDates.add(agent.startedAt.slice(0, 10));
    }

    const wholeBuckets = [];
    const activeUnretainedBuckets = [];
    for (const date of allDates) {
      if (retainedDates.has(date)) continue;
      if (activeDates.has(date)) activeUnretainedBuckets.push(date);
      else wholeBuckets.push(date);
    }
    const perAgentEntries = removedIndexEntries.filter(([, date]) => retainedDates.has(date) || activeDates.has(date));
    const residentAgentIds = new Set(Object.keys(state.agents));

    return {
      startRestoreGen,
      removableStateIds,
      removedIndexEntries,
      retainedIds,
      totalCleared,
      wholeBuckets,
      activeUnretainedBuckets,
      perAgentEntries,
      residentAgentIds,
    };
  }, 'clearCompletedAgents:commit');

  // Phase 2 (unlocked): detach buckets and agent directories into .cleared-* paths
  // with bounded concurrency so concurrent CoS state operations never stall.
  const failedBuckets = new Set();
  const failedAgents = new Set();
  const stage = async path => {
    const destination = join(cosState.AGENTS_DIR, `.cleared-${randomUUID()}`);
    try {
      await rename(path, destination);
      retired.push(destination);
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return true;
      console.error(`❌ Failed to detach completed agent archive: ${err.code || 'rename-failed'}`);
      return false;
    }
  };

  await mapWithConcurrency(plan.wholeBuckets, ARCHIVE_DISK_CONCURRENCY, async date => {
    if (!await stage(join(cosState.AGENTS_DIR, date))) failedBuckets.add(date);
  });
  await mapWithConcurrency(plan.perAgentEntries, ARCHIVE_DISK_CONCURRENCY, async ([id, date]) => {
    if (!await stage(join(cosState.AGENTS_DIR, date, id))) failedAgents.add(id);
  });
  // Best-effort removal of now-empty active date buckets; rmdir refuses non-empty
  // directories so a concurrent completion landing in today's bucket stays intact.
  await mapWithConcurrency(plan.activeUnretainedBuckets, ARCHIVE_DISK_CONCURRENCY, async date => {
    await rmdir(join(cosState.AGENTS_DIR, date)).catch(() => {});
  });

  const failures = plan.removedIndexEntries.filter(([id, date]) => failedAgents.has(id) || failedBuckets.has(date));
  const retainedIds = plan.retainedIds;

  // Phase 3 (locked, only on failure): restore failed index entries if no live
  // restore superseded this clear.
  if (failures.length > 0) {
    for (const [id] of failures) retainedIds.add(id);
    await cosState.withStateLock(async () => {
      if (currentRestoreGeneration() !== plan.startRestoreGen) return;
      const idx = await loadAgentIndex();
      for (const [id, date] of failures) {
        idx.set(id, date);
      }
      await saveAgentIndex();
    }, 'clearCompletedAgents:rollback');
  }

  const purgedAgentIds = new Set(plan.removableStateIds);
  for (const [id] of plan.removedIndexEntries) {
    // Archive-only records can no longer settle their own reservations.
    if (!plan.residentAgentIds.has(id) && !retainedIds.has(id)) purgedAgentIds.add(id);
  }
  for (const id of retainedIds) purgedAgentIds.delete(id);
  await releaseAgentReservations(purgedAgentIds);
  const cleared = plan.totalCleared - failures.length;
  cosEvents.emit('agents:changed', { action: 'cleared-completed', cleared, retained: retainedIds.size });
  return { cleared, retained: retainedIds.size };
}
