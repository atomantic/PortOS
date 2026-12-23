/**
 * CoS Agent Lifecycle Module
 *
 * Agent register/update/complete/output/terminate/pause/kill/BTW and
 * single-agent reads. `completeAgent` is the only writer of a terminal agent
 * record: a `running` record whose process is gone is retired through it by
 * `cleanupOrphanedAgents` (agent/agentManagement.js), never written here (#18637). Extracted from the former monolithic cosAgents.js
 * (issue #2530); the date-bucket index + archive layout lives in cosAgentIndex.js
 * and is shared via loadAgentIndex/saveAgentIndex/getAgentDir.
 *
 * The `cosAgents.js` barrel that used to re-export this module is retired
 * (#3450) — callers import from here directly.
 */

import { ownRecord } from '../../lib/objects.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { isDeepStrictEqual } from 'node:util';
import { readFile, rm, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { cosEvents } from './cosEvents.js';
import { dashboardEvents } from '../dashboardEvents.js';
import { ServerError } from '../../lib/errorHandler.js';
import * as cosState from './cosState.js';
import { atomicWrite, ensureDir, readFileTail, safeJSONParse, tryReadFile } from '../../lib/fileUtils.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { recordDomainUsage } from '../domainUsage.js';
import { repairCodexTaskSummary } from '../codexSummaryRepair.js';
import {
  archivedRecordCacheEpoch, archivedRecordInvalidationsSince, loadAgentIndex, saveAgentIndex,
  getAgentDir, recordArchivedAgentOrder, moveAgentDir, writeArchivedAgentMetadata,
} from './cosAgentIndex.js';
import { boundCheckoutBranches, hasClaimCheckoutBindings } from '../completedCheckoutEvidence.js';
import { isAgentHandoff } from '../../lib/agent/agentOutcome.js';
import { collectProtectedCleanupOwners } from '../../lib/taskRetryHold.js';
import { releaseAgentReservation } from '../agent/agentMaintenanceReservations.js';
import { COMPLETION_RECEIPT_VERSION } from '../../lib/agent/agentCompletionStages.js';
import { getAgentRecord } from './cosAgentRecord.js';
import { captureAgentCompletionCheckouts } from './cosCompletionCheckoutCapture.js';

export { getAgentRecord };
export { retryCompletionCheckoutCapture } from './cosCompletionCheckoutCapture.js';
export {
  recordRepoStateVerification, reserveRepoCleanupRecovery, recordRepoCleanupRecovery, recordCleanupOutcome,
  recordSwarmCleanupDelivery, markSwarmCleanupContinuationIssued, recordSwarmCleanupContinuationAttempt,
  isSettleableCompletionReceipt, recordAuditFindingsReceipt, recordCompletionCleanup, recordCompletionAuditState,
  recordAbsentCheckoutRetirement, settleAbsentTaskCompletion,
} from './cosCompletionReceipts.js';

const ARCHIVE_METADATA_SCAN_CONCURRENCY = 32;
// Serialize unlocked disk moves per agentId so concurrent duplicate completions
// never race on the same flatDir -> targetDir rename/copy.
const inFlightAgentArchives = new Map();

function currentRestoreGeneration() {
  return 'getRestoreGeneration' in cosState && typeof cosState.getRestoreGeneration === 'function'
    ? cosState.getRestoreGeneration()
    : 0;
}

function resolveExistingAgentDir(agentId, dateStr) {
  if (dateStr) {
    const bucketDir = getAgentDir(agentId, dateStr);
    if (existsSync(bucketDir)) return bucketDir;
    const flatDir = join(cosState.AGENTS_DIR, agentId);
    if (existsSync(flatDir)) return flatDir;
    return bucketDir;
  }
  return getAgentDir(agentId);
}

function hasPendingRepoStateVerification(agent) {
  return agent?.status === 'completed' && agent?.metadata?.repoStateVerification?.status === 'pending';
}

const completionCheckoutBinding = ({ metadata: meta }) => [meta?.sourceWorkspace, meta?.workspacePath,
  meta?.isWorktree, hasClaimCheckoutBindings(meta), boundCheckoutBranches(meta)];

async function readArchivedVerificationRecord(id, date) {
  const content = await tryReadFile(join(cosState.AGENTS_DIR, date, id, 'metadata.json'));
  return content ? safeJSONParse(content, null, { logError: false }) : null;
}

// Snapshot membership before yielding. Writers can add records or change verification
// in the same bucket while the scan runs, so the locked phase checks both.
export async function scanArchivedVerifications() {
  const index = await loadAgentIndex();
  const epoch = archivedRecordCacheEpoch();
  const removable = new Map();
  await mapWithConcurrency([...index], ARCHIVE_METADATA_SCAN_CONCURRENCY, async ([id, date]) => {
    if (!date) return;
    const record = await readArchivedVerificationRecord(id, date);
    if (record?.status === 'completed' && !hasPendingRepoStateVerification(record)) removable.set(id, date);
  });
  return { epoch, removable };
}

export async function readProtectedCleanupOwners({ state, index, targetAgentId, archiveScan }) {
  const store = await import('./cosTaskStore.js').catch(err => {
    throw new ServerError(`Cannot verify task cleanup ownership: ${err.message}`, {
      status: 503, code: 'CLEANUP_OWNERSHIP_UNAVAILABLE',
    });
  });
  const getTaskView = 'getTaskView' in store ? store.getTaskView : null;
  if (typeof getTaskView !== 'function') {
    throw new ServerError('Cannot verify task cleanup ownership before deleting agent history', {
      status: 503, code: 'CLEANUP_OWNERSHIP_UNAVAILABLE',
    });
  }
  const view = await getTaskView({ kind: 'queue' }).catch(err => {
    throw new ServerError(`Cannot verify task cleanup ownership: ${err.message}`, {
      status: 503, code: 'CLEANUP_OWNERSHIP_UNAVAILABLE',
    });
  });
  if (!Array.isArray(view?.user?.tasks) || !Array.isArray(view?.cos?.tasks)) {
    throw new ServerError('Cannot verify task cleanup ownership before deleting agent history', {
      status: 503, code: 'CLEANUP_OWNERSHIP_UNAVAILABLE',
    });
  }
  const protectedOwners = collectProtectedCleanupOwners([...view.user.tasks, ...view.cos.tasks]);
  // Completion is persisted before its task hold; pending repo-state verification
  // on a resident or archived completion record also protects restart evidence.
  for (const [id, agent] of Object.entries(state.agents)) {
    if (hasPendingRepoStateVerification(agent)) protectedOwners.ownerIds.add(id);
  }
  if (!targetAgentId) {
    const { reset, ids } = archivedRecordInvalidationsSince(archiveScan.epoch);
    for (const id of ids) archiveScan.removable.delete(id);
    for (const [id, date] of index) {
      // Resident records shadow archive copies. Defer unseen or changed archives
      // to the next clear instead of reading historical files under the lock.
      if (!state.agents[id] && (reset || archiveScan.removable.get(id) !== date)) protectedOwners.ownerIds.add(id);
    }
  } else if (!state.agents[targetAgentId] && !protectedOwners.isProtected(targetAgentId)) {
    const date = index.get(targetAgentId);
    if (date && hasPendingRepoStateVerification(await readArchivedVerificationRecord(targetAgentId, date))) {
      protectedOwners.ownerIds.add(targetAgentId);
    }
  }
  return protectedOwners;
}

export async function registerAgent(agentId, taskId, metadata = {}) {
  const { checkoutSeeds: _seeds, supersededCheckoutSeeds: _superseded, ...untrustedMetadata } = metadata;
  metadata = untrustedMetadata;
  if (metadata.taskAnalysisType === 'do-release') {
    // A task's supplied metadata is not a server-observed checkout reservation.
    const { completedCheckouts: _completed, checkoutCapture: _capture, ...trusted } = metadata;
    metadata = trusted;
  }
  return cosState.withStateLock(async () => {
    const state = await cosState.loadState();

    const registered = {
      id: agentId,
      taskId,
      status: 'running',
      startedAt: new Date().toISOString(),
      metadata,
      output: []
    };
    if (['win32', 'linux', 'darwin'].includes(process.platform) && metadata.taskAnalysisType === 'do-release') {
      const { reserveWindowsAgentProcess } = await import('../../lib/windowsAgentProcess.js');
      await reserveWindowsAgentProcess(registered);
    }
    state.agents[agentId] = registered;

    state.stats.agentsSpawned++;
    await cosState.saveState(state, { changedAgentIds: [agentId] });

    cosEvents.emit('agent:spawned', state.agents[agentId]);
    return state.agents[agentId];
  }, 'registerAgent');
}

export async function updateAgent(agentId, updates) {
  return cosState.withStateLock(async () => {
    const state = await cosState.loadState();

    if (!ownRecord(state.agents, agentId)) {
      return null;
    }

    const current = state.agents[agentId];
    if (updates.metadata) {
      const { checkoutSeeds: _seeds, supersededCheckoutSeeds: _superseded, ...metadata } = updates.metadata;
      updates = { ...updates, metadata };
    }
    if (current.metadata?.taskAnalysisType === 'do-release' && updates.metadata) {
      // Only the ownership transaction and completion capture write these
      // fields; generic updates cannot manufacture or revoke their evidence.
      const { completedCheckouts: _completed, checkoutCapture: _capture, ...metadata } = updates.metadata;
      updates = { ...updates, metadata };
    }

    // Socket events, reconnect snapshots and finalization may arrive out of
    // order. Runner receipts outrank agent claims and only advance revision.
    const previousScan = state.agents[agentId].metadata?.securityScan;
    const incomingScan = updates.metadata?.securityScan;
    if (previousScan?.source === 'runner' && incomingScan
      && (incomingScan.source !== 'runner' || incomingScan.sequence <= previousScan.sequence)) {
      updates = { ...updates, metadata: { ...updates.metadata, securityScan: previousScan } };
    }

    // Merge metadata if present in updates
    if (updates.metadata) {
      state.agents[agentId] = {
        ...state.agents[agentId],
        ...updates,
        metadata: { ...state.agents[agentId].metadata, ...updates.metadata }
      };
    } else {
      state.agents[agentId] = { ...state.agents[agentId], ...updates };
    }
    await cosState.saveState(state, { changedAgentIds: [agentId] });

    // Completion writes the archive before later completion hooks enrich an
    // agent's metadata (task summaries, scan reports, etc.). Mirror those
    // post-completion updates into the archived metadata too, otherwise they
    // disappear as soon as in-memory retention expires. When the date-bucket
    // directory has not landed yet, never synthesize it before moveAgentDir
    // finishes — either let an in-flight archive sync it after landing, or
    // update the flat directory in place.
    const updatedAgent = state.agents[agentId];
    if (updatedAgent.status === 'completed' && updatedAgent.completedAt) {
      const { output: _output, ...metadata } = updatedAgent;
      const dateStr = updatedAgent.completedAt.slice(0, 10);
      const bucketDir = getAgentDir(agentId, dateStr);
      const flatDir = join(cosState.AGENTS_DIR, agentId);
      if (existsSync(bucketDir)) {
        await writeArchivedAgentMetadata(bucketDir, metadata);
      } else if (!inFlightAgentArchives.has(agentId) && existsSync(flatDir)) {
        await atomicWrite(join(flatDir, 'metadata.json'), metadata);
      }
    }

    cosEvents.emit('agent:updated', updatedAgent);
    return updatedAgent;
  }, 'updateAgent');
}

/**
 * Move a completed agent's directory into its `YYYY-MM-DD` bucket outside
 * `withStateLock`. Idempotent so the duplicate-completion path can re-run it
 * to finish an archive a prior call left half-done (an fs failure anywhere
 * after the state write) without touching the recorded verdict.
 */
async function archiveCompletedAgentFiles(agentId, agent) {
  const dateStr = agent.completedAt.slice(0, 10);
  const targetDir = join(cosState.AGENTS_DIR, dateStr, agentId);

  const runMove = async () => {
    // Skipped once the bucket dir exists — a prior completion already moved it.
    // Rewriting metadata into a recreated flat dir would both litter and let a
    // later caller's verdict reach the archive the state record no longer accepts.
    if (existsSync(targetDir)) return dateStr;

    await ensureDir(join(cosState.AGENTS_DIR, dateStr));

    // Write metadata to flat dir first (may already have output.txt/prompt.txt there)
    const flatDir = join(cosState.AGENTS_DIR, agentId);
    if (!existsSync(flatDir)) {
      await ensureDir(flatDir);
    }
    const { output: _output, ...agentWithoutOutput } = agent;
    await atomicWrite(join(flatDir, 'metadata.json'), agentWithoutOutput);

    // Move entire agent dir into date bucket (atomic on same filesystem).
    // Cross-filesystem / Windows-handle fallback copies bytes and rolls back a
    // partial target (the duplicate-completion repair reads an existing
    // `targetDir` as "already archived", so a partial one would strand the run).
    await moveAgentDir(flatDir, targetDir);
    return dateStr;
  };

  // Deduplicate concurrent disk moves for the same agentId (e.g. overlapping
  // duplicate completion calls) without blocking other agents or state writes.
  const prior = inFlightAgentArchives.get(agentId);
  if (prior) {
    await prior.catch(() => {});
    if (existsSync(targetDir)) return dateStr;
  }
  const work = runMove();
  inFlightAgentArchives.set(agentId, work);
  try {
    return await work;
  } finally {
    if (inFlightAgentArchives.get(agentId) === work) {
      inFlightAgentArchives.delete(agentId);
    }
  }
}

/**
 * Commit the archive index entry under `withStateLock` after the unlocked disk
 * move completes. Re-verifies restore generation and live record identity so a
 * live restore or concurrent deletion is never overwritten by stale archival
 * results. Returns a newer live record snapshot if post-completion enrichment
 * landed during the unlocked move so the caller can mirror it outside the lock.
 */
async function commitCompletedAgentIndex(agentId, snapshot, dateStr, startRestoreGen) {
  const targetDir = join(cosState.AGENTS_DIR, dateStr, agentId);
  return cosState.withStateLock(async () => {
    if (currentRestoreGeneration() !== startRestoreGen) return null;
    const state = await cosState.loadState();
    const current = ownRecord(state.agents, agentId);
    if (!current || current.status !== 'completed'
      || current.startedAt !== snapshot.startedAt
      || current.completedAt !== snapshot.completedAt) {
      return null;
    }
    if (!existsSync(targetDir)) return null;

    // Update index — deliberately NOT gated on the in-memory map already holding
    // this entry. A failed `saveAgentIndex` leaves the map updated, so a failed write
    // leaves the map correct while index.json on disk is missing the agent; after a
    // restart the archive would be unreachable from history. Re-running the write
    // is cheap (a small map, atomically written) and repairs exactly that.
    const idx = await loadAgentIndex();
    const hadEntry = idx.has(agentId);
    const previousDate = idx.get(agentId);
    idx.set(agentId, dateStr);
    // Project the completion order BEFORE saving: `saveAgentIndex` prunes the
    // projection to the ids the index owns, so recording after it is a no-op.
    try {
      await recordArchivedAgentOrder([{ ...current, id: agentId }]);
      await saveAgentIndex();
    } catch (err) {
      if (hadEntry) idx.set(agentId, previousDate);
      else idx.delete(agentId);
      throw err;
    }

    const enriched = !isDeepStrictEqual(current.metadata, snapshot.metadata)
      || !isDeepStrictEqual(current.result, snapshot.result);
    return enriched ? structuredClone(current) : null;
  }, 'completeAgent:index');
}

export async function completeAgent(agentId, result = {}) {
  const existing = await getAgentRecord(agentId);
  if (existing?.metadata?.taskAnalysisType === 'security' && existing.metadata.useRunner) {
    const { settleAgentSecurityScan } = await import('../agent/agentSecurityScan.js');
    const scanner = await settleAgentSecurityScan(agentId);
    if (scanner?.status === 'refused') result = { ...result, success: false, error: 'Security scanner safety refusal; automatic retry stopped' };
  }
  // Set inside the lock when the record is already terminal, so the post-lock
  // tail below (budget ledger + `agent:completed`) is skipped too — see #3384.
  let alreadyCompleted = false;
  const binding = existing && structuredClone(completionCheckoutBinding(existing));
  const capture = existing && existing.status !== 'completed' ? await captureAgentCompletionCheckouts(existing) : {};

  // Wrap all three phases (state commit, unlocked disk move, index commit) in
  // one backup publication lease so `acquireBackupSnapshotCut` drains the full
  // file-plus-index publication before taking a snapshot.
  const completed = await withBackupAssetPublication(async () => {
    const phase1 = await cosState.withStateLock(async () => {
      const startRestoreGen = currentRestoreGeneration();
      const state = await cosState.loadState();

      const agent = ownRecord(state.agents, agentId);
      if (!agent || !existing || agent.startedAt !== existing.startedAt) {
        return { completed: null, shouldArchive: false, startRestoreGen };
      }

      // Idempotence (#3384): six call sites funnel here and each carries the
      // "I might be second" assumption. A duplicate completion used to overwrite
      // the recorded verdict — a stray runner `agent:completed` once replaced a
      // real success with `success: false, exitCode: 143`, flipping the card to
      // Failed and requeueing a finished task. Caller-level guards read the record
      // outside this lock, so they narrow the window rather than closing it.
      // Guard on `completed` specifically, NOT `!== 'running'`: `paused` records
      // are legitimately completed on resume.
      if (agent.status === 'completed') {
        alreadyCompleted = true;
        // One exception to "do nothing": if a prior completion threw partway
        // through archiving, the record says completed but its directory never
        // reached the date bucket (or never got indexed). Return the recorded
        // snapshot so the unlocked phase finishes the job with the ALREADY-
        // RECORDED result rather than the second caller's (typically bogus) one.
        return {
          completed: agent,
          snapshot: structuredClone(agent),
          shouldArchive: Boolean(agent.completedAt),
          startRestoreGen,
        };
      }

      if (agent.status !== existing.status) {
        return { completed: null, shouldArchive: false, startRestoreGen };
      }
      // If the run's bindings changed during Git reads, retain no authority from
      // the old branches. Recovery can still verify delivery independently.
      const { completedCheckouts, checkoutCapture } = isDeepStrictEqual(binding, completionCheckoutBinding(agent)) ? capture
        : { completedCheckouts: [], checkoutCapture: { status: 'pending', reason: 'checkout-evidence-unavailable',
          targets: [], unknown: true, observedAt: new Date().toISOString() } };
      if (checkoutCapture) result = { ...result, executionSuccess: result.executionSuccess ?? (result.success === true) };

      const { requireCheckoutSettlement: _requireCheckoutSettlement, ...persistedResult } = result;
      result = persistedResult;

      const cleanup = agent.metadata?.completionCleanup;
      const cleanupContext = cleanup?.replay || cleanup?.context;
      const metadata = { ...agent.metadata,
        completionCleanup: { version: COMPLETION_RECEIPT_VERSION, stages: {}, ...cleanup, startedAt: agent.startedAt,
          status: cleanupContext ? cleanup.status || 'pending' : 'abandoned',
          ...(!cleanupContext && { reason: 'completion-context-unavailable' }) },
        ...(completedCheckouts ? { checkoutCapture: checkoutCapture || { status: 'captured' } } : {}),
        ...((result.success || result.cleanupPending === true || checkoutCapture?.status === 'pending') && (agent.metadata?.isWorktree || hasClaimCheckoutBindings(agent.metadata))
          ? { repoStateVerification: { status: 'pending' } } : {}),
      };
      state.agents[agentId] = {
        ...agent, status: 'completed', completedAt: new Date().toISOString(),
        result: { validationPassed: null, ...result }, metadata,
      };
      if (completedCheckouts) state.agents[agentId].metadata = { ...state.agents[agentId].metadata, completedCheckouts };

      if (result.success) {
        state.stats.tasksCompleted++;
      } else if (!isAgentHandoff({ result })) {
        // `resumed` records are retired by `resumeAgent`, not failed: the user paused
        // the run and its task is already requeued, so the continuation will land in
        // one of these two counters itself. Counting it here reports an error the user
        // caused deliberately and never saw.
        //
        // Asked of the bare `result` because the record does not exist yet — this is
        // the same predicate every downstream reader uses (`lib/agent/agentOutcome.js`),
        // not a second spelling of it.
        state.stats.errors = (state.stats.errors || 0) + 1;
      }

      await cosState.saveState(state, { changedAgentIds: [agentId] });
      // `agent:completed` is intentionally emitted later, after the domain-usage
      // ledger is updated (see the recordDomainUsage block below, #1683). Do NOT
      // move it back here. `agent:updated` carries no scheduling side effect, so it
      // stays inside the lock.
      cosEvents.emit('agent:updated', state.agents[agentId]);

      return {
        completed: state.agents[agentId],
        snapshot: structuredClone(state.agents[agentId]),
        shouldArchive: true,
        startRestoreGen,
      };
    }, 'completeAgent');

    if (!phase1.completed) return null;

    if (phase1.shouldArchive) {
      const dateStr = await archiveCompletedAgentFiles(agentId, phase1.snapshot);
      const enriched = await commitCompletedAgentIndex(agentId, phase1.snapshot, dateStr, phase1.startRestoreGen);
      if (enriched) {
        const targetDir = join(cosState.AGENTS_DIR, dateStr, agentId);
        if (existsSync(targetDir)) {
          const { output: _output, ...recordWithoutOutput } = enriched;
          await writeArchivedAgentMetadata(targetDir, recordWithoutOutput);
        }
      }
    }

    return phase1.completed;
  });

  // A duplicate completion never runs the completion tail: re-recording the
  // domain-usage action would double-charge the daily budget, and re-emitting
  // `agent:completed` would re-run the scheduler hand-off for an agent that
  // already finished (#3384). The existing record still comes back to the caller.
  if (alreadyCompleted) {
    return completed;
  }

  // Daily CoS budget accounting (#711): all non-user runs, including on-demand
  // work that bypasses the auto-run mode gate and pause, count toward the
  // domain's actions/minutes ledger. Recorded outside the state lock
  // (separate ledger file + write tail) so it never serializes against state.json.
  //
  // This MUST land before the `agent:completed` emit below: that event's handler
  // schedules `dequeueNextTask()`, whose daily action-budget gate reads this
  // ledger. Recording first ensures the gate counts the just-finished action, so
  // a perpetual drain can't admit one spawn past `maxActionsPerDay` at the
  // boundary (#1683).
  if (completed?.metadata?.taskType && completed.metadata.taskType !== 'user') {
    await recordDomainUsage('cos', { actions: 1, ms: Number(result.duration) || 0 })
      .catch(err => console.error(`❌ Failed to record CoS budget usage for ${agentId}: ${err.message}`));
  }

  // Emit now that the ledger reflects this action (#1683). Fires for every
  // completed agent, matching prior behavior — only the timing moved.
  if (completed) {
    dashboardEvents.emit('leftover-branches:stale');
    cosEvents.emit('agent:completed', completed);
  }

  return completed;
}

export async function appendAgentOutput(agentId, line) {
  const result = await cosState.withStateLock(async () => {
    const state = await cosState.loadState();

    if (!ownRecord(state.agents, agentId)) {
      return null;
    }

    state.agents[agentId].output.push({
      timestamp: new Date().toISOString(),
      line
    });

    // Trim to last 1000 lines in state
    if (state.agents[agentId].output.length > 1000) {
      state.agents[agentId].output = state.agents[agentId].output.slice(-1000);
    }

    await cosState.saveState(state, { changedAgentIds: [agentId] });
    return state.agents[agentId];
  }, 'appendAgentOutput');

  if (result) {
    cosEvents.emit('agent:output', { agentId, line });
  }

  return result;
}

// Batched variant — single state load+save for many lines. Used by the TUI
// spawner to avoid write-amplification on chatty TUIs that emit hundreds of
// lines per second; per-line appendAgentOutput would re-load and re-save the
// entire state JSON for every line.
export async function appendAgentOutputLines(agentId, lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  const result = await cosState.withStateLock(async () => {
    const state = await cosState.loadState();
    if (!ownRecord(state.agents, agentId)) return null;
    const timestamp = new Date().toISOString();
    for (const line of lines) {
      state.agents[agentId].output.push({ timestamp, line });
    }
    if (state.agents[agentId].output.length > 1000) {
      state.agents[agentId].output = state.agents[agentId].output.slice(-1000);
    }
    await cosState.saveState(state, { changedAgentIds: [agentId] });
    return state.agents[agentId];
  }, 'appendAgentOutputLines');

  if (result) {
    for (const line of lines) {
      cosEvents.emit('agent:output', { agentId, line });
    }
  }

  return result;
}

// Debounce window for batching streamed agent output to state. A chatty
// producer (CoS Runner stream events, non-stream CLI stdout) can emit dozens
// of lines/sec; without batching, each line round-trips a full state
// load+save (see appendAgentOutput). 250ms is invisible to the live tail but
// cuts state I/O by 1-2 orders of magnitude. Matches OUTPUT_FLUSH_INTERVAL_MS
// in agentTuiSpawning.js.
const OUTPUT_FLUSH_INTERVAL_MS = 250;

// Debounced per-agent output batcher. Wraps appendAgentOutputLines with a
// ~250ms flush window so a hot streaming producer triggers one state load+save
// per window instead of per line — the write-amplification guard documented in
// AGENTS.md ("High-frequency state writes must batch"). The TUI spawner rolls
// its own equivalent inline because it co-flushes an output.txt appendFile in
// the same batch; producers that only need the state write should use this.
//
// Callers MUST `await flush()` in their finish/cleanup path before the
// completion event so the final lines land before the agent is marked done.
export function createAgentOutputBatcher(agentId, { intervalMs = OUTPUT_FLUSH_INTERVAL_MS, flushBatch } = {}) {
  let pending = [];
  let timer = null;
  let flushing = null;

  const drain = async () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    // Swallow+log state-write failures so neither the debounced timer nor a
    // caller's `await flush()` ever rejects — this runs in child-process /
    // timer callbacks where an uncaught throw would crash Node (AGENTS.md "No
    // try/catch" exception). The authoritative transcript lives in output.txt;
    // a dropped live-tail batch is non-fatal. Mirrors the TUI spawner's
    // `.catch(() => {})` on its own batched append.
    await (flushBatch ? flushBatch(batch) : appendAgentOutputLines(agentId, batch)).catch((err) => {
      console.error(`❌ agent ${agentId} output batch flush failed: ${err.message}`);
    });
  };

  const schedule = () => {
    if (timer || flushing) return;
    timer = setTimeout(() => {
      timer = null;
      flushing = drain().finally(() => {
        flushing = null;
        // Catch lines that arrived during the in-flight drain — without this a
        // producer that goes quiet right after the timer fires strands its last
        // batch in `pending` until flush().
        if (pending.length > 0) schedule();
      });
    }, intervalMs);
  };

  return {
    push(lineOrLines) {
      if (Array.isArray(lineOrLines)) {
        if (lineOrLines.length === 0) return;
        pending.push(...lineOrLines);
      } else {
        pending.push(lineOrLines);
      }
      schedule();
    },
    // Wait for any in-flight drain, then fully empty `pending`. A push can race
    // in during an awaited drain, so loop until nothing is left rather than
    // draining a fixed number of times (which could strand a late line to the
    // debounce timer). flush() is only called once the producer has stopped, so
    // the loop terminates promptly.
    async flush() {
      if (flushing) await flushing;
      while (pending.length > 0) await drain();
    },
  };
}

// Get all agents from in-memory state (includes running and recently completed; archived agents loaded via getAgentsByDate)
export async function getAgents() {
  const state = await cosState.loadState();
  return Object.values(state.agents);
}

/**
 * Is this agent record still work in flight, rather than a run PortOS has
 * already finalized?
 *
 * `completed` is the only terminal status; a missing record is terminal too,
 * because a finalized agent is archived out of `state.agents` into its date
 * bucket, and an id that was never registered is not a run at all. `paused`
 * counts as live: its task is still owed a resume, and pausing already removes
 * the agent from the in-memory maps, so it can never inflate a map-derived
 * count on its own.
 */
export const isLiveAgentRecord = (record) => Boolean(record) && record.status !== 'completed';

/**
 * Returned by `readAgentRecordOrUnreadable` when the READ ITSELF failed — which
 * is not the same answer as `null` ("there is genuinely no such record"), and
 * leads to the opposite decision: an absent record means the run is finalized
 * and its tracking can go, while a failed read proves nothing and must leave
 * live state alone.
 */
export const AGENT_RECORD_UNREADABLE = Symbol('agent-record-unreadable');

/**
 * `getAgentRecord` that reports an I/O failure as `AGENT_RECORD_UNREADABLE`
 * instead of collapsing it into `null`. Pair it with `isLiveAgentRecord`:
 *
 *   const read = await readAgentRecordOrUnreadable(id);
 *   if (read !== AGENT_RECORD_UNREADABLE && !isLiveAgentRecord(read)) { … }
 */
export const readAgentRecordOrUnreadable = (agentId) =>
  getAgentRecord(agentId).then(record => record, () => AGENT_RECORD_UNREADABLE);

/**
 * Narrow a set of in-memory agent ids to the ones PortOS still considers work
 * in flight.
 *
 * The in-memory maps (`activeAgents` / `runnerAgents`) are not self-cleaning:
 * `syncRunnerAgents` adopts whatever `GET /agents` on the CoS Runner reports,
 * so a TUI PTY the runner never managed to kill stays "active" for the life of
 * the process. That is how the Update page came to sit on "4 CoS agents are
 * currently running" above an empty agent list — four finalized codex TUIs the
 * runner was still advertising, blocking the restart that would have cleared
 * them. `registerAgent` writes the record before the spawn, and the whole spawn
 * runs inside `spawningTasks`, so no genuinely starting agent falls through.
 *
 * **Fails CLOSED.** The one caller gates a pm2 restart that severs live agents,
 * so this reads the records through `readAgentsStateForSafetyCheck` — which
 * reports whether they could be established at all — rather than `loadState`,
 * which silently substitutes an EMPTY default state for a corrupt file. Reading
 * that default would judge every tracked id finalized and hand the gate a
 * confident zero, restarting PortOS out from under whatever was running. When
 * the records cannot be trusted, every tracked id counts as live instead.
 */
export async function filterLiveAgentIds(agentIds) {
  if (agentIds.length === 0) return [];
  const ids = [...new Set(agentIds)];
  const { trusted, agents } = await cosState.readAgentsStateForSafetyCheck();
  if (!trusted || !agents) {
    console.warn(`⚠️ CoS agent records could not be established — treating all ${ids.length} tracked agent(s) as live`);
    return ids;
  }
  return ids.filter(id => isLiveAgentRecord(agents[id]));
}

// Transcript read caps for `getAgent` (#3498). `output.txt` is append-only and
// has no upper bound — a long TUI run writes tens of MB — so reading it whole
// and mapping EVERY line to a `{ line, timestamp }` object spiked heap by
// ~2x the file size per request. Both caps are load-bearing and neither
// subsumes the other:
//   - the LINE cap bounds the object count (the allocation the issue is about)
//   - the BYTE cap bounds the string read, because a repaint-heavy TUI spool
//     can be one multi-MB "line" with no newlines at all, on which a
//     line-based tail is a no-op.
export const AGENT_OUTPUT_TAIL_LINES = 1000;
export const AGENT_OUTPUT_TAIL_BYTES = 512 * 1024;

/**
 * Tail an agent's `output.txt` into the `{ line, timestamp }` shape the UI
 * renders, reading at most `maxBytes` from the end of the file and keeping at
 * most `limit` lines.
 *
 * Deliberately tail-only: an `offset` from the head of the file would have to
 * read everything before it, which is the exact cost this cap exists to avoid.
 * The interesting end of an agent transcript is the end (that's where the
 * failure and the summary are), so the trailing window is what callers want.
 *
 * @returns {Promise<{ lines: string[], truncated: boolean, totalBytes: number }|null>}
 *          null when the file is missing or unreadable. `totalBytes` is the
 *          size of the WHOLE transcript on disk, not of the window returned.
 */
export async function readAgentTranscriptTail(outputFile, { limit = AGENT_OUTPUT_TAIL_LINES, maxBytes = AGENT_OUTPUT_TAIL_BYTES } = {}) {
  // Stat separately from the tail read: the caller needs the FULL on-disk size
  // for the truncation marker, and `readFileTail` only hands back the window.
  const info = await stat(outputFile).catch(() => null);
  if (!info) return null;
  const text = await readFileTail(outputFile, maxBytes);
  if (text === null) return null;
  const clippedByBytes = info.size > maxBytes;
  // The byte window can start mid-line (and mid-multibyte-character), so drop
  // the leading fragment rather than surfacing a garbled partial line — UNLESS
  // it is the only thing in the window. A repainted TUI transcript is one
  // enormous newline-free line, and dropping it would hand the UI an empty
  // transcript for a file that is plainly not empty; a partial last screen
  // beats nothing.
  const split = text.split('\n');
  const kept = split.filter(line => line.trim());
  const withoutFragment = clippedByBytes ? split.slice(1).filter(line => line.trim()) : kept;
  const lines = withoutFragment.length > 0 ? withoutFragment : kept;
  const clippedByLines = lines.length > limit;
  return {
    lines: clippedByLines ? lines.slice(-limit) : lines,
    truncated: clippedByBytes || clippedByLines,
    totalBytes: info.size
  };
}

/**
 * The agent record hydrated with the TAIL of its on-disk transcript.
 *
 * Callers that only need the record's fields should use `getAgentRecord` —
 * this one still touches the filesystem. When the transcript is longer than
 * the caps, the result carries `outputTruncated: true` so the UI can say the
 * transcript was clipped instead of silently presenting a partial log as whole.
 *
 * @param {string} agentId
 * @param {Object} [options]
 * @param {number} [options.limit=AGENT_OUTPUT_TAIL_LINES] - Max transcript lines to return (from the tail)
 * @param {number} [options.maxBytes=AGENT_OUTPUT_TAIL_BYTES] - Max bytes to read from the end of output.txt
 */
export async function getAgent(agentId, { limit = AGENT_OUTPUT_TAIL_LINES, maxBytes = AGENT_OUTPUT_TAIL_BYTES } = {}) {
  let agent = await getAgentRecord(agentId);
  if (!agent) return null;

  // Completed agents live in date buckets; paused agents remain in the flat
  // agent dir but should still expose their preserved transcript. During
  // unlocked archival, fall back to the flat directory until the bucket lands.
  if (agent.status === 'completed' || agent.status === 'paused') {
    const dateStr = agent.status === 'completed' ? agent.completedAt?.slice(0, 10) : null;
    const agentDir = resolveExistingAgentDir(agentId, dateStr);
    const repaired = await repairCodexTaskSummary(agentDir, agent);
    if (repaired) agent = { ...agent, metadata: { ...agent.metadata, taskSummary: repaired } };
    const outputFile = join(agentDir, 'output.txt');
    const tail = await readAgentTranscriptTail(outputFile, { limit, maxBytes });
    if (tail) {
      const timestamp = agent.completedAt || agent.pausedAt;
      return {
        ...agent,
        output: tail.lines.map(line => ({ line, timestamp })),
        outputTruncated: tail.truncated,
        outputTotalBytes: tail.totalBytes
      };
    }
  }

  return agent;
}

// Read the prompt that was sent to an agent at spawn time.
// Used by the AgentCard UI to let the user inspect what was pasted into the
// TUI / sent to the CLI so the prompt can be iterated on.
export async function getAgentPrompt(agentId) {
  const agent = await getAgentRecord(agentId);
  if (!agent) throw new ServerError('Agent not found', { status: 404, code: 'NOT_FOUND' });
  const date = agent.archiveDate || (agent.status === 'completed' ? agent.completedAt?.slice(0, 10) : null);
  const promptPath = join(resolveExistingAgentDir(agentId, date), 'prompt.txt');
  let prompt;
  try {
    prompt = await readFile(promptPath, 'utf8');
  } catch (err) {
    // If the directory moved into its date bucket mid-read, retry once from the bucket.
    const bucketPromptPath = date ? join(getAgentDir(agentId, date), 'prompt.txt') : null;
    if (err.code === 'ENOENT' && bucketPromptPath && bucketPromptPath !== promptPath && existsSync(bucketPromptPath)) {
      prompt = await readFile(bucketPromptPath, 'utf8');
    } else if (err.code === 'ENOENT') {
      throw new ServerError('Prompt file not found', { status: 404, code: 'NOT_FOUND' });
    } else {
      throw err;
    }
  }
  return { prompt, bytes: Buffer.byteLength(prompt) };
}

// `pauseAgent` / `killAgent` / `getAgentProcessStats` moved to
// `agentOrchestrator.js` (#3450). They lived here as deferred-import forwarders
// into the process layer, which this STATE layer cannot import statically
// without inverting the layering — so do not re-add one. Ask the facade for a
// transition; `server/test/guards/modules/serviceImportCycles.test.js` fails on any new deferred import of
// `agentManagement.js` from this file.

// Execution modes whose PTY is a Claude Code TUI we can paste into: 'tui' is a
// direct child session, 'runner-tui' is the same TUI hosted by the durable CoS
// runner (registered in shell.js as an external session, so paste works alike).
const CLAUDE_TUI_EXECUTION_MODES = new Set(['tui', 'runner-tui']);

// Send a BTW (additional context) message to a running agent.
//
// BTW is only supported for Claude Code TUI agents — the message gets
// bracket-pasted directly into the live PTY session as if the user typed it
// themselves. The legacy BTW.md path is gone: it required headless agents to
// poll a file mid-run, which most CLIs (codex / antigravity / LM Studio) don't do
// reliably anyway, and the indirection had to be reflected in the prompt with
// a brittle "check this file" instruction. Other TUI kinds (codex, antigravity)
// don't honor bracketed-paste in the same way, so they're not eligible
// either.
export async function sendBtwToAgent(agentId, message) {
  const agentInfo = await cosState.withStateLock(async () => {
    const state = await cosState.loadState();
    const agent = ownRecord(state.agents, agentId);
    if (!agent) throw new ServerError('Agent not found', { status: 404, code: 'NOT_FOUND' });
    if (agent.status !== 'running') throw new ServerError('Agent is not running', { status: 400, code: 'INVALID_STATE' });
    if (!CLAUDE_TUI_EXECUTION_MODES.has(agent.metadata?.executionMode)) {
      throw new ServerError('BTW is only supported for Claude Code TUI agents.', { status: 400, code: 'INVALID_STATE' });
    }
    if (agent.metadata?.tuiKind !== 'claude') {
      throw new ServerError(`BTW is only supported for Claude Code TUI agents (this agent runs ${agent.metadata.tuiKind || 'an unknown TUI'}).`, { status: 400, code: 'INVALID_STATE' });
    }
    if (!agent.metadata?.tuiSessionId) {
      throw new ServerError('Agent has no attached TUI session', { status: 400, code: 'INVALID_STATE' });
    }
    return { tuiSessionId: agent.metadata.tuiSessionId };
  }, 'sendBtwToAgent');

  const shellService = await import('../shell.js');
  if (!shellService.getSession(agentInfo.tuiSessionId)) {
    throw new ServerError('TUI session is no longer alive', { status: 400, code: 'INVALID_STATE' });
  }
  // Bracketed-paste + delayed Enter, mirroring the initial prompt paste in
  // agentTuiSpawning.js: Claude Code commits the paste buffer before the
  // submit arrives, so multi-line messages land as a single paste event.
  shellService.pasteToSession(agentInfo.tuiSessionId, message, { label: '[cosAgents] BTW' });

  // Track in agent state (cap at 50 messages)
  const timestamp = new Date().toISOString();
  await cosState.withStateLock(async () => {
    const state = await cosState.loadState();
    if (!ownRecord(state.agents, agentId)) return;
    if (!state.agents[agentId].btwMessages) {
      state.agents[agentId].btwMessages = [];
    }
    state.agents[agentId].btwMessages.push({ message, timestamp });
    if (state.agents[agentId].btwMessages.length > 50) {
      state.agents[agentId].btwMessages = state.agents[agentId].btwMessages.slice(-50);
    }
    await cosState.saveState(state, { changedAgentIds: [agentId] });
  }, 'sendBtwToAgent');

  cosEvents.emit('agent:btw', { agentId, message, timestamp });
  return { success: true, delivered: 'tui-paste', tuiSessionId: agentInfo.tuiSessionId };
}

// Delete a single agent from state and disk
export async function deleteAgent(agentId) {
  return withBackupAssetPublication(() => cosState.withStateLock(async () => {
    const state = await cosState.loadState();
    const idx = await loadAgentIndex();

    const agent = ownRecord(state.agents, agentId);
    const inIndex = idx.has(agentId);
    if (!agent && !inIndex) {
      throw new ServerError('Agent not found', { status: 404, code: 'NOT_FOUND' });
    }

    const protectedOwners = await readProtectedCleanupOwners({ state, index: idx, targetAgentId: agentId });
    if (protectedOwners.isProtected(agentId)) {
      throw new ServerError(
        `Agent ${agentId} is still needed for task cleanup and cannot be deleted until that work is verified`,
        { status: 409, code: 'AGENT_CLEANUP_OWNED' },
      );
    }

    const wasRunning = agent?.status === 'running';
    delete state.agents[agentId];
    await cosState.saveState(state, { changedAgentIds: [agentId] });

    // Persist reference removal before deleting bytes. Failed index writes
    // retain both the disk tree and its cached lookup for a safe retry.
    const agentDir = getAgentDir(agentId);
    const previousDate = idx.get(agentId);
    idx.delete(agentId);
    try { await saveAgentIndex(); }
    catch (err) { if (inIndex) idx.set(agentId, previousDate); throw err; }
    if (existsSync(agentDir)) {
      await rm(agentDir, { recursive: true }).catch(err => console.error(`❌ Failed to remove agent ${agentId} directory: ${err.message}`));
    }

    cosEvents.emit('agents:changed', { action: 'deleted', agentId });
    // A purged record can never settle its own reservation; a live run keeps its hold.
    if (!wasRunning) await releaseAgentReservation(agentId);
    return { success: true, agentId };
  }, 'deleteAgent'));
}
