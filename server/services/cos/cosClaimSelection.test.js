import { describe, expect, it, vi, beforeEach } from 'vitest';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

const store = {
  state: null,
  task: null,
  lockHeld: false,
  lockAcquisitions: 0,
  lockEvents: [],
  lockChain: Promise.resolve(),
};

vi.mock('./cosState.js', () => ({
  withStateLock: vi.fn(async (fn, operation) => {
    const run = async () => {
      store.lockAcquisitions += 1;
      store.lockHeld = true;
      store.lockEvents.push(`lock:enter:${operation}`);
      try {
        return await fn();
      } finally {
        store.lockHeld = false;
        store.lockEvents.push(`lock:exit:${operation}`);
      }
    };
    const next = store.lockChain.then(run, run);
    store.lockChain = next.catch(() => {});
    return next;
  }),
  loadState: vi.fn(async () => structuredClone(store.state)),
  saveState: vi.fn(async next => {
    store.lockEvents.push(`saveState:lockHeld=${store.lockHeld}`);
    store.state = structuredClone(next);
  }),
}));

const getTaskById = vi.fn();
vi.mock('./cosTaskStore.js', () => ({ getTaskById }));

const getAppDataForTask = vi.fn();
vi.mock('../agent/agentAppWorkspace.js', () => ({ getAppDataForTask }));

const resolveAppForgeTarget = vi.fn();
vi.mock('../../lib/workTracker.js', () => ({ resolveAppForgeTarget }));

const getInstanceId = vi.fn();
vi.mock('../instanceIdentity.js', () => ({ getInstanceId }));

const emitEvent = vi.fn((event) => {
  store.lockEvents.push(`emit:${event}:lockHeld=${store.lockHeld}`);
});
vi.mock('./cosEvents.js', () => ({ cosEvents: { emit: emitEvent } }));

const { recordClaimSelection, claimSelectionIssues } = await import('./cosClaimSelection.js');
const { withStateLock, saveState } = await import('./cosState.js');

const REPO = '/repos/example-app';
const STARTED_AT = '2026-12-30T10:00:00.000Z';
const INSTANCE_ID = 'inst-test-01';

const makeAgent = (overrides = {}) => ({
  id: 'agent-1',
  taskId: 'task-1',
  status: 'running',
  startedAt: STARTED_AT,
  metadata: {
    configClaimFlow: true,
    claimPicksOwnBranch: true,
    isWorktree: false,
    workspacePath: REPO,
    sourceWorkspace: REPO,
    instanceId: INSTANCE_ID,
    ...overrides.metadata,
  },
  ...overrides,
  ...(overrides.metadata ? {
    metadata: {
      configClaimFlow: true,
      claimPicksOwnBranch: true,
      isWorktree: false,
      workspacePath: REPO,
      sourceWorkspace: REPO,
      instanceId: INSTANCE_ID,
      ...overrides.metadata,
    },
  } : {}),
});

const makeTask = (overrides = {}) => ({
  id: 'task-1',
  metadata: {
    claimFlow: true,
    app: 'example-app',
    ...overrides.metadata,
  },
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  store.lockHeld = false;
  store.lockAcquisitions = 0;
  store.lockEvents = [];
  store.lockChain = Promise.resolve();
  store.state = {
    agents: {
      'agent-1': makeAgent(),
    },
  };
  store.task = makeTask();
  getTaskById.mockImplementation(async () => (store.task ? structuredClone(store.task) : null));
  getAppDataForTask.mockResolvedValue({ id: 'example-app', repoPath: REPO, workTracker: 'auto' });
  resolveAppForgeTarget.mockResolvedValue({
    tracker: 'github',
    target: { forge: 'github', webHost: 'github.com', fullName: 'acme/widget' },
  });
  getInstanceId.mockResolvedValue(INSTANCE_ID);
});

describe('recordClaimSelection', () => {
  it('runs read-only lookups outside withStateLock and emits agent:updated after lock release', async () => {
    const forgeGate = deferred();
    const lockDuringLookups = [];

    getTaskById.mockImplementation(async () => {
      lockDuringLookups.push({ step: 'getTaskById', lockHeld: store.lockHeld, acquisitions: store.lockAcquisitions });
      return makeTask();
    });
    getAppDataForTask.mockImplementation(async () => {
      lockDuringLookups.push({ step: 'getAppDataForTask', lockHeld: store.lockHeld, acquisitions: store.lockAcquisitions });
      return { id: 'example-app', repoPath: REPO, workTracker: 'auto' };
    });
    resolveAppForgeTarget.mockImplementation(async () => {
      lockDuringLookups.push({ step: 'resolveAppForgeTarget', lockHeld: store.lockHeld, acquisitions: store.lockAcquisitions });
      return forgeGate.promise;
    });
    getInstanceId.mockImplementation(async () => {
      lockDuringLookups.push({ step: 'getInstanceId', lockHeld: store.lockHeld, acquisitions: store.lockAcquisitions });
      return INSTANCE_ID;
    });

    const pending = recordClaimSelection({ agentId: 'agent-1', issueNumber: 42 });

    // Wait until resolveAppForgeTarget is in flight
    await vi.waitFor(() => expect(resolveAppForgeTarget).toHaveBeenCalledTimes(1));

    // Lock has not been acquired yet during pre-lock I/O
    expect(store.lockAcquisitions).toBe(0);
    expect(store.lockHeld).toBe(false);

    forgeGate.resolve({
      tracker: 'github',
      target: { forge: 'github', webHost: 'github.com', fullName: 'acme/widget' },
    });

    const result = await pending;
    expect(result).toEqual({ recorded: true, issues: [42] });
    expect(lockDuringLookups).toEqual([
      { step: 'getTaskById', lockHeld: false, acquisitions: 0 },
      { step: 'getAppDataForTask', lockHeld: false, acquisitions: 0 },
      { step: 'resolveAppForgeTarget', lockHeld: false, acquisitions: 0 },
      { step: 'getInstanceId', lockHeld: false, acquisitions: 0 },
      { step: 'getTaskById', lockHeld: true, acquisitions: 1 },
    ]);
    expect(withStateLock).toHaveBeenCalledTimes(1);
    expect(store.lockEvents).toEqual([
      'lock:enter:recordClaimSelection',
      'saveState:lockHeld=true',
      'lock:exit:recordClaimSelection',
      'emit:agent:updated:lockHeld=false',
    ]);
    expect(emitEvent).toHaveBeenCalledWith('agent:updated', expect.objectContaining({
      id: 'agent-1',
      metadata: expect.objectContaining({
        claimSelection: expect.objectContaining({
          version: 1,
          agentId: 'agent-1',
          taskId: 'task-1',
          issues: [42],
          repository: 'github.com/acme/widget',
        }),
      }),
    }));
  });

  it('refuses without acquiring the lock when pre-lock checks fail and preserves refusal ordering', async () => {
    // Unverified picker takes precedence over invalid issueNumber
    store.state.agents['agent-1'].status = 'completed';
    expect(await recordClaimSelection({ agentId: 'agent-1', issueNumber: 0 }))
      .toEqual({ recorded: false, reason: 'picker-run-unverified' });
    expect(withStateLock).not.toHaveBeenCalled();

    // Invalid issueNumber takes precedence over picker-already-claimed
    store.state.agents['agent-1'] = makeAgent({ metadata: { claimBranches: ['claim/issue-1'] } });
    expect(await recordClaimSelection({ agentId: 'agent-1', issueNumber: -5 }))
      .toEqual({ recorded: false, reason: 'issue-number-invalid' });
    expect(withStateLock).not.toHaveBeenCalled();

    // Already-claimed takes precedence over task lookup
    expect(await recordClaimSelection({ agentId: 'agent-1', issueNumber: 12 }))
      .toEqual({ recorded: false, reason: 'picker-already-claimed' });
    expect(getTaskById).not.toHaveBeenCalled();
    expect(withStateLock).not.toHaveBeenCalled();

    // Task binding failure
    store.state.agents['agent-1'] = makeAgent();
    getTaskById.mockResolvedValueOnce({ id: 'task-1', metadata: { claimFlow: true, claimTarget: '#9' } });
    expect(await recordClaimSelection({ agentId: 'agent-1', issueNumber: 12 }))
      .toEqual({ recorded: false, reason: 'task-binding-unverified' });
    expect(withStateLock).not.toHaveBeenCalled();

    // Repository binding failure
    getAppDataForTask.mockResolvedValueOnce({ id: 'example-app', repoPath: '/repos/other-app' });
    expect(await recordClaimSelection({ agentId: 'agent-1', issueNumber: 12 }))
      .toEqual({ recorded: false, reason: 'repository-binding-unverified' });
    expect(withStateLock).not.toHaveBeenCalled();

    // Unsupported tracker failure
    resolveAppForgeTarget.mockResolvedValueOnce({ tracker: 'plan', target: null });
    expect(await recordClaimSelection({ agentId: 'agent-1', issueNumber: 12 }))
      .toEqual({ recorded: false, reason: 'tracker-unsupported' });
    expect(withStateLock).not.toHaveBeenCalled();

    // Instance binding failure
    getInstanceId.mockResolvedValueOnce('other-instance');
    expect(await recordClaimSelection({ agentId: 'agent-1', issueNumber: 12 }))
      .toEqual({ recorded: false, reason: 'instance-binding-unverified' });
    expect(withStateLock).not.toHaveBeenCalled();
    expect(saveState).not.toHaveBeenCalled();
    expect(emitEvent).not.toHaveBeenCalled();
  });

  it('refuses in-lock without mutating state when agent stops or changes bindings during pre-lock I/O', async () => {
    const cases = [
      {
        name: 'agent stopped',
        mutate: agent => { agent.status = 'completed'; },
        reason: 'picker-run-unverified',
      },
      {
        name: 'agent claimed a branch',
        mutate: agent => { agent.metadata.claimBranches = ['claim/issue-7']; },
        reason: 'picker-already-claimed',
      },
      {
        name: 'agent taskId changed',
        mutate: agent => { agent.taskId = 'task-2'; },
        reason: 'task-binding-unverified',
      },
      {
        name: 'agent workspacePath changed',
        mutate: agent => { agent.metadata.workspacePath = '/repos/mutated'; },
        reason: 'repository-binding-unverified',
      },
      {
        name: 'agent sourceWorkspace changed',
        mutate: agent => { agent.metadata.sourceWorkspace = '/repos/mutated'; },
        reason: 'repository-binding-unverified',
      },
      {
        name: 'agent startedAt changed',
        mutate: agent => { agent.startedAt = '2026-12-30T11:00:00.000Z'; },
        reason: 'instance-binding-unverified',
      },
      {
        name: 'agent instanceId changed',
        mutate: agent => { agent.metadata.instanceId = 'inst-other'; },
        reason: 'instance-binding-unverified',
      },
    ];

    for (const testCase of cases) {
      vi.clearAllMocks();
      store.state = { agents: { 'agent-1': makeAgent() } };
      resolveAppForgeTarget.mockImplementationOnce(async () => {
        testCase.mutate(store.state.agents['agent-1']);
        return {
          tracker: 'github',
          target: { forge: 'github', webHost: 'github.com', fullName: 'acme/widget' },
        };
      });

      const result = await recordClaimSelection({ agentId: 'agent-1', issueNumber: 15 });
      expect(result, testCase.name).toEqual({ recorded: false, reason: testCase.reason });
      expect(saveState, testCase.name).not.toHaveBeenCalled();
      expect(emitEvent, testCase.name).not.toHaveBeenCalled();
    }
  });

  it('refuses in-lock without mutating state when a concurrent task update changes claimTarget, contract, or app during deferred pre-lock I/O', async () => {
    const cases = [
      {
        name: 'task gained claimTarget',
        mutateTask: task => { task.metadata.claimTarget = '#9'; },
        reason: 'task-binding-unverified',
      },
      {
        name: 'task lost claimFlow contract',
        mutateTask: task => {
          task.metadata.claimFlow = false;
          delete task.metadata.analysisType;
          delete task.metadata.taskAnalysisType;
        },
        reason: 'task-binding-unverified',
      },
      {
        name: 'task switched app',
        mutateTask: task => { task.metadata.app = 'other-app'; },
        reason: 'repository-binding-unverified',
      },
      {
        name: 'task cleared app',
        mutateTask: task => { delete task.metadata.app; },
        reason: 'repository-binding-unverified',
      },
      {
        name: 'task was removed',
        mutateTask: () => { store.task = null; },
        reason: 'task-binding-unverified',
      },
    ];

    for (const testCase of cases) {
      vi.clearAllMocks();
      store.lockHeld = false;
      store.lockAcquisitions = 0;
      store.lockEvents = [];
      store.lockChain = Promise.resolve();
      store.state = { agents: { 'agent-1': makeAgent() } };
      store.task = makeTask();

      const forgeGate = deferred();
      resolveAppForgeTarget.mockImplementationOnce(() => forgeGate.promise);

      const pending = recordClaimSelection({ agentId: 'agent-1', issueNumber: 27 });

      // Wait until the slow pre-lock forge lookup is suspended outside withStateLock
      await vi.waitFor(() => expect(resolveAppForgeTarget).toHaveBeenCalledTimes(1));
      expect(store.lockAcquisitions, testCase.name).toBe(0);
      expect(store.lockHeld, testCase.name).toBe(false);

      // Simulate cosTaskStore.updateTask mutating the task under the same withStateLock
      // while leaving the agent record (taskId, status, workspace, instanceId) untouched.
      await withStateLock(async () => {
        testCase.mutateTask(store.task);
      }, 'updateTask');
      expect(store.lockAcquisitions, testCase.name).toBe(1);

      forgeGate.resolve({
        tracker: 'github',
        target: { forge: 'github', webHost: 'github.com', fullName: 'acme/widget' },
      });

      const result = await pending;
      expect(result, testCase.name).toEqual({ recorded: false, reason: testCase.reason });
      expect(saveState, testCase.name).not.toHaveBeenCalled();
      expect(emitEvent, testCase.name).not.toHaveBeenCalled();
      expect(store.state.agents['agent-1'].metadata.claimSelection, testCase.name).toBeUndefined();
      // Expensive lookups stay outside the lock (called once each pre-lock);
      // only the cheap task-store lookup runs again under lock.
      expect(getAppDataForTask, testCase.name).toHaveBeenCalledTimes(1);
      expect(resolveAppForgeTarget, testCase.name).toHaveBeenCalledTimes(1);
      expect(getInstanceId, testCase.name).toHaveBeenCalledTimes(1);
      expect(getTaskById, testCase.name).toHaveBeenCalledTimes(2);
    }
  });

  it('merges concurrent claim selections using fresh in-lock state and enforces the 50-issue limit', async () => {
    const existingSelection = {
      version: 1,
      agentId: 'agent-1',
      taskId: 'task-1',
      startedAt: STARTED_AT,
      instanceId: INSTANCE_ID,
      repoPath: REPO,
      tracker: 'github',
      repository: 'github.com/acme/widget',
      issues: [10],
      recordedAt: STARTED_AT,
    };

    // Simulate another selection landing while pre-lock I/O runs
    resolveAppForgeTarget.mockImplementationOnce(async () => {
      store.state.agents['agent-1'].metadata.claimSelection = existingSelection;
      return {
        tracker: 'github',
        target: { forge: 'github', webHost: 'github.com', fullName: 'acme/widget' },
      };
    });

    const result = await recordClaimSelection({ agentId: 'agent-1', issueNumber: 20 });
    expect(result).toEqual({ recorded: true, issues: [10, 20] });
    expect(claimSelectionIssues(store.state.agents['agent-1'], makeTask(), {
      repoPath: REPO,
      tracker: 'github',
      target: { webHost: 'github.com', fullName: 'acme/widget' },
      instanceId: INSTANCE_ID,
    })).toEqual([10, 20]);

    // Exceeding 50 distinct issues refuses inside lock without saving
    store.state.agents['agent-1'].metadata.claimSelection.issues = Array.from({ length: 50 }, (_, i) => i + 1);
    saveState.mockClear();
    emitEvent.mockClear();
    expect(await recordClaimSelection({ agentId: 'agent-1', issueNumber: 51 }))
      .toEqual({ recorded: false, reason: 'selection-limit' });
    expect(saveState).not.toHaveBeenCalled();
    expect(emitEvent).not.toHaveBeenCalled();
  });
});
