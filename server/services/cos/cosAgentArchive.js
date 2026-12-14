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
import { readdir, rename, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { cosEvents } from './cosEvents.js';
import { loadState, saveState, withStateLock, AGENTS_DIR } from './cosState.js';
import { atomicWrite, ensureDir } from '../../lib/fileUtils.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { loadAgentIndex, saveAgentIndex, recordArchivedAgentOrder, moveAgentDir, writeArchivedAgentMetadata } from './cosAgentIndex.js';
import { readProtectedCleanupOwners, scanArchivedVerifications } from './cosAgentLifecycle.js';
import { releaseAgentReservations } from '../agent/agentMaintenanceReservations.js';

const ARCHIVE_CLEANUP_CONCURRENCY = 32;

// Archive stale completed agents from state.json.
// Completed agents are already persisted to per-agent metadata files on disk
// (metadata.json) by completeAgent(), so removing them from state.json only
// reduces the size of the in-memory state and the state.json file.
export async function archiveStaleAgents() {
  return withBackupAssetPublication(() => withStateLock(async () => {
    const state = await loadState();
    const retentionMs = state.config.completedAgentRetentionMs ?? 86400000;
    const cutoff = Date.now() - retentionMs;

    const staleIds = Object.keys(state.agents).filter(id => {
      const agent = state.agents[id];
      if (agent.status !== 'completed') return false;
      const completedAt = agent.completedAt ? new Date(agent.completedAt).getTime() : 0;
      return completedAt > 0 && completedAt < cutoff;
    });

    if (staleIds.length === 0) return { archived: 0 };

    const idx = await loadAgentIndex();
    const archived = [];
    const evict = [];

    for (const id of staleIds) {
      // Ensure agent is persisted to date-bucketed disk before removing from state
      if (!idx.has(id)) {
        const agent = state.agents[id];
        const dateStr = agent.completedAt?.slice(0, 10);
        if (!dateStr) continue;
        const bucketDir = join(AGENTS_DIR, dateStr);
        await ensureDir(bucketDir);

        const { output, ...agentWithoutOutput } = agent;
        const flatDir = join(AGENTS_DIR, id);
        const targetDir = join(bucketDir, id);

        if (existsSync(flatDir) && !existsSync(targetDir)) {
          // Write metadata then move (byte-safe fallback that never deletes the
          // source unless the whole copy landed)
          await atomicWrite(join(flatDir, 'metadata.json'), agentWithoutOutput);
          await moveAgentDir(flatDir, targetDir)
            .catch(err => console.error(`❌ Failed to archive agent ${id}: ${err.message}`));
          if (!existsSync(targetDir)) continue; // Skip index update if move failed
        } else if (!existsSync(join(targetDir, 'metadata.json'))) {
          await writeArchivedAgentMetadata(targetDir, agentWithoutOutput);
        }

        idx.set(id, dateStr);
        archived.push({ ...agent, id });
      }

      evict.push(id);
    }

    // Publish archive membership before evicting the live record. Until then
    // the live record shadows its archive copy during safety checks.
    await recordArchivedAgentOrder(archived);
    await saveAgentIndex();
    const agents = { ...state.agents };
    for (const id of evict) delete agents[id];
    await saveState({ ...state, agents }, { changedAgentIds: evict });
    console.log(`📦 Archived ${evict.length} stale agents from state.json (retained on disk)`);
    cosEvents.emit('agents:changed', { action: 'auto-archive', archived: evict.length });
    return { archived: evict.length };
  }, 'archiveStaleAgents'));
}

// Clear completed agents from state, cache, and disk
export async function clearCompletedAgents() {
  return withBackupAssetPublication(async () => {
    // A previous clear may have stopped after detaching its trees.
    const entries = await readdir(AGENTS_DIR).catch(err => { if (err.code === 'ENOENT') return []; throw err; });
    const retired = entries.filter(name => /^\.cleared-[a-f0-9-]{36}$/.test(name)).map(name => join(AGENTS_DIR, name));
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
  return withStateLock(async () => {
    const state = await loadState();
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
      await saveState(state, { changedAgentIds: removableStateIds });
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

    // Whole buckets with no retained entries can be removed in one pass; mixed
    // buckets remove only the unprotected agent directories inside them.
    const failedBuckets = new Set();
    const failedAgents = new Set();
    const stage = async path => {
      const destination = join(AGENTS_DIR, `.cleared-${randomUUID()}`);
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
    for (const date of allDates) {
      if (retainedDates.has(date)) continue;
      if (!await stage(join(AGENTS_DIR, date))) failedBuckets.add(date);
    }
    for (const [id, date] of removedIndexEntries) {
      if (!retainedDates.has(date)) continue;
      if (!await stage(join(AGENTS_DIR, date, id))) failedAgents.add(id);
    }
    const failures = removedIndexEntries.filter(([id, date]) => failedAgents.has(id) || failedBuckets.has(date));
    if (failures.length) {
      for (const [id, date] of failures) {
        idx.set(id, date);
        retainedIds.add(id);
      }
      await saveAgentIndex();
    }

    const purgedAgentIds = new Set(removableStateIds);
    for (const [id] of removedIndexEntries) {
      // Archive-only records can no longer settle their own reservations.
      if (!state.agents[id] && !retainedIds.has(id)) purgedAgentIds.add(id);
    }
    for (const id of retainedIds) purgedAgentIds.delete(id);
    await releaseAgentReservations(purgedAgentIds);
    const cleared = totalCleared - failures.length;
    cosEvents.emit('agents:changed', { action: 'cleared-completed', cleared, retained: retainedIds.size });
    return { cleared, retained: retainedIds.size };
  }, 'clearCompletedAgents');
}
