import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isInternalTaskId } from '../lib/taskParser.js';
import { execGit } from '../lib/execGit.js';
import { permitsNoChangeCompletion } from '../lib/noChangeCompletion.js';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

/**
 * Tests for feature agents scheduling and task generation.
 */

const tempRoot = createTempDataRoot('portos-feature-agent-due-');

vi.mock('../lib/paths.js', async (importActual) => makePathsProxy(await importActual(), { dataRoot: () => tempRoot }));
vi.mock('./cos/cosTaskStore.js', () => ({ addTask: vi.fn(), deleteTask: vi.fn() }));
vi.mock('./cos/cosAgentLifecycle.js', async (importActual) => ({
  ...await importActual(),
  getAgentRecord: vi.fn(),
  getAgents: vi.fn()
}));
vi.mock('./agent/agentManagement.js', () => ({ killAgent: vi.fn() }));
vi.mock('./worktreeManager.js', () => ({ removePersistentWorktree: vi.fn() }));
vi.mock('./apps.js', () => ({ getAppById: vi.fn() }));

const { getAgentRecord, getAgents } = await import('./cos/cosAgentLifecycle.js');
import { addTask, deleteTask } from './cos/cosTaskStore.js';
import { killAgent } from './agent/agentManagement.js';
import { removePersistentWorktree } from './worktreeManager.js';
import { getAppById } from './apps.js';
import { cosEvents } from './cos/cosEvents.js';
import { admitFeatureAgentTasks } from './cos/cosDequeueAdmission.js';

const { acquireBackupSnapshotCut } = await import('../lib/backupSnapshotBoundary.js');
const {
  _getFeatureAgentLockCountForTests, activateFeatureAgent, buildFeatureAgentPrompt, createFeatureAgent, deleteFeatureAgent, generateTaskFromFeatureAgent, getDueFeatureAgents, getFeatureAgent, getFeatureAgentOutput,
  getFeatureAgentRuns, pauseFeatureAgent, queueFeatureAgentTask, resumeFeatureAgent, stopFeatureAgent, updateFeatureAgent, withFeatureAgentDispatch
} = await import('./featureAgents.js');

const featureAgentFile = join(tempRoot, 'cos', 'feature-agents.json');
function seedAgent(agent) {
  mkdirSync(join(tempRoot, 'cos'), { recursive: true });
  writeFileSync(featureAgentFile, JSON.stringify({ version: 1, agents: [agent] }));
}

function seedAgents(agents) {
  mkdirSync(join(tempRoot, 'cos'), { recursive: true });
  writeFileSync(featureAgentFile, JSON.stringify({ version: 1, agents }));
}

afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe('Feature Agent Scheduling (getDueFeatureAgents)', () => {
  const baseAgent = {
    id: 'fa-sched',
    status: 'active',
    currentAgentId: null,
    lastRunAt: null,
    schedule: { mode: 'continuous', pauseBetweenRunsMs: 60000 }
  };

  const isDue = async (agent) => {
    seedAgent(agent);
    return (await getDueFeatureAgents()).some(a => a.id === agent.id);
  };

  it('should be due when never run before', async () => {
    expect(await isDue(baseAgent)).toBe(true);
  });

  it('should not be due when recently run (continuous)', async () => {
    expect(await isDue({ ...baseAgent, lastRunAt: new Date().toISOString() })).toBe(false);
  });

  it('should be due when pause elapsed (continuous)', async () => {
    expect(await isDue({ ...baseAgent, lastRunAt: new Date(Date.now() - 120000).toISOString() })).toBe(true);
  });

  it('should respect interval mode', async () => {
    const agent = {
      ...baseAgent,
      schedule: { mode: 'interval', intervalMs: 3600000 },
      lastRunAt: new Date(Date.now() - 1800000).toISOString() // 30min ago
    };
    expect(await isDue(agent)).toBe(false);
    expect(await isDue({ ...agent, lastRunAt: new Date(Date.now() - 7200000).toISOString() })).toBe(true);
  });

  it('should skip non-active agents', async () => {
    expect(await isDue({ ...baseAgent, status: 'draft' })).toBe(false);
    expect(await isDue({ ...baseAgent, status: 'paused' })).toBe(false);
  });

  it('should skip standby agents', async () => {
    expect(await isDue({ ...baseAgent, autonomyLevel: 'standby' })).toBe(false);
  });

  it('should skip agents already running', async () => {
    expect(await isDue({ ...baseAgent, currentAgentId: 'agent-123' })).toBe(false);
  });
});

describe('Feature Agent lifecycle', () => {
  const agent = {
    id: 'fa-lifecycle',
    name: 'Example Feature',
    appId: 'app-example',
    status: 'active',
    currentAgentId: null,
    git: { branchName: 'feature-agent/example', baseBranch: 'main' }
  };
  const repoPath = join(tempRoot, 'example-repo');
  const worktree = join(tempRoot, 'cos', 'feature-agents', agent.id, 'worktree');
  const liveRun = { id: 'agent-lifecycle', taskId: 'queued-lifecycle', status: 'running', metadata: { featureAgentId: agent.id, featureAgentRun: true } };

  beforeAll(async () => {
    mkdirSync(repoPath);
    await execGit(['init', '--initial-branch=main'], repoPath);
  });

  beforeEach(() => {
    vi.resetAllMocks();
    seedAgent(agent);
    getAgentRecord.mockResolvedValue(null);
    getAgents.mockResolvedValue([]);
    deleteTask.mockResolvedValue({ success: true });
    removePersistentWorktree.mockResolvedValue(undefined);
    getAppById.mockResolvedValue({ repoPath });
  });

  it('starts a new scheduled agent and wakes normal admission after saving it', async () => {
    const wake = vi.fn(() => getDueFeatureAgents());
    cosEvents.once('cos:dequeue-requested', wake);
    try {
      const created = await createFeatureAgent({
        appId: agent.appId, name: 'New Feature', autonomyLevel: 'assistant', startOnCreate: true,
        schedule: { mode: 'interval', intervalMs: 3600000 }
      });
      expect(created.status).toBe('active');
      expect(created).not.toHaveProperty('startOnCreate');
      expect(created.git).toBeUndefined();
      expect(wake).toHaveBeenCalledTimes(1);
      expect(await wake.mock.results[0].value).toContainEqual(created);
      expect(addTask).not.toHaveBeenCalled();
    } finally {
      cosEvents.off('cos:dequeue-requested', wake);
    }
  });

  it('admits the first run exactly once through CoS after capacity is available', async () => {
    seedAgent({ ...agent, status: 'paused' });
    const created = await createFeatureAgent({
      appId: agent.appId, name: 'New Feature', autonomyLevel: 'assistant', startOnCreate: true
    });
    const emitSpawn = vi.fn();
    const trackSpawn = vi.fn();
    const admission = {
      spawnedCount: () => 0, hasPendingUserTasks: false, cosAutonomyMode: 'execute', autonomousSlotCeiling: 1
    };
    const hooks = { canSpawn: () => true, emitSpawn, trackSpawn };
    addTask.mockImplementation(async task => task);
    await admitFeatureAgentTasks({ ...admission, autonomousSlotCeiling: 0 }, hooks);
    await admitFeatureAgentTasks({ ...admission, cosAutonomyMode: 'observe' }, hooks);
    expect(emitSpawn).not.toHaveBeenCalled();
    await admitFeatureAgentTasks(admission, hooks);
    await admitFeatureAgentTasks(admission, hooks);
    expect(emitSpawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      metadata: expect.objectContaining({ featureAgentId: created.id })
    }));
    expect(await getFeatureAgent(created.id)).toMatchObject({ currentAgentId: emitSpawn.mock.calls[0][0].id });
  });

  it('wakes admission when Start activates an existing draft', async () => {
    seedAgent({ ...agent, status: 'draft' });
    const wake = vi.fn();
    cosEvents.once('cos:dequeue-requested', wake);
    try {
      await expect(activateFeatureAgent(agent.id)).resolves.toMatchObject({ status: 'active' });
      expect(wake).toHaveBeenCalledOnce();
    } finally {
      cosEvents.off('cos:dequeue-requested', wake);
    }
  });

  it.each([['standby', true], ['assistant', false]])('preserves draft for %s with startOnCreate=%s', async (autonomyLevel, startOnCreate) => {
    const created = await createFeatureAgent({ name: 'Draft Feature', appId: agent.appId, autonomyLevel, startOnCreate });
    expect(created.status).toBe('draft');
  });

  it.each([
    ['missing app', null],
    ['missing checkout', { repoPath: join(tempRoot, 'missing-repo') }],
    ['non-Git directory', { repoPath: tempRoot }],
  ])('keeps the draft and returns an actionable start error for a %s', async (_reason, app) => {
    getAppById.mockResolvedValue(app);
    const created = await createFeatureAgent({ name: 'New Feature', appId: agent.appId, startOnCreate: true });
    expect(created.status).toBe('draft');
    expect(created.startError).toMatch(/Configure it in Apps/);
    expect(await getFeatureAgent(created.id)).not.toHaveProperty('startError');
  });

  it.each([
    [{ defaultUseWorktree: true, defaultOpenPR: true, defaultPrCompletion: 'draft' }, true, 'draft'],
    [{ defaultUseWorktree: true, defaultOpenPR: false }, false, 'review-then-merge'],
    [{ defaultOpenPR: true, defaultUseWorktree: false, defaultPrCompletion: 'merge-on-green' }, true, 'merge-on-green'],
  ])('pins app workflow %j onto the ordinary task and leaves the legacy checkout intact', async (settings, openPR, prCompletion) => {
    mkdirSync(worktree, { recursive: true });
    getAppById.mockResolvedValue({ id: agent.appId, repoPath, ...settings });
    addTask.mockImplementation(async task => task);
    const result = await queueFeatureAgentTask(generateTaskFromFeatureAgent(agent));
    expect(result.task.metadata).toMatchObject({ featureAgentWorkspace: 'task', useWorktree: true, openPR, prCompletion });
    expect(result.task.metadata).not.toHaveProperty('existingBranch');
    expect(permitsNoChangeCompletion(result.task)).toBe(true);
    expect(permitsNoChangeCompletion({ metadata: { noChangeSuccess: true, featureAgentRun: true } })).toBe(false);
    expect(existsSync(worktree)).toBe(true);
    expect((await getFeatureAgent(agent.id)).git).toEqual(agent.git);
    rmSync(worktree, { recursive: true, force: true });
  });

  it('does not silently turn a shared-checkout app into a direct-merge feature run', async () => {
    getAppById.mockResolvedValue({ repoPath, defaultUseWorktree: false, defaultOpenPR: false });
    expect(await queueFeatureAgentTask(generateTaskFromFeatureAgent(agent)))
      .toMatchObject({ reason: expect.stringMatching(/Enable the worktree default/) });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('leaves workflow directives to the normal agent prompt for a new run on a legacy profile', async () => {
    const legacy = { ...agent, description: 'Keep the renderer reliable', goals: ['Fast preview'] };
    const prompt = await buildFeatureAgentPrompt(legacy, { taskWorkspace: true });
    expect(prompt).toContain('Keep the renderer reliable');
    expect(prompt).toContain('Fast preview');
    expect(prompt).toContain('standard completion workflow');
    expect(prompt).not.toContain(legacy.git.branchName);
    expect(prompt).not.toContain('gh pr create');
    expect(await buildFeatureAgentPrompt(legacy)).toContain(legacy.git.branchName);
  });

  it.each([
    ['backend-only work', /backend-only changes.*affected API, CLI, or other public entry point.*Browser verification is optional/],
    ['UI work with browser tests and no MCP', /UI changes.*Playwright MCP or the repository's browser tests.*provide evidence without MCP/],
    ['UI work with neither browser option', /neither browser option is available.*run focused checks.*report what remains visually unverified/],
  ])('provides verification guidance for %s', async (_scenario, guidance) => {
    const prompt = await buildFeatureAgentPrompt(agent, { taskWorkspace: true });
    expect(prompt).toContain('Verify the changed behavior at its public entry point');
    expect(prompt).toMatch(guidance);
    expect(prompt).not.toContain('Use the Playwright MCP to visually verify your changes');
    expect(prompt).not.toContain('check Playwright URLs');
  });

  it.each(['draft', 'active', 'error'])('resumes only paused agents, preserving %s', async (status) => {
    seedAgent({ ...agent, status });
    expect(await resumeFeatureAgent(agent.id)).toMatchObject({ status });
    expect(await getFeatureAgent(agent.id)).toMatchObject({ status });
  });

  it('persists and announces a paused agent resuming', async () => {
    seedAgent({ ...agent, status: 'paused' });
    const event = new Promise(resolve => cosEvents.once('feature-agent:status', resolve));
    await expect(resumeFeatureAgent(agent.id)).resolves.toMatchObject({ status: 'active' });
    await expect(event).resolves.toEqual({ id: agent.id, status: 'active', name: agent.name });
    await expect(getFeatureAgent(agent.id)).resolves.toMatchObject({ status: 'active' });
  });

  it('emits the persisted configuration update', async () => {
    const event = new Promise(resolve => cosEvents.once('feature-agent:status', resolve));
    await updateFeatureAgent(agent.id, { name: 'Renamed Feature', git: { autoPR: false } });
    await expect(event).resolves.toEqual({ id: agent.id, status: 'active', name: 'Renamed Feature' });
    await expect(getFeatureAgent(agent.id)).resolves.toMatchObject({
      name: 'Renamed Feature', git: { ...agent.git, autoPR: false }
    });
  });

  it('replaces execution options on update so a cleared choice does not survive', async () => {
    seedAgent({ ...agent, executionOptions: { serviceTier: 'fast' } });
    await updateFeatureAgent(agent.id, { executionOptions: {} });
    await expect(getFeatureAgent(agent.id)).resolves.toHaveProperty('executionOptions', {});
  });

  it('kills a live run before stopping and ignores its delayed completion', async () => {
    seedAgent({ ...agent, currentAgentId: liveRun.id, runCount: 0 });
    getAgentRecord.mockResolvedValue(liveRun);
    killAgent.mockImplementation(async () => {
      await expect(getFeatureAgent(agent.id)).resolves.toMatchObject({ status: 'active', currentAgentId: liveRun.id });
      cosEvents.emit('agent:completed', { ...liveRun, result: { success: false } });
    });

    await expect(stopFeatureAgent(agent.id)).resolves.toMatchObject({ status: 'draft', currentAgentId: null });
    expect(killAgent).toHaveBeenCalledWith(liveRun.id);
    expect(deleteTask).toHaveBeenCalledWith(liveRun.taskId, 'internal');
    // Taking the same write lock settles the completion queued by killAgent.
    await updateFeatureAgent(agent.id, { name: agent.name });
    await expect(getFeatureAgent(agent.id)).resolves.toMatchObject({ status: 'draft', currentAgentId: null, runCount: 0 });
    await expect(getFeatureAgentRuns(agent.id)).resolves.toEqual([]);
  });

  it('refuses a traversal id instead of reading run files outside the agent store', async () => {
    // A run-history file planted beside, not inside, the feature-agent store.
    const escapeRuns = join(tempRoot, 'cos', 'escape', 'runs');
    mkdirSync(escapeRuns, { recursive: true });
    writeFileSync(join(escapeRuns, 'run-x.json'), JSON.stringify({ id: 'run-x', status: 'completed' }));
    await expect(getFeatureAgentRuns('../escape')).rejects.toThrow(RangeError);
    await expect(getFeatureAgentRuns('../..')).rejects.toThrow(RangeError);
  });

  it('cancels a queued run before resetting its state and refuses a stale dispatch', async () => {
    const task = generateTaskFromFeatureAgent(agent);
    addTask.mockResolvedValue(task);
    await queueFeatureAgentTask(task);
    deleteTask.mockImplementation(async () => {
      await expect(getFeatureAgent(agent.id)).resolves.toMatchObject({ currentAgentId: task.id });
      return { success: true };
    });

    await stopFeatureAgent(agent.id);
    const spawn = vi.fn();
    await expect(withFeatureAgentDispatch(task, spawn)).resolves.toBeNull();
    expect(spawn).not.toHaveBeenCalled();
    expect(deleteTask).toHaveBeenCalledWith(task.id, 'internal');
    expect(killAgent).not.toHaveBeenCalled();
  });

  it('waits for a task already dispatching, then kills its live owner before deleting the worktree', async () => {
    mkdirSync(worktree, { recursive: true });
    seedAgent({ ...agent, currentAgentId: liveRun.taskId });
    const dispatchStarted = Promise.withResolvers();
    const processStarted = Promise.withResolvers();
    const dispatch = withFeatureAgentDispatch({
      id: liveRun.taskId, metadata: liveRun.metadata
    }, async () => {
      dispatchStarted.resolve();
      await processStarted.promise;
      getAgents.mockResolvedValue([liveRun]);
    });
    await dispatchStarted.promise;
    const deleting = deleteFeatureAgent(agent.id);
    processStarted.resolve();
    await dispatch;
    await expect(deleting).resolves.toBe(true);

    expect(killAgent).toHaveBeenCalledWith(liveRun.id);
    expect(removePersistentWorktree).toHaveBeenCalledWith(agent.id, join(tempRoot, 'example-repo'), agent.git.branchName);
    expect(killAgent.mock.invocationCallOrder[0]).toBeLessThan(removePersistentWorktree.mock.invocationCallOrder[0]);
    expect(existsSync(worktree)).toBe(false);
    await expect(getFeatureAgent(agent.id)).resolves.toBeNull();
  });

  it('cancels the task when a paused run has already exited', async () => {
    seedAgent({ ...agent, currentAgentId: liveRun.id });
    getAgentRecord.mockResolvedValue({ ...liveRun, status: 'paused' });
    killAgent.mockRejectedValue(Object.assign(new Error('Agent not found'), { status: 404, code: 'NOT_FOUND' }));

    await expect(stopFeatureAgent(agent.id)).resolves.toMatchObject({ status: 'draft', currentAgentId: null });
    expect(killAgent).toHaveBeenCalledWith(liveRun.id);
    expect(deleteTask).toHaveBeenCalledWith(liveRun.taskId, 'internal');
  });

  it('cancels a queued continuation before deletion', async () => {
    seedAgent({ ...agent, currentAgentId: liveRun.id });
    getAgentRecord.mockResolvedValue({ ...liveRun, status: 'completed', result: { resumed: true, resumedTaskId: 'continuation-task' } });

    await expect(deleteFeatureAgent(agent.id)).resolves.toBe(true);
    expect(deleteTask).toHaveBeenCalledWith('continuation-task', 'internal');
    expect(killAgent).not.toHaveBeenCalled();
  });

  it('keeps the feature agent and worktree when process termination fails', async () => {
    mkdirSync(worktree, { recursive: true });
    seedAgent({ ...agent, currentAgentId: liveRun.id });
    getAgentRecord.mockResolvedValue(liveRun);
    killAgent.mockRejectedValue(new Error('Runner unavailable'));

    await expect(deleteFeatureAgent(agent.id)).rejects.toThrow('Runner unavailable');
    await expect(getFeatureAgent(agent.id)).resolves.toMatchObject({ currentAgentId: liveRun.id });
    expect(removePersistentWorktree).not.toHaveBeenCalled();
    expect(existsSync(worktree)).toBe(true);
  });

  it('treats an already missing queued task as settled', async () => {
    seedAgent({ ...agent, currentAgentId: liveRun.taskId });
    deleteTask.mockResolvedValue({ error: 'Task not found' });
    await expect(stopFeatureAgent(agent.id)).resolves.toMatchObject({ status: 'draft', currentAgentId: null });
  });

  it('bounds live and archived output by both lines and bytes', async () => {
    const agentsDir = join(tempRoot, 'cos', 'agents');
    const liveDir = join(agentsDir, liveRun.id);
    const archiveDate = '2026-01-01';
    const archivedId = 'agent-archived';
    const archiveDir = join(agentsDir, archiveDate, archivedId);
    mkdirSync(liveDir, { recursive: true });
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(join(agentsDir, 'index.json'), JSON.stringify({ [archivedId]: archiveDate }));
    const lines = Array.from({ length: 615 }, (_, i) => `line-${i + 1}`);
    for (const dir of [liveDir, archiveDir]) writeFileSync(join(dir, 'output.txt'), `${lines.join('\n')}\n`);

    for (const agentId of [liveRun.id, archivedId]) {
      seedAgent({ ...agent, currentAgentId: agentId });
      await expect(getFeatureAgentOutput(agent.id)).resolves.toEqual({ agentId, output: lines.slice(-500).join('\n') });
    }

    writeFileSync(join(archiveDir, 'output.txt'), 'a'.repeat(1024 * 1024) + 'end');
    const { output } = await getFeatureAgentOutput(agent.id);
    expect(output).toHaveLength(512 * 1024);
    expect(output.endsWith('end')).toBe(true);
  });

  it('allows updating and pausing Agent B while Agent A blocks in withFeatureAgentDispatch', async () => {
    const agentA = { ...agent, id: 'fa-agent-a', name: 'Agent A', currentAgentId: 'task-agent-a' };
    const agentB = { ...agent, id: 'fa-agent-b', name: 'Agent B', currentAgentId: null };
    seedAgents([agentA, agentB]);

    const dispatchStarted = Promise.withResolvers();
    const releaseDispatch = Promise.withResolvers();
    const dispatch = withFeatureAgentDispatch({
      id: 'task-agent-a',
      metadata: { featureAgentId: agentA.id, featureAgentRun: true }
    }, async () => {
      dispatchStarted.resolve();
      await releaseDispatch.promise;
      return 'spawned-a';
    });

    await dispatchStarted.promise;
    try {
      const updated = await updateFeatureAgent(agentB.id, { name: 'Agent B Updated' });
      expect(updated).toMatchObject({ id: agentB.id, name: 'Agent B Updated' });

      const paused = await pauseFeatureAgent(agentB.id);
      expect(paused).toMatchObject({ id: agentB.id, status: 'paused' });
    } finally {
      releaseDispatch.resolve();
    }

    await expect(dispatch).resolves.toBe('spawned-a');
    expect(_getFeatureAgentLockCountForTests()).toBe(0);
  });

  it('completes acquireBackupSnapshotCut while Agent A blocks in dispatch or worktree removal', async () => {
    const agentA = { ...agent, id: 'fa-backup-a', name: 'Backup Agent A', currentAgentId: 'task-backup-a' };
    seedAgents([agentA]);

    const dispatchStarted = Promise.withResolvers();
    const releaseDispatch = Promise.withResolvers();
    const dispatch = withFeatureAgentDispatch({
      id: 'task-backup-a',
      metadata: { featureAgentId: agentA.id, featureAgentRun: true }
    }, async () => {
      dispatchStarted.resolve();
      await releaseDispatch.promise;
      return 'spawned';
    });

    await dispatchStarted.promise;
    try {
      const releaseCut = await acquireBackupSnapshotCut({ timeoutMs: 2000 });
      releaseCut();
    } finally {
      releaseDispatch.resolve();
    }
    await expect(dispatch).resolves.toBe('spawned');

    const agentAWorktree = join(tempRoot, 'cos', 'feature-agents', agentA.id, 'worktree');
    mkdirSync(agentAWorktree, { recursive: true });
    seedAgents([{ ...agentA, currentAgentId: null }]);

    const removalStarted = Promise.withResolvers();
    const releaseRemoval = Promise.withResolvers();
    removePersistentWorktree.mockImplementationOnce(async () => {
      removalStarted.resolve();
      await releaseRemoval.promise;
    });

    const deleting = deleteFeatureAgent(agentA.id);
    await removalStarted.promise;
    try {
      const releaseCut = await acquireBackupSnapshotCut({ timeoutMs: 2000 });
      releaseCut();
    } finally {
      releaseRemoval.resolve();
    }
    await expect(deleting).resolves.toBe(true);
    expect(_getFeatureAgentLockCountForTests()).toBe(0);
  });

  it('deletes idle per-agent lock entries after concurrent operations finish or fail', async () => {
    const agentA = { ...agent, id: 'fa-lock-a', name: 'Lock Agent A', currentAgentId: null };
    const agentB = { ...agent, id: 'fa-lock-b', name: 'Lock Agent B', currentAgentId: 'live-lock-b' };
    seedAgents([agentA, agentB]);
    getAgentRecord.mockResolvedValue({ ...liveRun, id: 'live-lock-b', metadata: { featureAgentId: agentB.id, featureAgentRun: true } });
    killAgent.mockRejectedValueOnce(new Error('Runner unavailable'));

    const results = await Promise.allSettled([
      updateFeatureAgent(agentA.id, { name: 'Lock Agent A 1' }),
      pauseFeatureAgent(agentA.id),
      resumeFeatureAgent(agentA.id),
      deleteFeatureAgent(agentB.id)
    ]);

    expect(results[0].status).toBe('fulfilled');
    expect(results[1].status).toBe('fulfilled');
    expect(results[2].status).toBe('fulfilled');
    expect(results[3].status).toBe('rejected');
    expect(_getFeatureAgentLockCountForTests()).toBe(0);
  });
});

describe('Feature Agent Task Generation', () => {
  const agent = {
    id: 'fa-abc123',
    name: 'UI Agent',
    description: 'Polish UI',
    priority: 'HIGH',
    appId: 'app-001',
    providerId: 'prov-1',
    model: 'opus',
    effort: 'high'
  };

  it('should generate task with correct metadata', () => {
    const task = generateTaskFromFeatureAgent(agent);
    expect(task.metadata.featureAgentId).toBe('fa-abc123');
    expect(task.metadata.featureAgentRun).toBe(true);
    expect(task.metadata.app).toBe('app-001');
    expect(task.metadata.effort).toBe('high');
  });

  it('should forward execution options only when the agent has some', () => {
    const executionOptions = { serviceTier: 'fast' };
    expect(generateTaskFromFeatureAgent({ ...agent, executionOptions }).metadata.executionOptions).toEqual(executionOptions);
    expect(generateTaskFromFeatureAgent({ ...agent, executionOptions: {} }).metadata.executionOptions).toBeUndefined();
    expect(generateTaskFromFeatureAgent(agent).metadata.executionOptions).toBeUndefined();
  });

  it('should use agent priority', () => {
    const task = generateTaskFromFeatureAgent(agent);
    expect(task.priority).toBe('HIGH');
  });

  it('should default to MEDIUM priority', () => {
    const task = generateTaskFromFeatureAgent({ ...agent, priority: undefined });
    expect(task.priority).toBe('MEDIUM');
  });

  it('should be an internal pending task', () => {
    const task = generateTaskFromFeatureAgent(agent);
    expect(isInternalTaskId(task.id)).toBe(true);
    expect(task.taskType).toBe('internal');
    expect(task.status).toBe('pending');
    expect(task.approvalRequired).toBe(false);
  });

  it('should include feature agent description', () => {
    const task = generateTaskFromFeatureAgent(agent);
    expect(task.description).toContain('UI Agent');
    expect(task.description).toContain('Polish UI');
  });
});
