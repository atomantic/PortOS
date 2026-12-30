import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-feature-agent-trigger-');
const repoPath = join(tempRoot, 'example-repo');

vi.mock('../lib/paths.js', async (importActual) => makePathsProxy(await importActual(), { dataRoot: () => tempRoot }));

vi.mock('./cos/cosTaskStore.js', () => ({
  addTask: vi.fn(),
  getTaskById: vi.fn(),
  reviveBlockedTask: vi.fn(),
  deleteTask: vi.fn(async () => ({ success: true }))
}));
vi.mock('./cos/cos.js', () => ({
  forceSpawnTask: vi.fn()
}));

vi.mock('./cos/cosAgentLifecycle.js', async (importActual) => ({
  ...await importActual(),
  getAgentRecord: vi.fn(async () => null),
  getAgents: vi.fn(async () => [])
}));
vi.mock('./agent/agentManagement.js', () => ({ killAgent: vi.fn() }));

vi.mock('./userTimezone.js', () => ({ getUserTimezone: async () => 'America/Los_Angeles' }));

vi.mock('./apps.js', () => ({
  getAppById: vi.fn()
}));

import { addTask, getTaskById, reviveBlockedTask } from './cos/cosTaskStore.js';
import { forceSpawnTask } from './cos/cos.js';
import { getAppById } from './apps.js';
const { buildFeatureAgentPrompt, getFeatureAgentOutput, generateTaskFromFeatureAgent, getDueFeatureAgents, getFeatureAgentRuns, queueFeatureAgentTask, startFeatureAgentSchedule, stopFeatureAgentSchedule, triggerFeatureAgent, stopFeatureAgent, updateFeatureAgent, withFeatureAgentDispatch, queueFeatureAgentReplacement, _getFeatureAgentLockCountForTests } = await import('./featureAgents.js');
import { cosEvents } from './cos/cosEvents.js';

const agent = {
  id: 'fa-example',
  name: 'Example Agent',
  description: 'Improve the example feature',
  appId: 'app-example',
  status: 'active',
  currentAgentId: null,
  lastRunAt: new Date().toISOString(),
  schedule: { mode: 'continuous', pauseBetweenRunsMs: 60000 },
  git: { branchName: 'feature-agent/example-fa-example', baseBranch: 'main' }
};

const runMetadata = { featureAgentId: agent.id, featureAgentRun: true };

const dataPath = () => join(tempRoot, 'cos', 'feature-agents.json');

beforeAll(async () => {
  mkdirSync(repoPath);
  await execGit(['init', '--initial-branch=main'], repoPath);
});

beforeEach(() => {
  vi.clearAllMocks();
  rmSync(join(tempRoot, 'cos', 'feature-agents', agent.id, 'runs'), { recursive: true, force: true });
  mkdirSync(join(tempRoot, 'cos'), { recursive: true });
  writeFileSync(dataPath(), JSON.stringify({ version: 1, agents: [structuredClone(agent)] }));
  getAppById.mockResolvedValue({ id: 'app-example', repoPath });
  getTaskById.mockResolvedValue(null);
  addTask.mockResolvedValue({ ...generateTaskFromFeatureAgent(agent) });
  forceSpawnTask.mockResolvedValue({ success: true, taskId: 'fa-run' });
});

afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe('run history', () => {
  const complete = async (data) => {
    const result = await triggerFeatureAgent(agent.id);
    const recorded = new Promise(resolve => cosEvents.once('feature-agent:run-complete', resolve));
    cosEvents.emit('agent:completed', { id: 'agent-real', taskId: result.taskId, metadata: runMetadata, ...data });
    await recorded;
  };

  it('stores the agent id and reported outcome, and lists the summary in the next prompt', async () => {
    await complete({ result: { success: true, taskOutcome: { status: 'completed', reason: 'Opened PR #1 for X' } } });
    const [run] = await getFeatureAgentRuns(agent.id);
    expect(run).toMatchObject({ status: 'completed', agentId: 'agent-real', outcome: 'completed', summary: 'Opened PR #1 for X' });
    expect(run.taskId).toBeTruthy();
    expect(await buildFeatureAgentPrompt(agent)).toContain('completed - Opened PR #1 for X');
  });

  it('falls back to the error, then the fixed text, when no outcome reason was reported', async () => {
    await complete({ result: { success: false, error: 'Spawn failed' } });
    expect((await getFeatureAgentRuns(agent.id))[0]).toMatchObject({ status: 'error', summary: 'Spawn failed' });
    expect((await getFeatureAgentRuns(agent.id))[0]).not.toHaveProperty('outcome');
  });

  it('keeps the newest run transcript readable once the run has ended', async () => {
    const agentDir = join(tempRoot, 'cos', 'agents', 'agent-real');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'output.txt'), 'final line\n');
    await expect(getFeatureAgentOutput(agent.id)).resolves.toBeNull();
    await complete({ result: { success: true } });
    await expect(getFeatureAgentOutput(agent.id)).resolves.toEqual({ agentId: 'agent-real', output: 'final line' });
  });
});

describe('triggerFeatureAgent', () => {
  it('queues and immediately force-spawns a manual run', async () => {
    const result = await triggerFeatureAgent(agent.id);

    expect(result).toMatchObject({ triggered: true, started: true, taskId: expect.any(String) });
    expect(addTask).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ featureAgentId: agent.id }) }),
      'internal',
      { raw: true, suppressDequeue: true }
    );
    expect(forceSpawnTask).toHaveBeenCalledWith(result.taskId);
  });

  it('runs with the agent\'s own PR policy and reviewers over the app defaults, and a reset restores inheritance', async () => {
    getAppById.mockResolvedValue({ id: 'app-example', repoPath, defaultPrCompletion: 'review-then-merge' });
    const saved = await updateFeatureAgent(agent.id, { review: {
      prCompletion: 'merge-on-green', reviewers: ['codex', 'nope'], reviewerMaxRounds: { codex: 2 }, openPR: false, slashdoCommand: 'pr-better',
    } });
    expect(saved.review).toEqual({ prCompletion: 'merge-on-green', reviewers: ['codex'], reviewerMaxRounds: { codex: 2 } });
    await updateFeatureAgent(agent.id, { review: { prCompletion: 'merge-on-green' } });

    await triggerFeatureAgent(agent.id);
    const queued = addTask.mock.calls.at(-1)[0].metadata;
    expect(queued.prCompletion).toBe('merge-on-green');
    expect(queued).not.toHaveProperty('reviewers');

    await stopFeatureAgent(agent.id);
    await updateFeatureAgent(agent.id, { review: { reviewers: ['codex'] } });
    await triggerFeatureAgent(agent.id);
    expect(addTask.mock.calls.at(-1)[0].metadata).toMatchObject({ prCompletion: 'review-then-merge', reviewers: ['codex'] });
  });

  it('force-spawns an equivalent pending task left by the scheduler', async () => {
    const pendingTask = { ...generateTaskFromFeatureAgent(agent), id: 'fa-run-existing', duplicate: true };
    addTask.mockResolvedValue(pendingTask);

    const result = await triggerFeatureAgent(agent.id);

    expect(result).toMatchObject({ triggered: true, taskId: 'fa-run-existing' });
    expect(forceSpawnTask).toHaveBeenCalledWith('fa-run-existing');
  });

  it('does not leave a pending pointer when immediate spawn is refused', async () => {
    forceSpawnTask.mockResolvedValue({ error: 'CoS daemon is stopped' });

    const result = await triggerFeatureAgent(agent.id);
    const saved = JSON.parse(await readFile(dataPath(), 'utf8'));

    expect(result).toMatchObject({ triggered: false, reason: 'CoS daemon is stopped' });
    expect(saved.agents[0].currentAgentId).toBeNull();
  });

  it('follows a relaunched run to its continuation instead of recording an error', async () => {
    // Relaunch retires the CoS agent with `success: false` and requeues the same
    // task on a new provider. Treating that as a completion flipped the feature
    // agent to `error`, banked a run that had not finished, and — because the
    // `agent:spawned` re-bind only matches a feature agent still pointing at the
    // TASK — stranded currentAgentId on the dead agent, so the continuation's
    // output never reached the feature-agent view.
    const result = await triggerFeatureAgent(agent.id);
    cosEvents.emit('agent:spawned', { taskId: result.taskId, id: 'agent-first', metadata: runMetadata });
    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
      expect(saved.agents[0].currentAgentId).toBe('agent-first');
    });

    cosEvents.emit('agent:completed', {
      id: 'agent-first',
      taskId: result.taskId,
      metadata: runMetadata,
      result: { success: false, resumed: true, resumedTaskId: result.taskId, error: 'Relaunched by user on codex' }
    });

    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
      expect(saved.agents[0].currentAgentId).toBe(result.taskId);
    });
    const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
    expect(saved.agents[0].runCount ?? 0).toBe(0);
    expect(saved.agents[0].status).toBe('active');

    // And the pointer it handed back is the one the continuation's spawn re-binds.
    cosEvents.emit('agent:spawned', { taskId: result.taskId, id: 'agent-second', metadata: runMetadata });
    await vi.waitFor(async () => {
      const after = JSON.parse(await readFile(dataPath(), 'utf8'));
      expect(after.agents[0].currentAgentId).toBe('agent-second');
    });
  });

  it('does NOT hand back a stranded pause, which would wedge the agent forever', async () => {
    // `retireStrandedPausedAgents` stamps `resumed: true` on a pause whose task is
    // gone, with no `resumedTaskId` and nothing requeued. Handing back to the dead
    // `taskId` parks a pointer no `agent:spawned` can clear, and both
    // `triggerFeatureAgent` and `getDueFeatureAgents` refuse to run a feature agent
    // holding one — so the agent never runs again by schedule or by hand.
    const result = await triggerFeatureAgent(agent.id);
    cosEvents.emit('agent:spawned', { taskId: result.taskId, id: 'agent-first', metadata: runMetadata });
    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
      expect(saved.agents[0].currentAgentId).toBe('agent-first');
    });

    cosEvents.emit('agent:completed', {
      id: 'agent-first',
      taskId: result.taskId,
      metadata: runMetadata,
      result: { success: false, resumed: true, error: 'Pause retired — its task no longer exists' },
    });

    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
      expect(saved.agents[0].currentAgentId).toBeNull();
    });
    // And it is runnable again, which is the whole point.
    expect((await triggerFeatureAgent(agent.id)).triggered).toBe(true);
  });

  it('does not resurrect the pointer when the agent was stopped mid-relaunch', async () => {
    // The hand-back is a compare-and-set against the RETIRED agent's id, not a
    // blind write: `agent:completed` is delivered asynchronously, so anything that
    // legitimately moved the pointer in between must win. Stop is the reachable
    // one — it sets `currentAgentId = null` and `status: 'draft'`, and a hand-back
    // that wrote the task id over that leaves a STOPPED feature agent holding a
    // pointer, which `triggerFeatureAgent` and `getDueFeatureAgents` both read as
    // "a run is already in flight" — so Stop would quietly disable the agent.
    const result = await triggerFeatureAgent(agent.id);
    cosEvents.emit('agent:spawned', { taskId: result.taskId, id: 'agent-first', metadata: runMetadata });
    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
      expect(saved.agents[0].currentAgentId).toBe('agent-first');
    });

    await stopFeatureAgent(agent.id);

    cosEvents.emit('agent:completed', {
      id: 'agent-first',
      taskId: result.taskId,
      metadata: runMetadata,
      result: { success: false, resumed: true, resumedTaskId: result.taskId, error: 'Relaunched by user' },
    });

    // Deterministic settle, not a sleep: the listener reaches `withLock` before
    // `emit()` returns (nothing awaits ahead of it), so anything queued onto that
    // same mutex afterwards resolves strictly after the hand-back would have
    // written. `updateFeatureAgent` takes the lock and never touches
    // `currentAgentId`, so it orders the assertion without destroying the evidence.
    await updateFeatureAgent(agent.id, { description: 'settle' });

    const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
    expect(saved.agents[0].currentAgentId).toBeNull();
    expect(saved.agents[0].status).toBe('draft');
  });

  it('points at the REPLACEMENT task when a resume could not reuse the paused one', async () => {
    // `resumeAgent`'s new-task mode queues a fresh task (inheriting this feature
    // agent's metadata) and reports it as `resumedTaskId`. Handing back the
    // retired `taskId` would leave a pointer nothing will ever spawn.
    const result = await triggerFeatureAgent(agent.id);
    cosEvents.emit('agent:spawned', { taskId: result.taskId, id: 'agent-first', metadata: runMetadata });
    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
      expect(saved.agents[0].currentAgentId).toBe('agent-first');
    });

    cosEvents.emit('agent:completed', {
      id: 'agent-first',
      taskId: result.taskId,
      metadata: runMetadata,
      result: { success: false, resumed: true, resumedTaskId: 'task-replacement', error: 'Relaunched by user' }
    });

    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
      expect(saved.agents[0].currentAgentId).toBe('task-replacement');
    });
  });

  it('wakes normal admission at 60 seconds after completion and records a completed run', async () => {
    // Fake only the clock/timer. Filesystem and Cos's real async listeners settle normally.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const wake = vi.fn();
    cosEvents.on('cos:dequeue-requested', wake);
    try {
      await startFeatureAgentSchedule();
      const result = await triggerFeatureAgent(agent.id);
      const recorded = new Promise(resolve => cosEvents.once('feature-agent:run-complete', resolve));
      cosEvents.emit('agent:completed', {
        id: 'agent-real', taskId: result.taskId, metadata: runMetadata, result: { success: true }
      });
      await expect(recorded).resolves.toMatchObject({ status: 'completed' });
      expect(await getFeatureAgentRuns(agent.id)).toMatchObject([{ status: 'completed' }]);
      await vi.advanceTimersByTimeAsync(59999);
      expect(wake).not.toHaveBeenCalled();
      expect(await getDueFeatureAgents()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(wake).toHaveBeenCalledOnce();
      expect(await getDueFeatureAgents()).toMatchObject([{ id: agent.id }]);
      await vi.advanceTimersByTimeAsync(60000);
      expect(wake).toHaveBeenCalledOnce();
    } finally {
      stopFeatureAgentSchedule();
      cosEvents.off('cos:dequeue-requested', wake);
      vi.useRealTimers();
    }
  });

  it('immediately wakes on completion when continuous pauseBetweenRunsMs is 0 and honors multi-minute delays', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const wake = vi.fn();
    cosEvents.on('cos:dequeue-requested', wake);
    try {
      writeFileSync(dataPath(), JSON.stringify({
        version: 1,
        agents: [{ ...agent, schedule: { mode: 'continuous', pauseBetweenRunsMs: 0 } }]
      }));
      await startFeatureAgentSchedule();
      const first = await triggerFeatureAgent(agent.id);
      const firstDone = new Promise(resolve => cosEvents.once('feature-agent:run-complete', resolve));
      cosEvents.emit('agent:completed', {
        id: 'agent-zero-delay', taskId: first.taskId, metadata: runMetadata, result: { success: true }
      });
      await expect(firstDone).resolves.toMatchObject({ status: 'completed' });
      // 0ms delay must not fall back to the 60s default: the agent is due immediately.
      expect(await getDueFeatureAgents()).toMatchObject([{ id: agent.id }]);
      await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());

      wake.mockClear();
      await updateFeatureAgent(agent.id, { schedule: { mode: 'continuous', pauseBetweenRunsMs: 5 * 60000 } });
      wake.mockClear();
      const second = await triggerFeatureAgent(agent.id);
      const secondDone = new Promise(resolve => cosEvents.once('feature-agent:run-complete', resolve));
      cosEvents.emit('agent:completed', {
        id: 'agent-five-min', taskId: second.taskId, metadata: runMetadata, result: { success: true }
      });
      await expect(secondDone).resolves.toMatchObject({ status: 'completed' });
      expect(wake).not.toHaveBeenCalled();
      expect(await getDueFeatureAgents()).toEqual([]);
      expect(await queueFeatureAgentTask(generateTaskFromFeatureAgent(agent))).toMatchObject({
        reason: 'Feature Agent is not due', deferred: true,
      });
      await vi.advanceTimersByTimeAsync(5 * 60000 - 1);
      expect(wake).not.toHaveBeenCalled();
      expect(await getDueFeatureAgents()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(wake).toHaveBeenCalledOnce();
      expect(await getDueFeatureAgents()).toMatchObject([{ id: agent.id }]);
    } finally {
      stopFeatureAgentSchedule();
      cosEvents.off('cos:dequeue-requested', wake);
      vi.useRealTimers();
    }
  });

  it('wakes at the saved local cron time, not immediately or during an existing run', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-11T16:59:55Z'));
    // The shared fixture's lastRunAt is the real time at import; a cron anchor
    // later than the faked clock would push the first slot past 09:00 local.
    writeFileSync(dataPath(), JSON.stringify({ version: 1, agents: [{ ...agent, lastRunAt: new Date().toISOString() }] }));
    const wake = vi.fn();
    cosEvents.on('cos:dequeue-requested', wake);
    try {
      const updated = await updateFeatureAgent(agent.id, { schedule: { mode: 'cron', cronExpression: '0 9 * * *' } });
      expect(updated.schedule.timezone).toBe('America/Los_Angeles');
      await startFeatureAgentSchedule();
      wake.mockClear();
      const early = await queueFeatureAgentTask(generateTaskFromFeatureAgent(updated));
      expect(early.reason).toBe('Feature Agent is not due');
      expect(addTask).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4999);
      expect(wake).not.toHaveBeenCalled();
      expect(await getDueFeatureAgents()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(wake).toHaveBeenCalledOnce();
      expect(await getDueFeatureAgents()).toMatchObject([{ id: agent.id }]);

      const queued = await queueFeatureAgentTask(generateTaskFromFeatureAgent(updated));
      expect(queued.task).toBeDefined();
      expect(await getDueFeatureAgents()).toEqual([]);
      await vi.advanceTimersByTimeAsync(60000);
      const recorded = new Promise(resolve => cosEvents.once('feature-agent:run-complete', resolve));
      cosEvents.emit('agent:completed', {
        id: 'agent-real', taskId: queued.task.id, metadata: runMetadata, result: { success: true }
      });
      await expect(recorded).resolves.toMatchObject({ status: 'completed' });
      expect(await getDueFeatureAgents()).toEqual([]);
      await vi.advanceTimersByTimeAsync(24 * 60 * 60000 - 60000);
      expect(wake).toHaveBeenCalledTimes(2);
      expect(await getDueFeatureAgents()).toMatchObject([{ id: agent.id }]);
    } finally {
      stopFeatureAgentSchedule();
      cosEvents.off('cos:dequeue-requested', wake);
      vi.useRealTimers();
    }
  });

  it.each(['continuous', 'interval'])('defers an overdue %s agent and wakes once at the overnight window end', async mode => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-15T14:59:55Z')); // Tuesday 06:59:55 in Los Angeles.
    const wake = vi.fn();
    cosEvents.on('cos:dequeue-requested', wake);
    try {
      const quietHours = [{ start: '22:00', end: '07:00', daysOfWeek: [1] }];
      writeFileSync(dataPath(), JSON.stringify({ agents: [{ ...agent, lastRunAt: null, schedule: { mode, quietHours } }] }));
      await startFeatureAgentSchedule();
      await vi.advanceTimersByTimeAsync(4999);
      expect(await getDueFeatureAgents()).toEqual([]);
      expect(await queueFeatureAgentTask(generateTaskFromFeatureAgent(agent))).toMatchObject({ reason: 'Feature Agent is in quiet hours' });
      expect(addTask).not.toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(wake).toHaveBeenCalledOnce();
      expect(await getDueFeatureAgents()).toMatchObject([{ id: agent.id }]);
    } finally {
      stopFeatureAgentSchedule();
      cosEvents.off('cos:dequeue-requested', wake);
      vi.useRealTimers();
    }
  });

  it('skips quiet cron occurrences and re-arms the wake timer after quiet-hour edits', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-15T16:59:55Z'));
    const wake = vi.fn();
    cosEvents.on('cos:dequeue-requested', wake);
    try {
      writeFileSync(dataPath(), JSON.stringify({ agents: [{ ...agent, lastRunAt: null }] }));
      await startFeatureAgentSchedule();
      const initial = await updateFeatureAgent(agent.id, { schedule: {
        mode: 'cron', cronExpression: '0 9,10,11 * * *', quietHours: [{ start: '09:00', end: '09:30' }],
      } });
      expect(initial.schedule.timezone).toBe('America/Los_Angeles');
      wake.mockClear();
      await vi.advanceTimersByTimeAsync(5000);
      expect(wake).not.toHaveBeenCalled();
      expect(await getDueFeatureAgents()).toEqual([]);
      await vi.advanceTimersByTimeAsync(30 * 60000);
      expect(wake).not.toHaveBeenCalled();
      expect(await getDueFeatureAgents()).toEqual([]);
      const extended = await updateFeatureAgent(agent.id, { schedule: { quietHours: [{ start: '09:00', end: '11:00' }] } });
      expect(extended.schedule.timezone).toBe(initial.schedule.timezone);
      wake.mockClear();
      await vi.advanceTimersByTimeAsync(30 * 60000);
      expect(wake).not.toHaveBeenCalled();
      expect(await getDueFeatureAgents()).toEqual([]);
      await updateFeatureAgent(agent.id, { schedule: { quietHours: [{ start: '09:00', end: '12:00' }] } });
      await updateFeatureAgent(agent.id, { schedule: { quietHours: [] } });
      wake.mockClear();
      expect(await getDueFeatureAgents()).toEqual([]);
      await vi.advanceTimersByTimeAsync(60 * 60000);
      expect(wake).toHaveBeenCalledOnce();
      expect(await getDueFeatureAgents()).toMatchObject([{ id: agent.id }]);
    } finally {
      stopFeatureAgentSchedule();
      cosEvents.off('cos:dequeue-requested', wake);
      vi.useRealTimers();
    }
  });

  it('finds a spring-forward cron slot after months of quiet occurrences', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T08:00:00Z'));
      writeFileSync(dataPath(), JSON.stringify({ agents: [{ ...agent, lastRunAt: null }] }));
      await updateFeatureAgent(agent.id, { schedule: {
        mode: 'cron', cronExpression: '30 2 * * *', quietHours: [{ start: '02:00', end: '03:00' }],
      } });
      expect(await getDueFeatureAgents()).toEqual([]);
      vi.setSystemTime(new Date('2026-03-08T09:59:59Z'));
      expect(await getDueFeatureAgents()).toEqual([]);
      vi.setSystemTime(new Date('2026-03-08T10:00:00Z'));
      expect(await getDueFeatureAgents()).toMatchObject([{ id: agent.id }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers admission when a worktree prerequisite check crosses into quiet hours', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T16:59:59Z'));
    const started = Promise.withResolvers();
    const checked = Promise.withResolvers();
    try {
      await updateFeatureAgent(agent.id, { lastRunAt: null, schedule: {
        quietHours: [{ start: '09:00', end: '11:00' }],
      } });
      getAppById.mockImplementationOnce(() => {
        started.resolve();
        return checked.promise;
      });
      const pending = queueFeatureAgentTask(generateTaskFromFeatureAgent(agent));
      await started.promise;
      vi.setSystemTime(new Date('2026-12-15T17:00:00Z'));
      checked.resolve({ id: agent.appId, repoPath });
      await expect(pending).resolves.toMatchObject({ reason: 'Feature Agent is in quiet hours', deferred: true });
      expect(addTask).not.toHaveBeenCalled();
    } finally {
      checked.resolve({ id: agent.appId, repoPath });
      vi.useRealTimers();
    }
  });

  it('allows Run Now during quiet hours and keeps its run when quiet hours change', async () => {
    const quietHours = [{ start: '00:00', end: '12:00' }, { start: '12:00', end: '00:00' }];
    const [{ default: express }, { errorMiddleware }, { request }, { default: featureAgentRoutes }] = await Promise.all([
      import('../lib/http/index.js'), import('../lib/errorHandler.js'), import('../lib/testHelper.js'), import('../routes/featureAgents.js'),
    ]);
    const app = express();
    app.use(express.json());
    app.use('/api/feature-agents', featureAgentRoutes);
    app.use(errorMiddleware);
    const route = `/api/feature-agents/${agent.id}`;
    const created = await request(app).post('/api/feature-agents').send({
      name: 'Quiet agent', description: 'Example', appId: agent.appId, schedule: { mode: 'interval', quietHours },
    });
    expect(created.status).toBe(201);
    expect(created.body.schedule).toMatchObject({ quietHours, timezone: 'America/Los_Angeles' });
    expect((await request(app).put(route).send({ schedule: { quietHours } })).status).toBe(200);
    const scheduled = await queueFeatureAgentTask(generateTaskFromFeatureAgent(agent));
    expect(scheduled.reason).toBe('Feature Agent is in quiet hours');
    expect(await getDueFeatureAgents()).toEqual([]);
    const manual = await request(app).post(`${route}/trigger`);
    expect(manual.status).toBe(200);
    const result = manual.body;
    expect(result).toMatchObject({ triggered: true });
    expect(forceSpawnTask).toHaveBeenCalledWith(result.taskId);
    const updated = await updateFeatureAgent(agent.id, { schedule: { quietHours: quietHours.slice().reverse() } });
    expect(updated).toMatchObject({ currentAgentId: result.taskId, status: 'active' });
    const completed = new Promise(resolve => cosEvents.once('feature-agent:run-complete', resolve));
    cosEvents.emit('agent:completed', {
      id: 'agent-real', taskId: result.taskId, metadata: runMetadata, result: { success: true }
    });
    await expect(completed).resolves.toMatchObject({ status: 'completed' });
  });

  it('labels legacy completed runs correctly without rewriting their records', async () => {
    const dir = join(tempRoot, 'cos', 'feature-agents', agent.id, 'runs');
    const path = join(dir, 'run-1.json');
    const legacy = { id: 'run-1', status: 'working', completedAt: new Date().toISOString() };
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify(legacy));
    expect(await getFeatureAgentRuns(agent.id)).toEqual([{ ...legacy, status: 'completed' }]);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(legacy);
  });

  it('recovers upcoming schedules on boot and disarms the timer when CoS stops', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const wake = vi.fn();
    cosEvents.on('cos:dequeue-requested', wake);
    try {
      writeFileSync(dataPath(), JSON.stringify({ agents: [{ ...agent, lastRunAt: new Date().toISOString() }] }));
      await startFeatureAgentSchedule();
      await vi.advanceTimersByTimeAsync(60000);
      expect(wake).toHaveBeenCalledOnce();
      await updateFeatureAgent(agent.id, { lastRunAt: new Date().toISOString() });
      stopFeatureAgentSchedule();
      await vi.advanceTimersByTimeAsync(60000);
      expect(wake).toHaveBeenCalledOnce();
    } finally {
      stopFeatureAgentSchedule();
      cosEvents.off('cos:dequeue-requested', wake);
      vi.useRealTimers();
    }
  });

  it('clears the active pointer and records the run after CoS completion', async () => {
    const result = await triggerFeatureAgent(agent.id);

    cosEvents.emit('agent:spawned', { taskId: result.taskId, id: 'agent-real', metadata: runMetadata });
    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
      expect(saved.agents[0].currentAgentId).toBe('agent-real');
    });
    cosEvents.emit('agent:completed', {
      id: 'agent-real',
      taskId: result.taskId,
      metadata: runMetadata,
      result: { success: true }
    });
    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
      expect(saved.agents[0].runCount).toBe(1);
    });
    const saved = JSON.parse(await readFile(dataPath(), 'utf8'));
    expect(saved.agents[0].currentAgentId).toBeNull();
  });
});

describe('manual trigger keeps lastRunAt', () => {
  const priorRun = '2026-12-01T00:00:00.000Z';
  const saved = async () => JSON.parse(await readFile(dataPath(), 'utf8')).agents[0];
  const seed = (fields) => writeFileSync(dataPath(), JSON.stringify({ version: 1, agents: [{ ...agent, lastRunAt: priorRun, ...fields }] }));
  const recent = () => new Date(Date.now() - 60000).toISOString();

  it.each([
    ['continuous', { mode: 'continuous', pauseBetweenRunsMs: 3600000 }, {}],
    ['interval', { mode: 'interval', intervalMs: 3600000 }, {}],
    ['cron', { mode: 'cron', cronExpression: '0 0 1 1 *' }, { cronStartAt: '2025-12-30T00:00:00.000Z' }]
  ])('a refused trigger on a %s agent leaves it not due ahead of schedule', async (_mode, schedule, extra) => {
    const lastRunAt = recent();
    writeFileSync(dataPath(), JSON.stringify({ version: 1, agents: [{ ...agent, lastRunAt, schedule, ...extra }] }));
    forceSpawnTask.mockResolvedValueOnce({ error: 'NO_CAPACITY' });

    const result = await triggerFeatureAgent(agent.id);

    expect(result).toMatchObject({ triggered: false, reason: 'NO_CAPACITY' });
    expect((await saved()).lastRunAt).toBe(lastRunAt);
    expect(await getDueFeatureAgents()).toEqual([]);
  });

  it('keeps the prior lastRunAt while a forced run is queued and running', async () => {
    seed({});
    const result = await triggerFeatureAgent(agent.id);

    expect(result).toMatchObject({ triggered: true, taskId: expect.any(String) });
    expect((await saved()).currentAgentId).toBe(result.taskId);
    expect((await saved()).lastRunAt).toBe(priorRun);
  });

  it('keeps the prior lastRunAt when a triggered run is stopped', async () => {
    seed({});
    await triggerFeatureAgent(agent.id);
    await stopFeatureAgent(agent.id);

    expect((await saved()).status).toBe('draft');
    expect((await saved()).lastRunAt).toBe(priorRun);
  });

  it.each([
    ['task:held', (taskId) => ({ taskId, reason: 'local endpoint at capacity' })],
    ['agent:error', (taskId) => ({ taskId, error: 'worktree creation failed' })]
  ])('keeps the prior lastRunAt when a triggered run is released by %s', async (event, payload) => {
    seed({});
    const first = await triggerFeatureAgent(agent.id);
    cosEvents.emit(event, payload(first.taskId));
    await vi.waitFor(async () => expect((await saved()).currentAgentId).toBeNull());

    expect((await saved()).lastRunAt).toBe(priorRun);
  });
});

describe('pending task pointer when dispatch never spawns', () => {
  const pointer = async () => JSON.parse(await readFile(dataPath(), 'utf8')).agents[0].currentAgentId;

  it.each([
    ['task:held', (taskId) => ({ taskId, reason: 'local endpoint at capacity' })],
    ['agent:error', (taskId) => ({ taskId, error: 'worktree creation failed' })]
  ])('clears a missing task pointer on %s so the agent is triggerable again', async (event, payload) => {
    // Admission sets currentAgentId to the unpersisted task id; a held or failed
    // spawn emits no agent lifecycle event, which used to wedge the agent forever.
    const first = await triggerFeatureAgent(agent.id);
    expect(first.triggered).toBe(true);
    expect(await pointer()).toBe(first.taskId);

    cosEvents.emit(event, payload(first.taskId));
    await vi.waitFor(async () => expect(await pointer()).toBeNull());

    const again = await triggerFeatureAgent(agent.id);
    expect(again.triggered).toBe(true);
  });

  it('retains a held run while its queued task can be retried', async () => {
    const first = await triggerFeatureAgent(agent.id);
    getTaskById.mockResolvedValue({ id: first.taskId, status: 'pending' });
    cosEvents.emit('task:held', { taskId: first.taskId, reason: 'local endpoint at capacity' });
    await updateFeatureAgent(agent.id, { description: agent.description });
    expect(getTaskById).toHaveBeenCalledWith(first.taskId);
    expect(await pointer()).toBe(first.taskId);

    cosEvents.emit('tasks:changed', { type: 'internal', action: 'deleted', taskId: first.taskId });
    await updateFeatureAgent(agent.id, { description: agent.description });
    expect(await pointer()).toBeNull();
  });
});

describe('queued task that settles without being deleted', () => {
  const saved = async () => JSON.parse(await readFile(dataPath(), 'utf8')).agents[0];
  const settled = () => vi.waitFor(() => expect(_getFeatureAgentLockCountForTests()).toBe(0));
  const change = (task, status, action = 'updated') => cosEvents.emit('tasks:changed', {
    type: 'internal', action, task: { id: task, status, metadata: runMetadata }
  });
  let statuses;
  const onStatus = (event) => statuses.push(event);
  beforeEach(() => { statuses = []; cosEvents.on('feature-agent:status', onStatus); });
  afterEach(() => cosEvents.off('feature-agent:status', onStatus));

  it.each(['blocked', 'completed'])('releases a %s task, announces it, and admits the next run', async (status) => {
    const { taskId } = await triggerFeatureAgent(agent.id);
    expect(statuses).toEqual([{ id: agent.id, status: 'active', name: agent.name }]);
    getTaskById.mockResolvedValue({ id: taskId, status });

    change(taskId, status);
    await vi.waitFor(async () => expect((await saved()).currentAgentId).toBeNull());
    await settled();

    expect(statuses).toHaveLength(2);
    expect((await triggerFeatureAgent(agent.id)).triggered).toBe(true);
  });

  it.each(['pending', 'in_progress'])('keeps a task that is %s again by the time the event is handled', async (status) => {
    const { taskId } = await triggerFeatureAgent(agent.id);
    getTaskById.mockResolvedValue({ id: taskId, status });

    change(taskId, 'blocked');
    await settled();

    expect((await saved()).currentAgentId).toBe(taskId);
    expect(statuses).toHaveLength(1);
  });

  it('leaves a pointer already bound to the live run or moved to a continuation', async () => {
    const { taskId } = await triggerFeatureAgent(agent.id);
    getTaskById.mockResolvedValue({ id: taskId, status: 'completed' });
    cosEvents.emit('agent:spawned', { taskId, id: 'agent-real', metadata: runMetadata });
    change(taskId, 'completed');
    await settled();
    expect((await saved()).currentAgentId).toBe('agent-real');

    cosEvents.emit('agent:completed', {
      id: 'agent-real', taskId, metadata: runMetadata,
      result: { success: false, resumed: true, resumedTaskId: 'task-replacement' }
    });
    change(taskId, 'completed');
    await settled();
    expect((await saved()).currentAgentId).toBe('task-replacement');
    expect(statuses.length).toBe(3);
  });

  it('records a run that dispatch registered and retired after blocking its task', async () => {
    const { taskId } = await triggerFeatureAgent(agent.id);
    getTaskById.mockResolvedValue({ id: taskId, status: 'blocked' });

    await withFeatureAgentDispatch({ id: taskId, metadata: runMetadata }, async () => {
      change(taskId, 'blocked');
      await new Promise(resolve => setImmediate(resolve));
      cosEvents.emit('agent:completed', {
        id: 'agent-setup', taskId, metadata: runMetadata, result: { success: false, error: 'Setup failed' }
      });
    });
    await settled();

    expect(await getFeatureAgentRuns(agent.id)).toMatchObject([{ status: 'error', summary: 'Setup failed' }]);
    expect((await saved()).currentAgentId).toBeNull();
  });

  it('releases a task a peer merge settled, but not a live run', async () => {
    const { taskId } = await triggerFeatureAgent(agent.id);
    getTaskById.mockImplementation(async (id) => (id === taskId ? { id, status: 'completed' } : null));
    cosEvents.emit('tasks:changed', { type: 'internal', action: 'peer-merged' });
    await vi.waitFor(async () => expect((await saved()).currentAgentId).toBeNull());

    writeFileSync(dataPath(), JSON.stringify({ agents: [{ ...agent, currentAgentId: 'agent-live' }] }));
    cosEvents.emit('tasks:changed', { type: 'internal', action: 'peer-merged' });
    await vi.waitFor(() => expect(getTaskById).toHaveBeenCalledWith('agent-live'));
    await settled();
    expect((await saved()).currentAgentId).toBe('agent-live');
  });

  it('rebinds a run that is unblocked later, so dispatch accepts it', async () => {
    const { taskId } = await triggerFeatureAgent(agent.id);
    getTaskById.mockResolvedValue({ id: taskId, status: 'blocked' });
    change(taskId, 'blocked');
    await vi.waitFor(async () => expect((await saved()).currentAgentId).toBeNull());
    await settled();

    getTaskById.mockResolvedValue({ id: taskId, status: 'pending' });
    change(taskId, 'pending', 'unblocked');
    expect(await withFeatureAgentDispatch({ id: taskId, metadata: runMetadata }, async () => 'spawned')).toBe('spawned');
    expect((await saved()).currentAgentId).toBe(taskId);
  });

  it.each([
    ['a paused agent', { status: 'paused' }, 'pending'],
    ['an agent with a live run', { currentAgentId: 'agent-live' }, 'pending'],
    ['a task blocked again', {}, 'blocked']
  ])('does not rebind a revived run for %s', async (_case, patch, status) => {
    writeFileSync(dataPath(), JSON.stringify({ agents: [{ ...agent, ...patch }] }));
    getTaskById.mockResolvedValue({ id: 'fa-run-revived', status });
    change('fa-run-revived', 'pending', 'unblocked');
    await settled();
    expect((await saved()).currentAgentId ?? null).toBe(patch.currentAgentId ?? null);
    expect(statuses).toEqual([]);
  });

  it('retries its own blocked run on Run now, but not on the schedule', async () => {
    const blocked = { ...generateTaskFromFeatureAgent(agent), id: 'fa-run-blocked', status: 'blocked', duplicate: true };
    addTask.mockResolvedValue(blocked);
    reviveBlockedTask.mockResolvedValue({ ...blocked, status: 'pending', duplicate: undefined });
    writeFileSync(dataPath(), JSON.stringify({ agents: [{ ...agent, lastRunAt: null }] }));

    expect(await queueFeatureAgentTask(generateTaskFromFeatureAgent(agent))).toMatchObject({ reason: 'Feature agent run is already blocked' });
    expect(reviveBlockedTask).not.toHaveBeenCalled();

    expect(await triggerFeatureAgent(agent.id)).toMatchObject({ triggered: true, taskId: blocked.id });
    expect(forceSpawnTask).toHaveBeenCalledWith(blocked.id);
  });

  it('announces the rollback and the replacement pointer', async () => {
    forceSpawnTask.mockResolvedValue({ error: 'CoS daemon is stopped' });
    await triggerFeatureAgent(agent.id);
    expect(statuses).toHaveLength(2);

    forceSpawnTask.mockResolvedValue({ success: true });
    const { taskId } = await triggerFeatureAgent(agent.id);
    statuses = [];
    addTask.mockResolvedValue({ id: 'task-resumed', status: 'pending' });
    await queueFeatureAgentReplacement({ description: 'Resume' }, { id: 'agent-paused', taskId, metadata: runMetadata });

    expect((await saved()).currentAgentId).toBe('task-resumed');
    expect(statuses).toEqual([{ id: agent.id, status: 'active', name: agent.name }]);
  });
});
