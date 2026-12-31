/** Start, stop, pause and resume the Chief of Staff daemon and its background services. */

import { maintenance } from '../../lib/maintenanceAdmission.js';
import { clearStaleActiveAgents } from '../appActivity.js';
import { schedule as scheduleEvent, cancel as cancelEvent } from '../eventScheduler.js';
import { sleep } from '../../lib/fileUtils.js';
import { getDomainMode } from '../../lib/domainAutonomy.js';
import { loadState, saveState, withStateLock, canQueueImprovementTasks, isDaemonRunning, setDaemonRunning } from './cosState.js';
import { cosEvents, emitLog } from './cosEvents.js';
import { runHealthCheck } from './cosHealthMonitor.js';
import { getCosTasks, getAllTasks, sweepResolvedFailureTasks } from './cosTaskStore.js';
// Resolving the persistent-mind adapter at boot keeps its tool registry off the daemon import path.
import { loadLateBoundService } from '../../lib/lateBoundServices.js';
import { archiveStaleAgents as _archiveStaleAgents } from './cosAgentArchive.js';
import { evaluateTasks, unblockExpiredCooldowns } from './cosTaskGenerator.js';
import { registerJobSchedules, unregisterJobSchedules, scheduleNextImprovementCheck } from './cosJobScheduler.js';
import { initializePersistentMindSupervisor, shutdownPersistentMindSupervisor, handlePersistentMindGlobalPause, handlePersistentMindGlobalResume, registerPersistentMindTurnAdapter, unregisterPersistentMindTurnAdapter } from '../persistent/persistentMindSupervisor.js';
import { requireCosOrphanRecoveryHandlers } from '../bootHookRegistry.js';
import { scheduleDequeue } from './cosDequeue.js';
import { resetOrphanedTasks } from './cosOrphanReset.js';

const RESUME_DEQUEUE_DELAY_MS = 500;
// CD recovery normally resolves in <100ms; hold start() at most this long so
// a stuck recovery doesn't block daemon boot indefinitely.
const CD_RECOVERY_BOOT_TIMEOUT_MS = 60_000;
// Initial idle-review queue kicks off after start() — far enough back that
// a fresh install isn't overwhelmed but close enough to not stall users.
const POST_STARTUP_QUEUE_DELAY_MS = 30_000;
// Boot can reach the auto-start path from more than one initializer while the
// server and runner settle. A boolean check is not sufficient: both callers
// can observe the daemon as stopped before either one sets the in-memory flag.
// Share the entire startup promise so recovery, scheduling, and the initial
// dequeue happen exactly once.
let daemonStartPromise = null;

/**
 * Start the CoS daemon
 */
export function start() {
  if (!daemonStartPromise) {
    daemonStartPromise = runStart().finally(() => {
      daemonStartPromise = null;
    });
  }
  return daemonStartPromise;
}

async function runStart() {
  if (isDaemonRunning()) {
    emitLog('info', '⏭️ CoS already running');
    return { success: true, unchanged: true };
  }

  emitLog('info', 'Starting Chief of Staff daemon...');

  const state = await withStateLock(async () => {
    const s = await loadState();
    s.running = true;
    await saveState(s);
    return s;
  }, 'runStart');

  setDaemonRunning(true);

  try {
    await bootDaemon(state);
  } catch (err) {
    // A failed start must not leave the flag reading "Already running" with
    // half the timers armed — tear down whatever was scheduled, then rethrow.
    console.error(`❌ CoS daemon start failed: ${err?.message || err}`);
    await teardownDaemon().catch(teardownErr =>
      console.error(`❌ CoS teardown after failed start failed: ${teardownErr?.message || teardownErr}`));
    throw err;
  }
  return { success: true };
}

async function bootDaemon(state) {
  // First clean up orphaned agents (agents marked running but no live process)
  const { cleanupOrphanedAgents } = requireCosOrphanRecoveryHandlers();
  const cleanedAgents = await cleanupOrphanedAgents();
  if (cleanedAgents > 0) {
    emitLog('info', `Cleaned up ${cleanedAgents} orphaned agent(s)`);
  }

  // Wait for Creative Director boot recovery to finish retiring stale CD
  // tasks before we reset orphans. Without this gate, resetOrphanedTasks
  // would respawn stale CD treatment/evaluate tasks before recovery can
  // mark them `completed`, racing two agents on the same project. The
  // promise resolves whether recovery ran successfully, was a no-op (no
  // mid-flight projects), or wasn't needed. 60s ceiling — recovery on a healthy boot
  // resolves in <100ms, but we'd rather pay a slow-boot tax than reopen
  // the duplicate-agent race when initMediaJobQueue or earlier startup
  // steps stall.
  const { cdRecoveryDone } = await import('../creativeDirector/recovery.js');
  await Promise.race([
    cdRecoveryDone,
    sleep(CD_RECOVERY_BOOT_TIMEOUT_MS),
  ]);

  // Then reset any orphaned in_progress tasks (no running agent)
  await resetOrphanedTasks({ bootRecovery: true });

  // Clear stale activeAgentId pointers in app-activity.json. Without this, an
  // idle-review agent that died across a restart (or a long-stale Feb-era state
  // file) leaves activeAgentId set forever — isAppOnCooldown treats that as
  // "agent still working" and queueEligibleImprovementTasks silently skips the
  // app every cycle. Re-load state since the orphan-cleanup steps above have
  // already mutated the on-disk agents map.
  const freshState = await loadState();
  const liveAgentIds = new Set(Object.keys(freshState.agents || {}));
  const { cleared: clearedActiveAgents } = await clearStaleActiveAgents(liveAgentIds).catch(err => {
    console.warn(`⚠️ clearStaleActiveAgents failed: ${err?.message || err}`, err?.stack || '');
    return { cleared: [] };
  });
  if (clearedActiveAgents.length > 0) {
    emitLog('info', `🧹 Cleared ${clearedActiveAgents.length} stale activeAgentId pointer(s) from app-activity`);
  }

  // Archive stale completed agents from state.json on startup
  const { archived } = await _archiveStaleAgents().catch(err => {
    console.warn(`⚠️ _archiveStaleAgents failed: ${err?.message || err}`, err?.stack || '');
    return { archived: 0 };
  });
  if (archived > 0) {
    emitLog('info', `📦 Startup: archived ${archived} stale agent(s) from state`);
  }

  // Lossless raw-recording maintenance; historical records never expire.
  scheduleEvent({
    id: 'cos-recording-maintenance', type: 'interval', intervalMs: 3600000,
    handler: async () => {
      const { runAutomaticAgentStorage } = await import('./cosAgentStorage.js');
      await runAutomaticAgentStorage();
    },
    metadata: { description: 'Compress old CoS raw recordings; retain run history' }
  });

  // Health check + orphan cleanup (15 min)
  scheduleEvent({
    id: 'cos-health-check',
    type: 'interval',
    intervalMs: state.config.healthCheckIntervalMs,
    handler: async () => {
      if (!isDaemonRunning()) return;
      await runHealthCheck();
      const cleaned = await cleanupOrphanedAgents();
      if (cleaned > 0) {
        emitLog('info', `🧹 Periodic cleanup: ${cleaned} orphaned agent(s)`);
      }
      await resetOrphanedTasks();
      const { settleBlockedProjectClaims } = await import('./cosBlockedImprovementTasks.js');
      await settleBlockedProjectClaims().catch(err => console.error(`❌ Blocked project claim verification failed: ${err.message}`));
      const { recoverBlockedSystemTasks } = await import('../blockedSystemInvestigation.js');
      await recoverBlockedSystemTasks().catch(err => console.error(`❌ Blocked-system investigation recovery failed: ${err.message}`));
      // Evaluation is event-driven, so without this cadence a timed pause
      // (`worktree-busy`, `orphan-cooldown`) whose `cooldownUntil` lapsed would
      // sit blocked until the next restart or manual evaluate.
      const revived = await getAllTasks()
        .then(({ user, cos: internal }) => unblockExpiredCooldowns(user, internal))
        .catch((err) => {
          console.warn(`⚠️ unblockExpiredCooldowns failed: ${err?.message || err}`);
          return 0;
        });
      if (revived > 0) scheduleDequeue();
      const { archived } = await _archiveStaleAgents().catch(err => {
        console.warn(`⚠️ _archiveStaleAgents failed: ${err?.message || err}`, err?.stack || '');
        return { archived: 0 };
      });
      if (archived > 0) {
        emitLog('info', `📦 Auto-archived ${archived} stale agent(s) from state`);
      }
      // Reap resolved failure artifacts (stale failure-blocked tasks +
      // investigations whose origin is gone/completed) via federation-safe
      // status flip — never deletion (#2619). Bounded per tick by the store.
      const swept = await sweepResolvedFailureTasks().catch((err) => {
        console.warn(`⚠️ sweepResolvedFailureTasks failed: ${err?.message || err}`);
        return { reaped: 0 };
      });
      if (swept.reaped > 0) {
        emitLog('info', `🧹 Auto-expired ${swept.reaped} resolved failure task(s) (${swept.staleBlocks} block(s), ${swept.investigations} investigation(s))`);
      }
    },
    metadata: { description: 'CoS health check + orphan cleanup + agent archival + failure-artifact reaper' }
  });

  // Pending-merge drain (30 min). `evaluateTasks` also sweeps opportunistically,
  // but evaluation is event-driven — with no periodic evaluation timer that drain
  // fires roughly once per restart, so a green merge-only PR opened while PortOS
  // runs would sit at `ticks: 0` forever (#3630). This timer is the cadence
  // `MAX_PENDING_MERGE_TICKS` is documented against, and it is deliberately NOT
  // coupled to any scheduled task — a disabled task must not strand queued
  // merges. Same autonomy gate as the evaluateTasks call site: merging writes to
  // a default branch, so it only runs when the user has CoS auto-run set to
  // `execute` and the daemon is not paused.
  // The reviewer's approvals still waiting on CI drain here too, one
  // `MAX_PENDING_APPROVAL_TICKS` tick per interval.
  // The handoff follow-up poll (mergeQueue.followUpHandoffReceipt) shares the
  // gate and is cancelled with the daemon.
  // Existing retirement journals must recover even when branch-reconcile is
  // disabled or every agent slot is occupied. The service reuses its exact cut;
  // it never goes through normal agent/worktree admission.
  scheduleEvent({
    id: 'cos-runtime-verification', type: 'interval', intervalMs: 60 * 1000,
    handler: async () => {
      if (await pendingMergeSweepBlocked()) return;
      const { sweepRuntimeVerifications } = await import('../runtimeVerification.js');
      await sweepRuntimeVerifications().catch(error => console.warn(`⚠️ Runtime verification deferred: ${error.message}`));
      // Same boot-commit question for a scheduled task parked behind a merged fix.
      const { sweepFixedFailureParks } = await import('../taskScheduleParkInvestigation.js');
      await sweepFixedFailureParks().catch(error => console.warn(`⚠️ Fixed failure-park release deferred: ${error.message}`));
    },
    metadata: { description: 'Resume runtime verification after a verified boot' },
  });
  const { PENDING_MERGE_SWEEP_INTERVAL_MS, setHandoffFollowUpGate } = await import('../mergeQueue.js');
  setHandoffFollowUpGate(pendingMergeSweepBlocked);
  scheduleEvent({
    id: 'cos-pending-merge-sweep',
    type: 'interval',
    intervalMs: PENDING_MERGE_SWEEP_INTERVAL_MS,
    handler: async () => {
      if (await pendingMergeSweepBlocked()) return;
      const mergeQueue = await import('../mergeQueue.js');
      const sweep = await mergeQueue.sweepPendingMergePrs().catch((err) => {
        console.warn(`⚠️ sweepPendingMergePrs failed: ${err?.message || err}`);
        return null;
      });
      if (sweep && (sweep.merged || sweep.escalated || sweep.timedOut)) {
        emitLog('info', `🤖 Pending merges: ${sweep.merged} merged, ${sweep.escalated} escalated, ${sweep.timedOut} timed out`);
      }
      const { sweepPendingApprovals } = await import('../prReviewer/approvalSweep.js');
      await sweepPendingApprovals().catch(err => console.warn(`⚠️ Pending review approval sweep failed: ${err.message}`));
      const { sweepPrRepairResolutions } = await import('../prRepairResolution.js');
      // Repair cognition can take minutes. Do not hold up the merge drain; its
      // own singleflight and persisted publishing checkpoint handle overlap.
      void sweepPrRepairResolutions().catch(() => console.warn('⚠️ Outside PR repair sweep could not complete'));
      // A pull request can also merge elsewhere, by hand or by the forge.
      await resumeDeferredCompletions({ mergedOnly: true })
        .catch(err => console.warn(`⚠️ Completion cleanup after a merge deferred: ${err.message}`));
    },
    metadata: { description: 'CoS pending merge-only PR and approved review drain' }
  });

  // Register autonomous job schedules (individual timers per job)
  await registerJobSchedules();

  // Schedule improvement task checks based on next due time
  await scheduleNextImprovementCheck();

  // Run initial evaluation to pick up existing pending tasks, then health check
  // Skip improvement task generation on startup to avoid spawning agents on fresh installs
  emitLog('info', 'Running initial task evaluation...');
  const { startFeatureAgentSchedule } = await import('../featureAgents.js');
  await startFeatureAgentSchedule().catch(error => emitLog('warn', `Feature Agent schedule unavailable: ${error.message}`));
  await evaluateTasks({ initialStartup: true });
  await runHealthCheck();
  const { createPersistentMindTurnAdapter } = await loadLateBoundService('persistentMindAdapter');
  await registerPersistentMindTurnAdapter(createPersistentMindTurnAdapter());
  await initializePersistentMindSupervisor();

  cosEvents.emit('status', { running: true });
  emitLog('success', 'CoS daemon started');

  // Finish the cleanup the previous process left pending.
  void resumeDeferredCompletions().catch(error => emitLog('warn', `Completion cleanup deferred after startup: ${error.message}`));

  // Queue due improvement tasks shortly after startup (not during initial eval
  // to avoid overwhelming fresh installs, but soon enough to not stall)
  scheduleEvent({
    id: 'cos-post-startup-queue',
    type: 'once',
    delayMs: POST_STARTUP_QUEUE_DELAY_MS,
    handler: async () => {
      if (!isDaemonRunning()) return;
      const state = await loadState();
      // Gate on the CoS auto-run domain (parity with evaluateTasks and the
      // cos-improvement-check timer) — see canQueueImprovementTasks.
      if (!canQueueImprovementTasks(state)) return;
      const cosTaskData = await getCosTasks();
      const { queueEligibleImprovementTasks } = await import('./cosImprovementTasks.js');
      await queueEligibleImprovementTasks(state, cosTaskData);
      scheduleDequeue();
    },
    metadata: { description: 'Queue due improvement tasks shortly after CoS startup' }
  });
}

/** Replay each pending completion cleanup once: after a restart or maintenance, and
 * (`mergedOnly`) when its pull request has merged since. Never starts a paused/stopped daemon.
 */
export async function resumeDeferredCompletions(options) {
  if (maintenance.held()) return { checked: 0, skipReason: 'maintenance-held' };
  const reason = await pendingMergeSweepBlocked();
  if (reason) return { checked: 0, skipReason: reason };
  const { finishPendingCompletions } = await import('../agent/agentReleasedCompletion.js');
  return finishPendingCompletions(async () => maintenance.held()
    ? 'maintenance-held' : pendingMergeSweepBlocked(), options);
}

// Null when a pending-merge sweep may merge, else the skip reason.
async function pendingMergeSweepBlocked() {
  if (!isDaemonRunning()) return 'daemon-stopped';
  const s = await loadState();
  if (s.paused) return 'daemon paused';
  if (getDomainMode(s.config, 'cos') !== 'execute') return 'CoS auto-run is not set to execute';
  return null;
}

/**
 * Stop the CoS daemon
 */
export async function stop() {
  // A Stop issued mid-start would otherwise see the flag already true, cancel
  // timers that don't exist yet, and then watch the resumed boot arm them all
  // (#11860). Let the start settle so Stop tears down a fully started daemon.
  if (daemonStartPromise) await daemonStartPromise.catch(() => {});
  if (!isDaemonRunning()) {
    return { success: true, unchanged: true };
  }

  await teardownDaemon();
  return { success: true };
}

async function teardownDaemon() {
  await shutdownPersistentMindSupervisor();
  unregisterPersistentMindTurnAdapter();

  // Cancel all scheduled events
  (await import('../featureAgents.js')).stopFeatureAgentSchedule();
  cancelEvent('cos-health-check');
  cancelEvent('cos-recording-maintenance');
  cancelEvent('cos-improvement-check');
  cancelEvent('cos-runtime-verification');
  cancelEvent('cos-pending-merge-sweep');
  cancelEvent('cos-post-startup-queue');
  (await import('../mergeQueue.js')).cancelHandoffFollowUps();
  await unregisterJobSchedules();

  await withStateLock(async () => {
    const state = await loadState();
    state.running = false;
    await saveState(state);
  }, 'teardownDaemon');

  setDaemonRunning(false);
  cosEvents.emit('status', { running: false });
}

/**
 * Pause the CoS daemon (for always-on mode)
 * Daemon stays running but skips evaluations
 */
export async function pause(reason = null) {
  const result = await withStateLock(async () => {
    const state = await loadState();

    if (state.paused) {
      return { success: true, unchanged: true, pausedAt: state.pausedAt };
    }

    state.paused = true;
    state.pausedAt = new Date().toISOString();
    state.pauseReason = reason;
    await saveState(state);

    emitLog('info', `CoS paused${reason ? `: ${reason}` : ''}`);
    cosEvents.emit('status:paused', { paused: true, pausedAt: state.pausedAt, reason });
    return { success: true, pausedAt: state.pausedAt };
  }, 'pause');
  if (result.success && !result.unchanged) await handlePersistentMindGlobalPause(reason || 'Chief of Staff paused');
  return result;
}

/**
 * Resume the CoS daemon from pause
 */
export async function resume() {
  const result = await withStateLock(async () => {
    const state = await loadState();

    if (!state.paused) {
      return { success: true, unchanged: true };
    }

    state.paused = false;
    state.pausedAt = null;
    state.pauseReason = null;
    await saveState(state);

    emitLog('info', 'CoS resumed');
    cosEvents.emit('status:resumed', { paused: false });
    return { success: true };
  }, 'resume');

  // Trigger immediate task dequeue on resume (outside lock to avoid holding it)
  if (!result.unchanged && isDaemonRunning()) {
    await handlePersistentMindGlobalResume();
    setTimeout(() => scheduleDequeue(), RESUME_DEQUEUE_DELAY_MS);
  }

  return result;
}

/**
 * Check if CoS is paused
 */
export async function isPaused() {
  const state = await loadState();
  return state.paused || false;
}

/**
 * Check if daemon is running
 */
export function isRunning() {
  return isDaemonRunning();
}
