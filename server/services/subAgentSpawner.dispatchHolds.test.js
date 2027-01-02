/**
 * The dispatch HOLDS at the `task:ready` chokepoint, and what releases them.
 *
 * Each leaves the task queued for a condition that clears on its own, rather
 * than failing it:
 *
 *  - Runner down. `portos-cos` is a separate PM2 app the user can stop from the
 *    Apps page, and in runner mode it owns every agent process. Dispatching into
 *    a stopped runner is not a task failure, but both spawn arms recorded it as
 *    one — see the `task:ready` listener in subAgentSpawner.js for the two
 *    failure modes.
 *  - Self-update in progress (issue #4124). `/api/update/execute` refuses to
 *    start while an agent is live, but `update.sh` then spends seconds in git
 *    pull / submodule update / npm install before `pm2 delete`. An agent spawned
 *    in that window is severed by the restart.
 *
 *  - Forge unreachable (issue #5110). A task that promises a change request cannot
 *    finish with the forge down: the agent works, `git push` fails, and finalize
 *    records the non-actionable `forge-unreachable` — which retries, so one VPN
 *    drop re-ran the same agent three times before the task reached `blocked`.
 *
 *  - Local inference endpoint at capacity (issue #4834). A CoS agent runs a
 *    vendor CLI that talks to the local model server directly, so promptRunner's
 *    in-flight gate never sees it; two agents at one GPU takes an accelerator
 *    OOM. The slot is reserved across the spawn window and released after.
 *
 * The holds live in that listener, not inside `runAgentSpawn`, because a hold
 * below the spawn body's entry returns past `releaseAppReviewMarker` and strands
 * the synthetic "in review" marker for the whole outage (issue #989). The side
 * effects the dequeue tiers already committed — that marker and the scheduler's
 * `spawningJobIds` reservation — are released here instead.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const runnerHandlers = new Map();

vi.mock('./cos/cosRunnerClient.js', () => ({
  onCosRunnerEvent: vi.fn((event, handler) => { runnerHandlers.set(event, handler); }),
  initCosRunnerConnection: vi.fn(),
  isRunnerAvailable: vi.fn().mockResolvedValue(true),
  isRunnerReachable: vi.fn().mockResolvedValue(true),
}));

vi.mock('./cos/cosEvents.js', () => ({
  emitLog: vi.fn(),
  cosEvents: { emit: vi.fn(), on: vi.fn((event, handler) => { taskHandlers.set(event, handler); }) },
}));

vi.mock('./provider/providerStatus.js', () => ({ initProviderStatus: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./agent/agentRunnerSync.js', () => ({ syncRunnerAgents: vi.fn().mockResolvedValue(0) }));
vi.mock('./cos/cosAgentLifecycle.js', () => ({ updateAgent: vi.fn() }));
vi.mock('./agent/agentRunnerOutputBatchers.js', () => ({
  getRunnerOutputBatcher: vi.fn(),
  flushRunnerOutputBatcher: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./agent/agentLifecycle.js', () => ({ handleAgentCompletion: vi.fn() }));
vi.mock('./agent/agentManagement.js', () => ({ cleanupOrphanedAgents: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./agent/agentRunTracking.js', () => ({ completeAgentRun: vi.fn() }));
vi.mock('./appActivity.js', () => ({ releaseAppReviewMarker: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./updateChecker.js', () => ({ isUpdateInProgress: vi.fn().mockReturnValue(false) }));
vi.mock('../lib/cos/scheduledClaimCpuAdmission.js', async original => ({ ...(await original()), scheduledClaimCpuHoldReason: vi.fn(() => null) }));
vi.mock('./cos/cosNativeClaimAdmission.js', async original => ({ ...(await original()), loadNativeClaimLane: vi.fn(async () => ({ limit: Infinity, nativeAppIds: new Set() })), nativeClaimLimit: vi.fn(() => Infinity) }));
vi.mock('./cos/cosState.js', () => ({ loadState: vi.fn().mockResolvedValue({ agents: {} }) }));
// The real slot module is covered end-to-end in cos.test.js (resolvers, running
// tally, reservations). Mocked here so this suite stays about the LISTENER's
// wiring — hold vs spawn vs release — and doesn't drag promptRunner's provider
// graph into a file that mocks providerStatus.
vi.mock('./cos/cosLocalEndpointSlots.js', () => ({
  acquireLocalEndpointSpawnSlot: vi.fn().mockResolvedValue({ ok: true, release: vi.fn() }),
}));
// Same reason: the real gate reaches the app registry through agentPromptBuilder,
// whose graph reads files at module load and pulls in cos.js. Its own decisions
// (which statuses hold, which hosts are probed, the expiry) are covered directly
// in cosForgeSpawnGate.test.js; here it is a seam for the LISTENER's wiring.
vi.mock('./cos/cosForgeSpawnGate.js', () => ({
  forgeSpawnHoldReason: vi.fn().mockResolvedValue(null),
}));
vi.mock('./agent/agentOrchestrator.js', () => ({
  completeAgent: vi.fn(),
  spawnAgentForTask: vi.fn().mockResolvedValue('agent-1'),
}));
vi.mock('node:fs', () => ({ existsSync: vi.fn().mockReturnValue(false) }));

const taskHandlers = new Map();

import { scheduledClaimCpuHoldReason } from '../lib/cos/scheduledClaimCpuAdmission.js';
import { loadNativeClaimLane, nativeClaimLimit } from './cos/cosNativeClaimAdmission.js';
import { __resetCosAdmissionReservations, nativeClaimOccupancy } from './cos/cosAdmissionReservations.js';
import { loadState } from './cos/cosState.js';
import { scheduledClaimBatchTaskId } from '../lib/cos/scheduledClaimBatches.js';
import { initSpawner } from './subAgentSpawner.js';
import { cosEvents, emitLog } from './cos/cosEvents.js';
import { isRunnerReachable } from './cos/cosRunnerClient.js';
import { spawnAgentForTask } from './agent/agentOrchestrator.js';
import { releaseAppReviewMarker } from './appActivity.js';
import { maintenance } from '../lib/maintenanceAdmission.js';
import { isUpdateInProgress } from './updateChecker.js';
import { setUseRunner } from './agent/agentState.js';
import { acquireLocalEndpointSpawnSlot } from './cos/cosLocalEndpointSlots.js';
import { forgeSpawnHoldReason } from './cos/cosForgeSpawnGate.js';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../lib/hostShutdown.js';

const dispatch = (task, context) => taskHandlers.get('task:ready')(task, context);

describe('subAgentSpawner — runner-down hold', () => {
  beforeEach(async () => {
    await initSpawner();
    vi.clearAllMocks();
    vi.useRealTimers();
    setUseRunner(true);
    isRunnerReachable.mockResolvedValue(true);
    isUpdateInProgress.mockReturnValue(false);
  });

  it('keeps task reservations recoverable when maintenance wins during spawn preparation', async () => {
    spawnAgentForTask.mockRejectedValueOnce(Object.assign(new Error('Held'), { code: 'MAINTENANCE_HELD' }));
    await dispatch({ id: 'held-task', metadata: { app: 'example-app', jobId: 'example-job' } });
    expect(releaseAppReviewMarker).toHaveBeenCalledWith('example-app');
    expect(cosEvents.emit).toHaveBeenCalledWith('job:spawn-failed', { jobId: 'example-job', reason: 'held' });
  });

  it('holds a manual/automatic task-ready event before runner preparation', async () => {
    const { hold } = maintenance.begin({ reason: 'Work', owner: 'Operator' });
    try {
      await dispatch({ id: 'held-task', metadata: {} });
      expect(spawnAgentForTask).not.toHaveBeenCalled();
      expect(isRunnerReachable).not.toHaveBeenCalled();
    } finally { maintenance.resume({ id: hold.id, revision: hold.revision }); }
  });

  it('spawns normally while the runner is up', async () => {
    await dispatch({ id: 'cos-1', metadata: {} });

    expect(spawnAgentForTask).toHaveBeenCalledTimes(1);
  });

  it('holds the task instead of dispatching it while the runner is down', async () => {
    isRunnerReachable.mockResolvedValue(false);

    await dispatch({ id: 'cos-2', metadata: {} });

    // Never reaches the spawn body, so the task keeps its `pending` record: no
    // claim, no agent, no retry charged, no `spawn-rejected` finalization.
    expect(spawnAgentForTask).not.toHaveBeenCalled();
  });

  // Issue #989: the priority-0 tier binds a synthetic "in review" marker before
  // emitting `task:ready`. A hold that skipped this would leave the app reading
  // "in review" until the next daemon restart.
  it('releases the app-review marker the dequeue tier already bound', async () => {
    isRunnerReachable.mockResolvedValue(false);

    await dispatch({ id: 'cos-3', metadata: { app: 'some-app' } });

    expect(releaseAppReviewMarker).toHaveBeenCalledWith('some-app');
  });

  // cosJobScheduler reserves `spawningJobIds` before the emit and clears it on
  // `job:spawned` / `job:spawn-failed`. Without this the job stays wedged until
  // the scheduler's 5-minute spawn timeout — per job, per outage.
  it('frees an autonomous job\'s spawn reservation so its schedule re-registers', async () => {
    isRunnerReachable.mockResolvedValue(false);

    await dispatch({ id: 'cos-4', metadata: { jobId: 'job-7' } });

    expect(cosEvents.emit).toHaveBeenCalledWith('job:spawn-failed', { jobId: 'job-7', reason: 'held' });
  });

  it('does not consult the runner in direct mode', async () => {
    setUseRunner(false);
    isRunnerReachable.mockResolvedValue(false);

    await dispatch({ id: 'cos-5', metadata: {} });

    expect(isRunnerReachable).not.toHaveBeenCalled();
    expect(spawnAgentForTask).toHaveBeenCalledTimes(1);
  });
});

describe('subAgentSpawner — approval hold', () => {
  beforeEach(async () => {
    await initSpawner();
    vi.clearAllMocks();
    vi.useRealTimers();
    setUseRunner(true);
    isRunnerReachable.mockResolvedValue(true);
    isUpdateInProgress.mockReturnValue(false);
  });

  it('honors an approval-required task before any runner or agent dispatch', async () => {
    await dispatch({ id: 'cos-approval-1', approvalRequired: true, metadata: {} });

    expect(isRunnerReachable).not.toHaveBeenCalled();
    expect(spawnAgentForTask).not.toHaveBeenCalled();
  });
});

describe('subAgentSpawner — self-update hold (#4124)', () => {
  beforeEach(async () => {
    await initSpawner();
    vi.clearAllMocks();
    vi.useRealTimers();
    setUseRunner(true);
    isRunnerReachable.mockResolvedValue(true);
    isUpdateInProgress.mockReturnValue(false);
  });

  it('holds the task instead of spawning into a process update.sh is about to restart', async () => {
    isUpdateInProgress.mockReturnValue(true);

    await dispatch({ id: 'cos-u1', metadata: {} });

    // No agent is created, and the task record is untouched — it stays
    // `pending` and is picked up by the first dequeue after the restart.
    expect(spawnAgentForTask).not.toHaveBeenCalled();
  });

  it('holds BEFORE the awaited runner probe, so nothing can race between check and spawn', async () => {
    isUpdateInProgress.mockReturnValue(true);

    await dispatch({ id: 'cos-u2', metadata: {} });

    expect(isRunnerReachable).not.toHaveBeenCalled();
  });

  it('releases the app-review marker and the job spawn reservation, same as the runner hold', async () => {
    isUpdateInProgress.mockReturnValue(true);

    await dispatch({ id: 'cos-u3', metadata: { app: 'some-app', jobId: 'job-9' } });

    expect(releaseAppReviewMarker).toHaveBeenCalledWith('some-app');
    expect(cosEvents.emit).toHaveBeenCalledWith('job:spawn-failed', { jobId: 'job-9', reason: 'held' });
  });

  it('resumes spawning once the update settles — the hold is not sticky', async () => {
    isUpdateInProgress.mockReturnValue(true);
    await dispatch({ id: 'cos-u4', metadata: {} });
    expect(spawnAgentForTask).not.toHaveBeenCalled();

    isUpdateInProgress.mockReturnValue(false);
    await dispatch({ id: 'cos-u4', metadata: {} });

    expect(spawnAgentForTask).toHaveBeenCalledTimes(1);
  });

  it('holds in direct mode too, where there is no runner probe to hide behind', async () => {
    setUseRunner(false);
    isUpdateInProgress.mockReturnValue(true);

    await dispatch({ id: 'cos-u5', metadata: {} });

    expect(spawnAgentForTask).not.toHaveBeenCalled();
  });
});

describe('subAgentSpawner — host-shutdown hold (#14170)', () => {
  // An agent registered after the shutdown marker snapshot is charged as a
  // genuine orphan on the next boot; the hold keeps the task pending instead.
  beforeEach(async () => {
    await initSpawner();
    vi.clearAllMocks();
    vi.useRealTimers();
    setUseRunner(true);
    isRunnerReachable.mockResolvedValue(true);
    isUpdateInProgress.mockReturnValue(false);
    resetHostShutdownFlagForTests();
  });

  it('holds before any probe and releases what the emitter bound', async () => {
    markHostShuttingDown();
    try {
      await dispatch({ id: 'cos-s1', metadata: { app: 'some-app', jobId: 'job-s1' } });
    } finally { resetHostShutdownFlagForTests(); }

    expect(isRunnerReachable).not.toHaveBeenCalled();
    expect(spawnAgentForTask).not.toHaveBeenCalled();
    expect(releaseAppReviewMarker).toHaveBeenCalledWith('some-app');
    expect(cosEvents.emit).toHaveBeenCalledWith('job:spawn-failed', { jobId: 'job-s1', reason: 'held' });
    expect(cosEvents.emit).toHaveBeenCalledWith('task:held', { taskId: 'cos-s1', reason: 'PortOS is shutting down' });
  });

  it('rechecks the latch after the awaited admission checks, just before the spawn', async () => {
    forgeSpawnHoldReason.mockImplementationOnce(async () => { markHostShuttingDown(); return null; });
    try {
      await dispatch({ id: 'cos-s2', metadata: { app: 'some-app' } });
    } finally { resetHostShutdownFlagForTests(); }

    expect(spawnAgentForTask).not.toHaveBeenCalled();
    expect(releaseAppReviewMarker).toHaveBeenCalledWith('some-app');
  });
});

describe('subAgentSpawner — local-endpoint capacity hold (#4834)', () => {
  // A CoS agent runs a vendor CLI that opens its own connection to the local
  // model server, so promptRunner's in-flight gate never sees it. The hold lives
  // at this listener rather than in `dequeueNextTask` because other emitters
  // (forceSpawnTask, the job scheduler, the Creative Director
  // bridge, …) reach the spawner without passing through the scheduler at all.
  let release;

  beforeEach(async () => {
    await initSpawner();
    vi.clearAllMocks();
    vi.useRealTimers();
    setUseRunner(true);
    isRunnerReachable.mockResolvedValue(true);
    isUpdateInProgress.mockReturnValue(false);
    release = vi.fn();
    acquireLocalEndpointSpawnSlot.mockResolvedValue({ ok: true, release });
  });

  it('spawns and releases the reserved slot when one is available', async () => {
    await dispatch({ id: 'cos-l1', metadata: {} });

    expect(spawnAgentForTask).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('holds the task instead of dispatching a second agent at a saturated GPU', async () => {
    acquireLocalEndpointSpawnSlot.mockResolvedValue({ ok: false, reason: 'local endpoint http://localhost:1234/v1 is at capacity (1/1)' });

    await dispatch({ id: 'cos-l2', metadata: {} });

    // Held, not failed: the task record stays `pending`, so the next dequeue
    // tick re-picks it once the running agent frees the endpoint.
    expect(spawnAgentForTask).not.toHaveBeenCalled();
  });

  it('releases the app-review marker and the job reservation, same as the other holds', async () => {
    acquireLocalEndpointSpawnSlot.mockResolvedValue({ ok: false, reason: 'at capacity' });

    await dispatch({ id: 'cos-l3', metadata: { app: 'some-app', jobId: 'job-11' } });

    expect(releaseAppReviewMarker).toHaveBeenCalledWith('some-app');
    expect(cosEvents.emit).toHaveBeenCalledWith('job:spawn-failed', { jobId: 'job-11', reason: 'held' });
  });

  it('releases the slot even when the spawn throws', async () => {
    // Without the `finally`, a failed spawn would leak the reservation and wedge
    // the endpoint until the process restarts.
    spawnAgentForTask.mockRejectedValueOnce(new Error('boom'));

    await dispatch({ id: 'cos-l4', metadata: {} });

    expect(release).toHaveBeenCalledTimes(1);
  });

  it('checks capacity AFTER the update and runner holds, which are cheaper', async () => {
    isUpdateInProgress.mockReturnValue(true);

    await dispatch({ id: 'cos-l5', metadata: {} });

    expect(acquireLocalEndpointSpawnSlot).not.toHaveBeenCalled();
  });

  it('holds a scheduled job at the shared task:ready gate and releases its slot after admission', async () => {
    // Scheduled jobs emit task:ready directly without passing through dequeueNextTask.
    const task = { id: 'cos-job-task', metadata: { jobId: 'scheduled-job' } };
    const reason = 'local endpoint at capacity';
    acquireLocalEndpointSpawnSlot.mockResolvedValueOnce({ ok: false, reason });

    await dispatch(task);

    expect(acquireLocalEndpointSpawnSlot).toHaveBeenCalledExactlyOnceWith(task, {});
    expect(cosEvents.emit).toHaveBeenCalledWith('task:held', { taskId: task.id, reason });
    expect(cosEvents.emit).not.toHaveBeenCalledWith('agent:error', expect.anything());
    expect(spawnAgentForTask).not.toHaveBeenCalled();

    await dispatch(task);

    expect(spawnAgentForTask).toHaveBeenCalledExactlyOnceWith(task);
    expect(release).toHaveBeenCalledOnce();
    const [, admittedAt] = acquireLocalEndpointSpawnSlot.mock.invocationCallOrder;
    const [spawnedAt] = spawnAgentForTask.mock.invocationCallOrder;
    expect(admittedAt).toBeLessThan(spawnedAt);
    expect(spawnedAt).toBeLessThan(release.mock.invocationCallOrder[0]);
  });
});

describe('subAgentSpawner — forge-unreachable hold (#5110)', () => {
  // The pre-gate behavior: an agent whose task promises a change request did the
  // work, failed to push, and finalized the non-actionable `forge-unreachable` —
  // which retries, so one VPN drop re-ran the same 20-to-100-minute agent three
  // times before the task reached `blocked`.
  beforeEach(async () => {
    await initSpawner();
    vi.clearAllMocks();
    vi.useRealTimers();
    setUseRunner(true);
    isRunnerReachable.mockResolvedValue(true);
    isUpdateInProgress.mockReturnValue(false);
    acquireLocalEndpointSpawnSlot.mockResolvedValue({ ok: true, release: vi.fn() });
    forgeSpawnHoldReason.mockResolvedValue(null);
  });

  it('spawns normally when the gate declines to hold', async () => {
    await dispatch({ id: 'cos-f1', metadata: { openPR: true } });

    expect(spawnAgentForTask).toHaveBeenCalledTimes(1);
  });

  it('holds instead of dispatching an agent that cannot push what it builds', async () => {
    forgeSpawnHoldReason.mockResolvedValue('forge.example.com is unreachable');

    await dispatch({ id: 'cos-f2', metadata: { openPR: true } });

    // Held, not failed: no agent, no retry charged, so the task keeps its full
    // retry budget for a failure that is actually about the task.
    expect(spawnAgentForTask).not.toHaveBeenCalled();
  });

  it('releases the app-review marker and the job reservation, same as the other holds', async () => {
    forgeSpawnHoldReason.mockResolvedValue('forge.example.com is unreachable');

    await dispatch({ id: 'cos-f3', metadata: { openPR: true, app: 'some-app', jobId: 'job-13' } });

    expect(releaseAppReviewMarker).toHaveBeenCalledWith('some-app');
    expect(cosEvents.emit).toHaveBeenCalledWith('job:spawn-failed', { jobId: 'job-13', reason: 'held' });
  });

  it('holds BEFORE reserving a capacity slot, so a held task never books one', async () => {
    forgeSpawnHoldReason.mockResolvedValue('forge.example.com is unreachable');

    await dispatch({ id: 'cos-f4', metadata: { openPR: true } });

    expect(acquireLocalEndpointSpawnSlot).not.toHaveBeenCalled();
  });

  it('probes the forge AFTER the update and runner holds, which are cheaper', async () => {
    isUpdateInProgress.mockReturnValue(true);

    await dispatch({ id: 'cos-f5', metadata: { openPR: true } });

    expect(forgeSpawnHoldReason).not.toHaveBeenCalled();
  });

  it('resumes spawning once the forge returns — the hold is not sticky', async () => {
    forgeSpawnHoldReason.mockResolvedValue('forge.example.com is unreachable');
    await dispatch({ id: 'cos-f6', metadata: { openPR: true } });
    expect(spawnAgentForTask).not.toHaveBeenCalled();

    forgeSpawnHoldReason.mockResolvedValue(null);
    await dispatch({ id: 'cos-f6', metadata: { openPR: true } });

    expect(spawnAgentForTask).toHaveBeenCalledTimes(1);
  });
});

describe('subAgentSpawner — runner connection events', () => {
  beforeEach(async () => {
    await initSpawner();
    vi.clearAllMocks();
  });

  // A runner restart is routine, so the hold is announced on stdout (info), once.
  it('announces once when the runner drops, rather than once per held task', () => {
    runnerHandlers.get('connection:lost')();

    const notices = emitLog.mock.calls.filter(([, message]) => /CoS Runner disconnected/.test(message));
    expect(notices.map(([level]) => level)).toEqual(['info']);
    expect(emitLog.mock.calls.filter(([level]) => level === 'warn' || level === 'error')).toEqual([]);
  });

  it('re-runs the dequeue when the runner returns, so held tasks spawn', async () => {
    vi.useFakeTimers();
    runnerHandlers.get('connection:ready')();
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();

    expect(cosEvents.emit).toHaveBeenCalledWith('cos:dequeue-requested');
  });

  // `reconnectionAttempts` is unbounded, so a crash-looping runner emits
  // `connect` repeatedly; each un-debounced edge would drive a full five-tier
  // dequeue cycle.
  it('coalesces a reconnect storm into one dequeue', async () => {
    vi.useFakeTimers();
    runnerHandlers.get('connection:ready')();
    runnerHandlers.get('connection:ready')();
    runnerHandlers.get('connection:ready')();
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();

    const dequeues = cosEvents.emit.mock.calls.filter(([event]) => event === 'cos:dequeue-requested');
    expect(dequeues).toHaveLength(1);
  });
});

describe('subAgentSpawner — release signals for unpersisted tasks', () => {
  beforeEach(async () => {
    await initSpawner();
    vi.clearAllMocks();
    setUseRunner(true);
    isRunnerReachable.mockResolvedValue(true);
    isUpdateInProgress.mockReturnValue(false);
  });

  it('emits task:held when a hold drops the task', async () => {
    isRunnerReachable.mockResolvedValue(false);
    await dispatch({ id: 'fa-run-1', metadata: {} });
    expect(cosEvents.emit).toHaveBeenCalledWith('task:held', { taskId: 'fa-run-1', reason: 'CoS Runner is down' });
  });

  it('emits agent:error when spawnAgentForTask throws', async () => {
    spawnAgentForTask.mockRejectedValueOnce(new Error('worktree failed'));
    await dispatch({ id: 'fa-run-2', metadata: {} });
    expect(cosEvents.emit).toHaveBeenCalledWith('agent:error', { taskId: 'fa-run-2', error: 'worktree failed' });
  });
});

describe('scheduled claim CPU admission at the shared dispatch gate', () => {
  const tick = '2026-12-27T23:00:00.000Z';
  const app = 'example-app';
  const batch = {
    id: scheduledClaimBatchTaskId(app, Date.parse(tick)),
    metadata: { app, analysisType: 'claim-issue', claimFlow: true, swarmCount: 6, scheduledClaimBatchAt: tick },
  };
  beforeEach(async () => {
    await initSpawner();
    vi.clearAllMocks();
    vi.useRealTimers();
    resetHostShutdownFlagForTests();
    setUseRunner(true);
    isRunnerReachable.mockResolvedValue(true);
    isUpdateInProgress.mockReturnValue(false);
    forgeSpawnHoldReason.mockResolvedValue(null);
    acquireLocalEndpointSpawnSlot.mockResolvedValue({ ok: true, release: vi.fn() });
    scheduledClaimCpuHoldReason.mockReset().mockReturnValue('CPU remains overloaded');
  });
  it('holds an existing queued batch, releases its marker, and admits it after current load recovers', async () => {
    await dispatch(batch);
    expect(spawnAgentForTask).not.toHaveBeenCalled();
    expect(releaseAppReviewMarker).toHaveBeenCalledWith(app);
    expect(cosEvents.emit).toHaveBeenCalledWith('task:held', { taskId: batch.id, reason: 'CPU remains overloaded' });
    expect(cosEvents.emit).not.toHaveBeenCalledWith('agent:error', expect.anything());
    scheduledClaimCpuHoldReason.mockReturnValue(null);
    await dispatch(batch);
    expect(spawnAgentForTask).toHaveBeenCalledOnce();
  });
  it('leaves manual Run, user claims and cleanup unaffected', async () => {
    await dispatch(batch, { manualRun: true });
    await dispatch({ id: 'user-claim', metadata: { app, analysisType: 'claim-issue', claimFlow: true } });
    await dispatch({ id: 'sys-cleanup', metadata: { app, analysisType: 'repo-sync' } });
    expect(spawnAgentForTask).toHaveBeenCalledTimes(3);
    expect(scheduledClaimCpuHoldReason).not.toHaveBeenCalled();
  });
  it('rechecks after the local inference slot and releases reservations when pressure rises', async () => {
    const release = vi.fn();
    acquireLocalEndpointSpawnSlot.mockResolvedValueOnce({ ok: true, release });
    scheduledClaimCpuHoldReason.mockReturnValueOnce(null);
    await dispatch(batch);
    expect(spawnAgentForTask).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(cosEvents.emit).toHaveBeenCalledWith('task:held', { taskId: batch.id, reason: 'CPU remains overloaded' });
  });
});

describe('native claim coordinator admission at shared dispatch', () => {
  const tick = '2026-12-27T23:00:00.000Z';
  const batch = app => ({
    id: scheduledClaimBatchTaskId(app, Date.parse(tick)),
    metadata: { app, analysisType: 'claim-issue', claimFlow: true, swarmCount: 6, scheduledClaimBatchAt: tick },
  });
  const ios = batch('ios-app');
  const mac = batch('mac-app');
  const web = batch('web-app');
  const nativeAppIds = new Set(['ios-app', 'mac-app']);
  beforeEach(async () => {
    await initSpawner();
    vi.clearAllMocks();
    vi.useRealTimers();
    resetHostShutdownFlagForTests();
    setUseRunner(true);
    isRunnerReachable.mockResolvedValue(true);
    isUpdateInProgress.mockReturnValue(false);
    forgeSpawnHoldReason.mockResolvedValue(null);
    acquireLocalEndpointSpawnSlot.mockResolvedValue({ ok: true, release: vi.fn() });
    scheduledClaimCpuHoldReason.mockReturnValue(null);
    loadState.mockResolvedValue({ agents: {}, config: { maxConcurrentAgents: 8 } });
    loadNativeClaimLane.mockResolvedValue({ limit: 1, nativeAppIds, knownAppIds: new Set([...nativeAppIds, 'web-app']) });
    nativeClaimLimit.mockReturnValue(1);
  });

  it('blocks an overlapping native spawn even before registration, not unrelated or explicit manual work, then releases', async () => {
    let signalEntered, finish;
    const entered = new Promise(resolve => { signalEntered = resolve; });
    const wait = new Promise(resolve => { finish = resolve; });
    spawnAgentForTask.mockImplementationOnce(async () => { signalEntered(); await wait; return 'ios-agent'; });
    const first = dispatch(ios);
    try {
      await entered;
      await dispatch(mac);
      expect(spawnAgentForTask).toHaveBeenCalledTimes(1);
      expect(cosEvents.emit).toHaveBeenCalledWith('task:held', { taskId: mac.id, reason: expect.stringContaining('Native claim coordinators at capacity') });
      expect(releaseAppReviewMarker).toHaveBeenCalledWith('mac-app');
      expect(cosEvents.emit).not.toHaveBeenCalledWith('agent:error', expect.anything());
      await dispatch(web);
      await dispatch(mac, { manualRun: true });
      expect(spawnAgentForTask).toHaveBeenCalledTimes(3);
    } finally {
      finish();
      await first;
    }
    await dispatch(mac);
    expect(spawnAgentForTask).toHaveBeenCalledTimes(4);
  });

  it('holds against recovered running native claim agent records, releases on completion', async () => {
    const state = { agents: { old: { taskId: ios.id, status: 'running', metadata: { taskApp: 'ios-app', taskAnalysisType: 'claim-issue' } } }, config: { maxConcurrentAgents: 8 } };
    loadState.mockResolvedValue(state);
    await dispatch(mac);
    expect(spawnAgentForTask).not.toHaveBeenCalled();
    state.agents.old.status = 'completed';
    await dispatch(mac);
    expect(spawnAgentForTask).toHaveBeenCalledOnce();
  });
  it('holds scheduled claims while app types cannot be classified, without blocking manual or cleanup', async () => {
    loadNativeClaimLane.mockResolvedValue({ limit: 1, nativeAppIds: new Set(), unavailable: true });
    await dispatch(mac);
    expect(cosEvents.emit).toHaveBeenCalledWith('task:held', { taskId: mac.id, reason: expect.stringContaining('Managed app types unavailable') });
    expect(spawnAgentForTask).not.toHaveBeenCalled();
    await dispatch(mac, { manualRun: true });
    await dispatch({ id: 'cleanup', metadata: { app: 'mac-app', analysisType: 'repo-sync' } });
    expect(spawnAgentForTask).toHaveBeenCalledTimes(2);
  });

  it('holds only a scheduled claim of a missing app, not known nonnative or manual work', async () => {
    const missing = batch('missing-app');
    await dispatch(missing);
    expect(cosEvents.emit).toHaveBeenCalledWith('task:held', { taskId: missing.id, reason: expect.stringContaining('not in the registry') });
    expect(spawnAgentForTask).not.toHaveBeenCalled();
    await dispatch(web);
    await dispatch(missing, { manualRun: true });
    await dispatch({ id: 'cleanup', metadata: { app: 'missing-app', analysisType: 'repo-sync' } });
    expect(spawnAgentForTask).toHaveBeenCalledTimes(3);
  });

  describe('a claim that ends its run to wait for GitHub', () => {
    const waited = claim => ({ ...claim, metadata: { ...claim.metadata, githubCiWait: { sourceAgentId: 'agent-1' } } });
    const userClaim = { id: 'user-claim', metadata: { app: 'ios-app', claimFlow: true } };
    const run = (claim, status) => ({ taskId: claim.id, status, metadata: { taskApp: claim.metadata.app, configClaimFlow: true } });
    const started = () => spawnAgentForTask.mock.calls.map(([task]) => task.id);
    let agents;
    beforeEach(() => {
      agents = {};
      loadState.mockImplementation(async () => ({ agents, config: { maxConcurrentAgents: 8 } }));
    });

    it.each([['scheduled', ios], ['started by a person', userClaim]])(
      'gives the slot to the next claim and takes its turn to build again: %s', async (_kind, claim) => {
        agents.first = run(claim, 'running');
        expect(nativeClaimOccupancy(agents, nativeAppIds)).toBe(1);
        agents.first = run(claim, 'completed');
        expect(nativeClaimOccupancy(agents, nativeAppIds)).toBe(0);
        await dispatch(mac);
        expect(started()).toEqual([mac.id]);

        agents.second = run(mac, 'running');
        await dispatch(waited(claim));
        expect(started()).toEqual([mac.id]);
        expect(cosEvents.emit).toHaveBeenCalledWith('task:held', { taskId: claim.id, reason: expect.stringContaining('Native claim coordinators at capacity (1/1)') });

        agents.second = run(mac, 'failed');
        await dispatch(waited(claim));
        expect(started()).toEqual([mac.id, claim.id]);

        agents.third = run(claim, 'running');
        await dispatch(mac);
        expect(started()).toEqual([mac.id, claim.id]);
      });

    it('has one owner after a restart: the run that is still recorded, or nobody when that run is gone', async () => {
      agents.survivor = run(mac, 'running');
      __resetCosAdmissionReservations();
      await dispatch(waited(ios));
      expect(started()).toEqual([]);

      agents.survivor = run(mac, 'failed');
      await dispatch(waited(ios));
      expect(started()).toEqual([ios.id]);
    });

    it('lets a person start it without waiting for the slot', async () => {
      agents.second = run(mac, 'running');
      await dispatch(waited(userClaim), { manualRun: true });
      expect(started()).toEqual([userClaim.id]);
    });
  });
});
