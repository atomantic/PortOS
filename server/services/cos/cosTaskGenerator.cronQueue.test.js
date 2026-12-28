import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./cosEvents.js', () => ({ cosEvents: { emit: vi.fn(), on: vi.fn() }, emitLog: vi.fn() }));
vi.mock('../apps.js', async (original) => ({
  ...(await original()), getActiveApps: vi.fn(async () => [{ id: 'example-app', name: 'Example App' }]),
  getAppTaskTypeOverrides: vi.fn(async () => ({})), isTaskTypeEnabledForApp: vi.fn(async () => true)
}));
vi.mock('../appActivity.js', async (original) => ({
  ...(await original()), loadAppActivity: vi.fn(async () => ({ apps: {} }))
}));
vi.mock('../../lib/cos/scheduledClaimCpuAdmission.js', async original => ({ ...(await original()), scheduledClaimCpuHoldReason: vi.fn(() => null) }));
vi.mock('../taskSchedule.js', async (original) => ({
  ...(await original()), getDueTasks: vi.fn(), loadSchedule: vi.fn(async () => ({ tasks: {}, executions: {} })), claimIssueBatchCron: vi.fn(async (_app, now) => ({ slotAt: new Date(now).toISOString() })), settleIssueBatchCron: vi.fn(async () => true), getTaskInterval: vi.fn(), recordExecution: vi.fn(async () => {})
}));
vi.mock('./cosTaskStore.js', async (original) => ({
  ...(await original()), getTaskById: vi.fn(async () => null), findScheduledClaimBatchById: vi.fn(async () => null), getTaskView: vi.fn(),
  updateTask: vi.fn(async (_id, updates) => updates),
}));
vi.mock('./cosState.js', async original => ({ ...(await original()), loadState: vi.fn() }));
vi.mock('../perpetualWork.js', async original => ({ ...(await original()), detectActionableWork: vi.fn() }));
vi.mock('./cosHeldScheduleSlots.js', () => ({ holdBlockedSlots: vi.fn(async () => {}), settleCheckedSlots: vi.fn(async () => {}) }));
vi.mock('./cosAgentHistory.js', () => ({ getAgentsWithArchive: vi.fn(async () => []) }));

import { queueEligibleImprovementTasks } from './cosImprovementTasks.js';
import { acquireCosGlobalSlot } from './cosAdmissionReservations.js';
import { scheduledClaimCpuHoldReason } from '../../lib/cos/scheduledClaimCpuAdmission.js';
import { scheduledClaimBatchTaskId } from '../../lib/cos/scheduledClaimBatches.js';
import { claimIssueBatchCron, settleIssueBatchCron, getDueTasks, getTaskInterval, recordExecution } from '../taskSchedule.js';
import { loadAppActivity } from '../appActivity.js';
import { getActiveApps, getAppTaskTypeOverrides } from '../apps.js';
import { cosEvents, emitLog } from './cosEvents.js';
import { getTaskById, findScheduledClaimBatchById, getTaskView, updateTask } from './cosTaskStore.js';
import { getAgentsWithArchive } from './cosAgentHistory.js';
import { settleCheckedSlots } from './cosHeldScheduleSlots.js';
import { loadState } from './cosState.js';
import { detectActionableWork } from '../perpetualWork.js';
import * as workTracker from '../../lib/workTracker.js';
import * as github from '../github/github.js';
import * as forgeExecOptions from '../forgeExecOptions.js';

const state = { config: { improvementEnabled: true, appReviewCooldownMs: 60_000 } };
const dueCron = taskType => ({ taskType, reason: 'cron-due', interval: { type: 'cron' } });
const drain = { taskType: 'security', reason: 'perpetual-drain', interval: { type: 'on-demand', perpetual: true } };
const queuedTask = (analysisType, status = 'pending') => ({
  id: `sys-example-${analysisType}`, status, metadata: { app: 'example-app', analysisType }
});
let due;
let prepareTask;
let persistTask;

beforeEach(() => {
  vi.clearAllMocks();
  scheduledClaimCpuHoldReason.mockReset().mockReturnValue(null);
  due = [dueCron('do-release')];
  getDueTasks.mockImplementation(async appId => appId ? due : []);
  loadAppActivity.mockResolvedValue({ apps: {} });
  prepareTask = vi.fn(async taskType => ({
    task: { description: `Run ${taskType}\nFull instructions`, metadata: { app: 'example-app', analysisType: taskType } },
    pendingPerpetualDispatch: null
  }));
  persistTask = vi.fn(async task => ({ ...task }));
  getTaskById.mockResolvedValue(null);
  findScheduledClaimBatchById.mockResolvedValue(null);
});
const run = (tasks = [], options = {}) => queueEligibleImprovementTasks(state, { tasks }, { prepareTask, persistTask, ...options });

describe('scheduled managed-app queue admission', () => {
  it.each(['pending', 'in_progress', 'blocked'])('captures a clock slot while unrelated work is %s', async status => {
    await run([queuedTask('observability', status)]);
    expect(persistTask).toHaveBeenCalledWith(expect.objectContaining({
      priority: 'LOW', description: 'Run do-release\nFull instructions', metadata: { app: 'example-app', analysisType: 'do-release' }
    }), 'internal', { raw: true, ignoreTaskId: null, suppressDequeue: true });
    expect(recordExecution).toHaveBeenCalledExactlyOnceWith('task:do-release', 'example-app');
    expect(cosEvents.emit).toHaveBeenCalledWith('cos:dequeue-requested');
  });

  it('captures every simultaneous cron, including an app override, during app cooldown', async () => {
    due = [dueCron('do-release'), { ...dueCron('stash-cleanup'), interval: { type: 'on-demand' } }, drain];
    loadAppActivity.mockResolvedValue({ apps: { 'example-app': { cooldownUntil: new Date(Date.now() + 60_000).toISOString() } } });
    await run();
    expect(persistTask.mock.calls.map(([task]) => task.metadata.analysisType)).toEqual(['do-release', 'stash-cleanup']);
    expect(recordExecution).toHaveBeenCalledTimes(2);
    // A later tick sees the persisted tasks even after their clock window closes.
    due = [drain];
    await run(persistTask.mock.calls.map(([task]) => ({ ...task, status: 'pending' })));
    expect(persistTask).toHaveBeenCalledTimes(2);
  });

  it.each(['pending', 'in_progress', 'blocked'])('keeps same-type %s dedup while allowing a sibling clock slot', async status => {
    due = [dueCron('do-release'), dueCron('stash-cleanup')];
    const task = queuedTask('do-release', status);
    task.metadata.blockedCategory = 'release-remediation-required';
    await run([task]);
    expect(prepareTask.mock.calls.map(([type]) => type)).toEqual(['stash-cleanup']);
    expect(recordExecution).toHaveBeenCalledExactlyOnceWith('task:stash-cleanup', 'example-app');
    if (status === 'blocked') {
      // A blocked task holding its slot is the dedupe working: info, never warn.
      expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('Skipping do-release for Example App: blocked task'), expect.any(Object));
      expect(emitLog).not.toHaveBeenCalledWith('warn', expect.stringContaining('Skipping do-release'), expect.anything());
    }
  });

  describe('opt-in overlapping claim batches', () => {
    const interval = { type: 'cron', taskMetadata: { parallelClaimBatches: true, swarmCount: 6 } };
    const swarmBatchTask = (tickIso, status = 'in_progress') => ({
      id: `sys-claim-batch-example--${Date.parse(tickIso).toString(36)}`,
      status,
      metadata: {
        app: 'example-app', analysisType: 'claim-issue', claimFlow: true, swarmCount: 6,
        scheduledClaimBatchAt: tickIso,
      },
    });
    const runningSwarm = swarmBatchTask('2026-12-01T12:00:00.000Z', 'in_progress');
    beforeEach(() => {
      due = [{ ...dueCron('claim-issue'), interval }];
      getTaskInterval.mockResolvedValue(interval);
      loadState.mockResolvedValue({ config: { improvementEnabled: true, maxConcurrentAgents: 3, maxConcurrentAgentsPerProject: 2 },
        agents: { old: { status: 'running', taskId: runningSwarm.id, metadata: { taskApp: 'example-app' } } } });
      getTaskView.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [runningSwarm] } });
      vi.spyOn(workTracker, 'resolveAppForgeTarget').mockResolvedValue({ tracker: 'github' });
      vi.spyOn(forgeExecOptions, 'resolveForgeExecOptions').mockResolvedValue({ env: {} });
      prepareTask.mockImplementation(async (taskType) => ({
        task: {
          description: '# ⚡ SWARM MODE — claim and ship up to 6 independent issues in parallel\nFull prompt',
          metadata: { app: 'example-app', analysisType: taskType, claimFlow: true, swarmCount: 6 },
        },
      }));
    });
    afterEach(() => { vi.restoreAllMocks(); });

    it.each([{ promptCustomized: true }, { promptSource: 'user' }])('queues the ordinary cron when overlap is saved with a custom prompt (%o)', async prompt => {
      const customInterval = { ...interval, ...prompt };
      due = [{ ...dueCron('claim-issue'), interval: customInterval }];
      getTaskInterval.mockResolvedValue(customInterval);
      prepareTask.mockResolvedValue({ task: {
        description: 'Custom claim instructions',
        metadata: { app: 'example-app', analysisType: 'claim-issue' },
      } });

      await run();
      expect(claimIssueBatchCron).not.toHaveBeenCalled();
      expect(detectActionableWork).not.toHaveBeenCalled();
      expect(prepareTask).toHaveBeenCalledExactlyOnceWith('claim-issue', expect.anything(), state, { ignoreTaskId: null });
      expect(persistTask).toHaveBeenCalledWith(expect.objectContaining({
        description: 'Custom claim instructions', id: expect.stringMatching(/^sys-example--claim-issue-/),
        metadata: expect.objectContaining({ scheduledClaimCronAt: expect.any(String) }),
      }), 'internal', expect.anything());
      expect(recordExecution).toHaveBeenCalledExactlyOnceWith('task:claim-issue', 'example-app');
    });

    it('falls back to the ordinary cron when swarm mode is disabled even if overlap was saved', async () => {
      const nonSwarmInterval = { type: 'cron', taskMetadata: { parallelClaimBatches: true, swarmCount: 0 } };
      due = [{ ...dueCron('claim-issue'), interval: nonSwarmInterval }];
      getTaskInterval.mockResolvedValue(nonSwarmInterval);
      prepareTask.mockResolvedValue({ task: {
        description: 'Claim an issue',
        metadata: { app: 'example-app', analysisType: 'claim-issue', claimFlow: true },
      } });

      await run();
      expect(claimIssueBatchCron).not.toHaveBeenCalled();
      expect(detectActionableWork).not.toHaveBeenCalled();
      expect(persistTask).toHaveBeenCalledWith(expect.objectContaining({
        id: expect.stringMatching(/^sys-example--claim-issue-/),
      }), 'internal', expect.anything());
      expect(recordExecution).toHaveBeenCalledExactlyOnceWith('task:claim-issue', 'example-app');
    });

    it('falls back to the ordinary cron when a per-app override disables swarm mode', async () => {
      getAppTaskTypeOverrides.mockResolvedValueOnce({ 'claim-issue': { taskMetadata: { swarmCount: 0 } } });
      prepareTask.mockResolvedValue({ task: {
        description: 'Claim an issue',
        metadata: { app: 'example-app', analysisType: 'claim-issue', claimFlow: true },
      } });

      await run();
      expect(claimIssueBatchCron).not.toHaveBeenCalled();
      expect(detectActionableWork).not.toHaveBeenCalled();
      expect(persistTask).toHaveBeenCalledWith(expect.objectContaining({
        id: expect.stringMatching(/^sys-example--claim-issue-/),
      }), 'internal', expect.anything());
      expect(recordExecution).toHaveBeenCalledExactlyOnceWith('task:claim-issue', 'example-app');
    });

    it('queues one overlapping swarm agent while an earlier swarm is running instead of single-issue tasks', async () => {
      detectActionableWork.mockResolvedValue({ actionable: true, candidates: [{ number: 7 }, { number: 8 }, { number: 9 }] });
      await run([runningSwarm]);
      expect(claimIssueBatchCron).toHaveBeenCalledWith('example-app', expect.any(Number), { hasActiveTask: expect.any(Function), provisional: true });
      expect(prepareTask).toHaveBeenCalledOnce();
      expect(prepareTask.mock.calls[0]).toHaveLength(3);
      expect(persistTask).toHaveBeenCalledOnce();
      const persisted = persistTask.mock.calls[0][0];
      expect(persisted).toMatchObject({
        id: expect.stringMatching(/^sys-claim-batch-example--[0-9a-z]+$/),
        metadata: { app: 'example-app', analysisType: 'claim-issue', claimFlow: true, swarmCount: 6, scheduledClaimBatchAt: expect.any(String) },
      });
      expect(persisted.metadata.claimTarget).toBeUndefined();
      expect(recordExecution).not.toHaveBeenCalled();
      expect(settleIssueBatchCron).toHaveBeenCalledWith(expect.any(Object), { deferred: false });
    });

    it('defers an overloaded clocked claim before consuming its slot or probing GitHub, then resumes on the next eligible tick', async () => {
      scheduledClaimCpuHoldReason.mockReturnValue('CPU remains overloaded');
      detectActionableWork.mockResolvedValue({ actionable: true, candidates: [{ number: 7 }] });
      await run([runningSwarm]);
      expect(claimIssueBatchCron).not.toHaveBeenCalled();
      expect(detectActionableWork).not.toHaveBeenCalled();
      expect(prepareTask).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
      expect(recordExecution).not.toHaveBeenCalled();
      expect(settleIssueBatchCron).not.toHaveBeenCalled();
      expect(emitLog).toHaveBeenCalledWith('debug', expect.stringContaining('Scheduled claim batch deferred'), { appId: 'example-app' });

      scheduledClaimCpuHoldReason.mockReturnValue(null);
      await run([runningSwarm]);
      expect(claimIssueBatchCron).toHaveBeenCalledOnce();
      expect(persistTask).toHaveBeenCalledOnce();
    });

    it('preserves a dependency-held claim slot while host CPU admission is deferred', async () => {
      due = [{ ...dueCron('claim-issue'), interval, heldSlotAt: '2026-12-01T12:00:00.000Z' }];
      scheduledClaimCpuHoldReason.mockReturnValue('CPU remains overloaded');
      await run([runningSwarm]);
      expect(claimIssueBatchCron).not.toHaveBeenCalled();
      expect(settleCheckedSlots).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
    });

    it('does not release a dependency-held slot when another queue pass owns its provisional reservation', async () => {
      due = [{ ...dueCron('claim-issue'), interval, heldSlotAt: '2026-12-01T12:00:00.000Z' }];
      claimIssueBatchCron.mockResolvedValueOnce(false);
      await run([runningSwarm]);
      expect(settleCheckedSlots).not.toHaveBeenCalled();
      expect(settleIssueBatchCron).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
    });

    it('reconciles an existing completed swarm by exact clock ID without probing or adding a duplicate', async () => {
      const slotAt = '2026-12-01T12:15:00.000Z';
      due = [{ ...dueCron('claim-issue'), interval, heldSlotAt: slotAt }];
      const completed = { ...swarmBatchTask(slotAt, 'completed'), taskType: 'internal' };
      claimIssueBatchCron.mockResolvedValueOnce({ slotAt });
      findScheduledClaimBatchById.mockResolvedValueOnce(completed);
      await run([runningSwarm]);
      expect(findScheduledClaimBatchById).toHaveBeenCalledWith(completed.id);
      expect(detectActionableWork).not.toHaveBeenCalled();
      expect(prepareTask).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
      expect(settleIssueBatchCron).toHaveBeenCalledExactlyOnceWith({ slotAt }, { alreadyStored: true });
      expect(cosEvents.emit).not.toHaveBeenCalledWith('cos:dequeue-requested');
    });

    it('refuses to persist when the clock receipt no longer belongs to this planner', async () => {
      detectActionableWork.mockResolvedValue({ actionable: true, candidates: [{ number: 7 }] });
      settleIssueBatchCron.mockResolvedValueOnce(false);
      await run([runningSwarm]);
      expect(prepareTask).toHaveBeenCalledOnce();
      expect(persistTask).not.toHaveBeenCalled();
      expect(settleIssueBatchCron).toHaveBeenCalledOnce();
      expect(cosEvents.emit).not.toHaveBeenCalledWith('cos:dequeue-requested');
      expect(emitLog).toHaveBeenCalledWith('debug', expect.stringContaining('clock slot changed before persistence'), { appId: 'example-app' });
    });

    it('keeps the durable queued batch if CPU pressure rises after the clock has been consumed', async () => {
      detectActionableWork.mockResolvedValue({ actionable: true, candidates: [{ number: 7 }] });
      persistTask.mockImplementationOnce(async task => {
        expect(settleIssueBatchCron).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { deferred: false });
        scheduledClaimCpuHoldReason.mockReturnValue('CPU remains overloaded');
        return task;
      });
      await run([runningSwarm]);
      expect(persistTask).toHaveBeenCalledOnce();
      expect(settleIssueBatchCron).toHaveBeenCalledOnce();
      // The pending task, not another clock claim, is now the retry owner.
      expect(cosEvents.emit).toHaveBeenCalledWith('cos:dequeue-requested');
    });

    it('rechecks CPU pressure immediately before persisting the prepared stack', async () => {
      detectActionableWork.mockResolvedValue({ actionable: true, candidates: [{ number: 7 }] });
      scheduledClaimCpuHoldReason.mockReturnValueOnce(null).mockReturnValueOnce(null).mockReturnValueOnce(null)
        .mockReturnValue('CPU remains overloaded');
      await run([runningSwarm]);
      expect(prepareTask).toHaveBeenCalledOnce();
      expect(persistTask).not.toHaveBeenCalled();
      expect(settleIssueBatchCron).toHaveBeenCalledWith(expect.any(Object), { deferred: true });
      expect(emitLog).toHaveBeenCalledWith('debug', expect.stringContaining('Scheduled claim batch deferred'), { appId: 'example-app' });
    });

    it('skips when a previous scheduled claim swarm is still pending', async () => {
      const pendingSwarm = swarmBatchTask('2026-12-01T12:15:00.000Z', 'pending');
      loadState.mockResolvedValue({ config: { improvementEnabled: true, maxConcurrentAgents: 4, maxConcurrentAgentsPerProject: 3 },
        agents: { old: { status: 'running', taskId: runningSwarm.id, metadata: { taskApp: 'example-app' } } } });
      getTaskView.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [runningSwarm, pendingSwarm] } });
      await run([runningSwarm, pendingSwarm]);
      expect(claimIssueBatchCron).toHaveBeenCalledOnce();
      expect(detectActionableWork).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
    });

    it('does not probe or enqueue when the global capacity is full, including a queued member', async () => {
      const config = { improvementEnabled: true, maxConcurrentAgents: 2, maxConcurrentAgentsPerProject: 2 };
      const agents = { old: { status: 'running', taskId: runningSwarm.id, metadata: { taskApp: 'example-app' } } };
      loadState.mockResolvedValue({ config, agents });
      getTaskView.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [runningSwarm, swarmBatchTask('2026-12-01T12:15:00.000Z', 'pending')] } });
      await run();
      expect(claimIssueBatchCron).toHaveBeenCalledOnce();
      expect(detectActionableWork).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
    });

    it.each(['pending', 'in_progress'])('counts a launching scheduled batch in another app only once (%s row)', async status => {
      const tick = '2026-12-01T12:15:00.000Z';
      const batch = swarmBatchTask(tick, status);
      const launching = { ...batch, id: scheduledClaimBatchTaskId('another-app', Date.parse(tick)),
        metadata: { ...batch.metadata, app: 'another-app' } };
      const config = { improvementEnabled: true, maxConcurrentAgents: 3, maxConcurrentAgentsPerProject: 2 };
      const agents = { old: { status: 'running', taskId: runningSwarm.id, metadata: { taskApp: 'example-app' } } };
      getTaskView.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [runningSwarm, launching] } });
      loadState.mockResolvedValue({ config, agents });
      detectActionableWork.mockResolvedValue({ actionable: true, candidates: [{ number: 7 }] });
      const reservation = acquireCosGlobalSlot({ agents, limit: config.maxConcurrentAgents, reservationId: launching.id });
      expect(reservation.ok).toBe(true);
      try {
        await run([runningSwarm, launching]);
        expect(persistTask).toHaveBeenCalledOnce();
      } finally {
        reservation.release();
      }
    });

    it('still counts a reservation not represented by an outstanding batch row', async () => {
      const config = { improvementEnabled: true, maxConcurrentAgents: 2, maxConcurrentAgentsPerProject: 2 };
      const agents = { old: { status: 'running', taskId: runningSwarm.id, metadata: { taskApp: 'example-app' } } };
      loadState.mockResolvedValue({ config, agents });
      const reservation = acquireCosGlobalSlot({ agents, limit: config.maxConcurrentAgents, reservationId: 'persistent-mind:turn' });
      expect(reservation.ok).toBe(true);
      try {
        await run([runningSwarm]);
        expect(detectActionableWork).not.toHaveBeenCalled();
        expect(persistTask).not.toHaveBeenCalled();
      } finally {
        reservation.release();
      }
    });

    it('skips when the only eligible issue is already owned by an active pinned claim', async () => {
      const pinned = { id: 'user-pin-7', status: 'in_progress', metadata: { app: 'example-app', claimFlow: true, claimTarget: '7' } };
      getTaskView.mockResolvedValue({ user: { tasks: [pinned] }, cos: { tasks: [runningSwarm] } });
      detectActionableWork.mockResolvedValue({ actionable: true, candidates: [{ number: 7 }] });
      await run([runningSwarm]);
      expect(prepareTask).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
    });

    it.each(['no-actionable-issues', 'gh-unavailable'])('consumes a %s slot without queueing an agent', async reason => {
      detectActionableWork.mockResolvedValue({ actionable: false, reason, transient: reason === 'gh-unavailable', candidates: [] });
      await run();
      expect(claimIssueBatchCron).toHaveBeenCalledOnce();
      expect(persistTask).not.toHaveBeenCalled();
    });
  });

  it('supersedes a failed watcher only when its next run is due', async () => {
    const task = queuedTask('stash-cleanup', 'blocked');
    task.metadata.blockedCategory = 'max-retries';
    due = [drain];
    await run([task]);
    expect(updateTask).not.toHaveBeenCalled();
    expect(prepareTask.mock.calls.map(([type]) => type)).toEqual(['security']);

    due = [dueCron('stash-cleanup')];
    prepareTask.mockClear();
    await run([task]);
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { status: 'completed', metadata: {
      taskOutcome: 'superseded', taskOutcomeNote: 'The next scheduled run is due.',
    } }, 'internal', expect.objectContaining({ expectedStatus: 'blocked', expectedTask: { metadata: task.metadata } }));
    expect(prepareTask.mock.calls.map(([type]) => type)).toEqual(['stash-cleanup']);
    expect(persistTask.mock.calls.filter(([queued]) => queued.metadata.analysisType === 'stash-cleanup')).toHaveLength(1);
  });

  it('lets another background type run past an expired hold without duplicating the blocked type', async () => {
    const task = queuedTask('security', 'blocked');
    task.metadata.blockedAt = new Date(Date.now() - 2 * 60 * 60_000 - 1).toISOString();
    due = [drain, { ...drain, taskType: 'observability' }];
    await run([task]);
    expect(prepareTask.mock.calls.map(([type]) => type)).toEqual(['observability']);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('keeps a failed forge read blocked, throttles the probe, and releases a closed claim in the same tick', async () => {
    const app = { id: 'example-app', name: 'Example App', repoPath: '/example/repo', forgeAccount: 'example-owner' };
    const target = { forge: 'github', webHost: 'github.com', fullName: 'example/repo', repoSpec: 'github.com/example/repo' };
    const env = { GH_TOKEN: 'example-token' };
    const resolveTarget = vi.spyOn(workTracker, 'resolveAppForgeTarget').mockResolvedValue({ tracker: 'github', target });
    const resolveOptions = vi.spyOn(forgeExecOptions, 'resolveForgeExecOptions').mockResolvedValue({ cwd: app.repoPath, env });
    const readIssue = vi.spyOn(github, 'execGh').mockRejectedValueOnce(new Error('forge temporarily unavailable'))
      .mockResolvedValueOnce(JSON.stringify({ number: 123, state: 'CLOSED' }));
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    getActiveApps.mockResolvedValue([app]);
    due = [{ ...drain, taskType: 'claim-issue' }];
    const task = queuedTask('claim-issue', 'blocked');
    Object.assign(task.metadata, { perpetual: true, blockedCategory: 'task-recovery-exhausted',
      blockedAt: new Date().toISOString(), blockedIssue: { number: 123, repo: 'github.com/example/repo' } });
    try {
      await expect(run([task])).resolves.toBeUndefined();
      vi.advanceTimersByTime(14 * 60_000 + 59_999);
      await run([task]);
      expect(readIssue).toHaveBeenCalledExactlyOnceWith(
        ['issue', 'view', '123', '--repo', 'github.com/example/repo', '--json', 'number,state'],
        10_000, expect.objectContaining({ cwd: app.repoPath, env }));
      expect(resolveOptions).toHaveBeenCalledExactlyOnceWith(app.repoPath, { forgeAccount: app.forgeAccount });
      expect(updateTask).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
      expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('until 2026-12-01T12:00:00.000Z'), expect.any(Object));

      vi.advanceTimersByTime(1);
      await run([task]);
      expect(readIssue).toHaveBeenCalledTimes(2);
      expect(getAgentsWithArchive).not.toHaveBeenCalled();
      expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { status: 'completed', metadata: {
        taskOutcome: 'moot', taskOutcomeNote: 'Issue #123 is closed.',
      } }, 'internal', expect.objectContaining({ expectedStatus: 'blocked', expectedTask: { metadata: task.metadata } }));
      expect(persistTask).toHaveBeenCalledTimes(1);
      expect(prepareTask.mock.calls.map(([type]) => type)).toEqual(['claim-issue']);
    } finally {
      resolveTarget.mockRestore();
      resolveOptions.mockRestore();
      readIssue.mockRestore();
      getActiveApps.mockResolvedValue([{ id: 'example-app', name: 'Example App' }]);
      vi.useRealTimers();
    }
  });

  describe('blocked swarm settlement', () => {
    const app = { id: 'example-app', name: 'Example App', repoPath: '/example/repo' };
    const repo = 'github.com/example/repo';
    const issues = [123, 456].map(number => ({ number, repo }));
    const claim = id => ({
      ...queuedTask('claim-issue', 'blocked'),
      id,
      metadata: { app: app.id, analysisType: 'claim-issue', perpetual: true,
        blockedCategory: 'task-recovery-exhausted', blockedAt: new Date().toISOString() },
    });
    let readIssue;
    let issueStates;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
      getActiveApps.mockResolvedValue([app]);
      due = [{ ...drain, taskType: 'claim-issue' }];
      issueStates = { 123: 'CLOSED', 456: 'OPEN' };
      vi.spyOn(workTracker, 'resolveAppForgeTarget').mockResolvedValue({ tracker: 'github',
        target: { forge: 'github', webHost: 'github.com', fullName: 'example/repo', repoSpec: repo } });
      vi.spyOn(forgeExecOptions, 'resolveForgeExecOptions').mockResolvedValue({ cwd: app.repoPath });
      readIssue = vi.spyOn(github, 'execGh').mockImplementation(async ([, , issue]) =>
        JSON.stringify({ number: Number(issue), state: issueStates[issue] }));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
      getActiveApps.mockResolvedValue([{ id: 'example-app', name: 'Example App' }]);
    });

    it('releases the slot on the first eligible pass after every stamped issue closes', async () => {
      const task = claim('stamped-swarm');
      task.metadata.blockedIssues = issues;
      await run([task]);
      expect(readIssue.mock.calls.map(([args]) => args[2])).toEqual(['123', '456']);
      expect(updateTask).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();

      issueStates[456] = 'CLOSED';
      vi.advanceTimersByTime(15 * 60_000);
      await run([task]);
      expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { status: 'completed', metadata: {
        taskOutcome: 'moot', taskOutcomeNote: 'Issues #123, #456 are closed.',
      } }, 'internal', expect.objectContaining({ expectedTask: { metadata: task.metadata }, recoveryOwner: { requireInactive: true } }));
      expect(persistTask).toHaveBeenCalledTimes(1);
    });

    it('persists a binding from prior runs and settles it in the same pass', async () => {
      const task = claim('legacy-swarm');
      getAgentsWithArchive.mockResolvedValueOnce([
        { metadata: { claimBranch: 'claim/issue-123' } },
        { metadata: { claimBranches: ['next/issue-456', 'claim/issue-123'] } },
      ]);
      const stamped = { ...task, metadata: { ...task.metadata, blockedIssues: issues } };
      updateTask.mockResolvedValueOnce(stamped);
      issueStates[456] = 'CLOSED';

      await run([task]);
      expect(getAgentsWithArchive).toHaveBeenCalledExactlyOnceWith({ taskIds: [task.id] });
      expect(updateTask).toHaveBeenNthCalledWith(1, task.id, { metadata: { blockedIssues: issues } }, 'internal',
        expect.objectContaining({ expectedStatus: 'blocked', expectedTask: { metadata: task.metadata }, recoveryOwner: { requireInactive: true } }));
      expect(updateTask).toHaveBeenNthCalledWith(2, task.id, { status: 'completed', metadata: {
        taskOutcome: 'moot', taskOutcomeNote: 'Issues #123, #456 are closed.',
      } }, 'internal', expect.objectContaining({ expectedTask: { metadata: stamped.metadata } }));
      expect(persistTask).toHaveBeenCalledTimes(1);
    });

    it('throttles history lookups when a task has no recorded issue', async () => {
      const task = claim('unbound-claim');
      await run([task]);
      vi.advanceTimersByTime(15 * 60_000 - 1);
      await run([task]);
      expect(getAgentsWithArchive).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      await run([task]);
      expect(getAgentsWithArchive).toHaveBeenCalledTimes(2);
      expect(readIssue).not.toHaveBeenCalled();
      expect(updateTask).not.toHaveBeenCalled();
    });

    it('leaves the task alone when its backfill loses the inactive-owner check', async () => {
      const task = claim('active-owner');
      task.metadata.claimTarget = '123';
      updateTask.mockResolvedValueOnce({ ...task, statusChanged: true });
      await run([task]);
      expect(updateTask).toHaveBeenCalledTimes(1);
      expect(readIssue).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
    });

    it('keeps the claim blocked if even one issue belongs to another repository', async () => {
      const task = claim('repository-changed');
      task.metadata.blockedIssues = [issues[0], { ...issues[1], repo: 'github.com/example/other' }];
      issueStates[456] = 'CLOSED';
      await run([task]);
      expect(readIssue.mock.calls.map(([args]) => args[2])).toEqual(['123']);
      expect(updateTask).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
    });

    it.each(['different', 'unreadable'])('refuses to backfill a claim from a %s historical repository', async historicalRepo => {
      const task = claim(`historical-repository-${historicalRepo}`);
      getAgentsWithArchive.mockResolvedValueOnce([
        { metadata: { claimBranch: 'claim/issue-123', sourceWorkspace: app.repoPath } },
        { metadata: { claimBranch: 'claim/issue-456', sourceWorkspace: '/example/previous-repo' } },
      ]);
      const resolved = vi.mocked(workTracker.resolveAppForgeTarget);
      const currentTarget = await resolved(app, { repoPath: app.repoPath });
      resolved.mockImplementation(async (_app, { repoPath }) => repoPath === app.repoPath ? currentTarget : {
        tracker: 'github',
        target: historicalRepo === 'different' ? { ...currentTarget.target, fullName: 'example/previous-repo' } : null,
      });

      await run([task]);
      expect(resolved).toHaveBeenCalledWith(app, { repoPath: '/example/previous-repo' });
      expect(readIssue).not.toHaveBeenCalled();
      expect(updateTask).not.toHaveBeenCalled();
      expect(persistTask).not.toHaveBeenCalled();
    });
  });

  it('does not consume cadence for generator declines or disk-level duplicate races', async () => {
    due = [dueCron('do-release'), dueCron('stash-cleanup')];
    prepareTask.mockResolvedValueOnce({ task: null });
    persistTask.mockResolvedValueOnce({ duplicate: true });
    await run();
    expect(recordExecution).not.toHaveBeenCalled();
    expect(cosEvents.emit).not.toHaveBeenCalled();
    // Only the declined dispatch had nothing to run, so only its slot is finished for its dependents.
    expect(settleCheckedSlots).toHaveBeenCalledExactlyOnceWith(
      { released: [], skipped: [{ taskType: 'do-release', appId: 'example-app' }] }, expect.any(Number));
  });

  describe('multi-app tick', () => {
    afterEach(() => {
      vi.useRealTimers();
      getActiveApps.mockResolvedValue([{ id: 'example-app', name: 'Example App' }]);
    });

    it('queues every app on a shared cron slot even when earlier preparation outlasts the minute, once per minute', async () => {
      const slotStart = new Date('2026-09-09T11:30:05Z').getTime();
      const inSlot = now => Math.floor(now / 60_000) === Math.floor(slotStart / 60_000);
      vi.useFakeTimers();
      vi.setSystemTime(slotStart);
      const apps = [{ id: 'app-1', name: 'App One' }, { id: 'app-2', name: 'App Two' }];
      getActiveApps.mockResolvedValue(apps);
      // Readiness is judged against the clock the caller supplies, as the real gate does.
      const lastRun = {};
      getDueTasks.mockImplementation(async (appId, { now = Date.now() } = {}) =>
        appId && inSlot(now) && !lastRun[appId] ? [dueCron('do-release')] : []);
      recordExecution.mockImplementation(async (_key, appId) => { lastRun[appId] = Date.now(); });
      prepareTask.mockImplementation(async (taskType, app) => {
        vi.advanceTimersByTime(90_000);
        return { task: { description: taskType, metadata: { app: app.id, analysisType: taskType } }, pendingPerpetualDispatch: null };
      });

      await run();
      expect(persistTask.mock.calls.map(([task]) => task.metadata.app)).toEqual(['app-1', 'app-2']);
      expect(getDueTasks.mock.calls.filter(([id]) => id).every(([, opts]) => opts.now === slotStart)).toBe(true);

      // A later tick must not re-queue an occurrence that was already recorded.
      persistTask.mockClear();
      await run();
      expect(persistTask).not.toHaveBeenCalled();
    });
  });

  it('retains one background drain per app and holds it behind unrelated work', async () => {
    due = [drain, { ...drain, taskType: 'observability' }];
    await run([queuedTask('existing-work')]);
    expect(persistTask).not.toHaveBeenCalled();
    await run();
    expect(persistTask).toHaveBeenCalledTimes(1);
    expect(recordExecution).toHaveBeenCalledExactlyOnceWith('task:security', 'example-app');
  });

  it('forwards completion exclusions and respects a disabled improvement gate', async () => {
    await run([queuedTask('do-release', 'in_progress')], { ignoreTaskId: 'sys-example-do-release', wakeAfterRecord: false });
    expect(prepareTask).toHaveBeenCalledWith('do-release', expect.anything(), state, { ignoreTaskId: 'sys-example-do-release' });
    expect(cosEvents.emit).not.toHaveBeenCalled();
    persistTask.mockClear();
    await queueEligibleImprovementTasks({ config: { improvementEnabled: false } }, { tasks: [] }, { prepareTask, persistTask });
    expect(persistTask).not.toHaveBeenCalled();
  });
});
