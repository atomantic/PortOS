/**
 * The CoS spawn engine (`dequeueNextTask`) and the explicit evaluation pass
 * (`evaluateTasks`) that delegates to it (#23955) share the same task and
 * capacity fixtures. The tests observe task:ready dispatch, merge-sweep calls,
 * decision records and real tasks:changed wakes.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: null,
  daemonRunning: true,
  onDemand: [],
  userPending: [],
  autoApproved: [],
  drainCalls: 0,
  task: null,
  resolution: { ok: true, provider: { id: 'cloud-cli', type: 'cli' } },
  localCapacityError: null,
  localEndpoint: null,
  userBlocked: [],
  sweep: vi.fn(async () => ({ merged: 0, escalated: 0, timedOut: 0 })),
  retryInvestigation: vi.fn(async () => {}),
  finishFollowUpSource: vi.fn(async () => {}),
  recordDecision: vi.fn(async () => {}),
  queueImprovements: vi.fn(async () => {}),
  runnerReachable: true,
  nativeLane: { limit: Infinity, nativeAppIds: new Set() },
}));

vi.mock('./cosState.js', async (importActual) => ({
  ...(await importActual()),
  isDaemonRunning: () => mocks.daemonRunning,
  ensureDirectories: async () => {},
  loadState: async () => structuredClone(mocks.state),
  saveState: async () => {},
  withStateLock: async (fn) => fn(),
}));
vi.mock('./cosTaskStore.js', async (importActual) => ({
  ...(await importActual()),
  getTaskById: async () => mocks.task,
  getUserTasks: async () => ({ exists: true, grouped: { pending: mocks.userPending } }),
  getAllTasks: async () => ({
    user: { exists: true, grouped: { pending: [...mocks.userPending], blocked: [...mocks.userBlocked] } },
    cos: { exists: true, autoApproved: mocks.autoApproved, grouped: { pending: mocks.autoApproved, blocked: [] } },
  }),
  // The cooldown sweep's revive: move the row from blocked to pending.
  updateTask: async (id, patch) => {
    const task = mocks.userBlocked.find(t => t.id === id);
    mocks.userBlocked = mocks.userBlocked.filter(t => t.id !== id);
    const revived = { ...task, status: patch.status };
    mocks.userPending = [...mocks.userPending, revived];
    return revived;
  },
  reconcileLegacyForgeMaintenanceTasks: async () => ({ recovered: 0, retired: 0 }),
  getCosTasks: async () => ({
    exists: true,
    autoApproved: mocks.autoApproved,
    awaitingApproval: [],
    grouped: { pending: mocks.autoApproved, blocked: [] },
  }),
}));
// Mirrors the shared drain's contract with its caller: stop at exhausted
// capacity, skip a denied task, emit an admitted one.
vi.mock('../onDemandDrain.js', () => ({
  drainOnDemandRequests: async (_ctx, deps) => {
    mocks.drainCalls += 1;
    for (const task of mocks.onDemand) {
      if (deps.capacityExhausted()) break;
      if (!deps.canSpawn(task)) continue;
      deps.emitSpawn(task);
    }
    return { schedule: { tasks: { enabled: { enabled: true } } } };
  },
}));
vi.mock('../domainUsage.js', async (importActual) => ({
  ...(await importActual()),
  getDomainBudgetStatus: async () => ({ exceeded: null, budget: {}, usage: {} }),
}));
vi.mock('../decisionLog.js', async original => ({
  ...await original(), recordDecision: mocks.recordDecision,
}));
vi.mock('./cosImprovementTasks.js', async original => ({
  ...await original(), queueEligibleImprovementTasks: mocks.queueImprovements,
}));
vi.mock('./cosRunnerClient.js', async original => ({
  ...await original(), isRunnerReachable: async () => mocks.runnerReachable,
}));
vi.mock('../instanceIdentity.js', async (importActual) => ({
  ...(await importActual()),
  ensureInstanceId: async () => 'instance-a',
}));
vi.mock('../appActivity.js', async (importActual) => ({
  ...(await importActual()),
  isAppOnCooldown: async () => false,
}));
vi.mock('../featureAgents.js', async (importActual) => ({
  ...(await importActual()),
  getDueFeatureAgents: async () => [],
}));
vi.mock('../agent/agentProviderResolution.js', () => ({
  resolveAgentProviderAndModel: vi.fn(async () => mocks.resolution),
}));
vi.mock('./cosLocalEndpointSlots.js', async (importActual) => ({
  ...(await importActual()),
  buildLocalEndpointSlotContext: async () => ({
    endpointForAgent: () => mocks.localEndpoint,
    resolveLocalEndpoint: () => mocks.localEndpoint,
    limit: 1,
  }),
  localEndpointCapacityError: vi.fn(async () => mocks.localCapacityError),
}));

vi.mock('./cosNativeClaimAdmission.js', async original => ({
  ...await original(), loadNativeClaimLane: async () => mocks.nativeLane,
}));
vi.mock('../mergeQueue.js', async original => ({ ...await original(), sweepPendingMergePrs: mocks.sweep }));
vi.mock('../investigationRetry.js', async original => ({ ...await original(), retryTasksResolvedByInvestigation: mocks.retryInvestigation }));
vi.mock('../agent/agentReleasedCompletion.js', () => ({ finishFollowUpSource: mocks.finishFollowUpSource }));
vi.mock('../investigationDependencyWait.js', () => ({
  bindInvestigationDependencyEvents: vi.fn(),
  reconcileInvestigationDependencies: vi.fn(async () => {}),
}));

const { evaluateTasks } = await import('./cosTaskGenerator.js');
const { maintenance } = await import('../../lib/maintenanceAdmission.js');
const { dequeueNextTask, forceSpawnTask, init } = await import('./cos.js');
const { cosEvents } = await import('./cosEvents.js');
const { setUseRunner, useRunner } = await import('../agent/agentState.js');
const { acquireCosGlobalSlot, __resetCosAdmissionReservations } = await import('./cosAdmissionReservations.js');
const { markHostShuttingDown, resetHostShutdownFlagForTests } = await import('../../lib/hostShutdown.js');

const originalUseRunner = useRunner;
const pendingTask = (id, metadata = {}) => ({
  id, status: 'pending', approvalRequired: false, taskType: 'user', metadata,
});
const readyIds = (emit) => emit.mock.calls.filter(([event]) => event === 'task:ready').map(([, task]) => task.id);

let emit;

beforeEach(() => {
  vi.clearAllMocks();
  setUseRunner(false);
  mocks.daemonRunning = true;
  mocks.drainCalls = 0;
  mocks.onDemand = [];
  mocks.userPending = [];
  mocks.userBlocked = [];
  mocks.autoApproved = [];
  mocks.runnerReachable = true;
  mocks.nativeLane = { limit: Infinity, nativeAppIds: new Set() };
  mocks.task = pendingTask('task-run-now');
  mocks.resolution = { ok: true, provider: { id: 'cloud-cli', type: 'cli' } };
  mocks.localCapacityError = null;
  mocks.localEndpoint = null;
  mocks.state = {
    paused: false,
    agents: {},
    stats: {},
    config: {
      maxConcurrentAgents: 5,
      maxConcurrentAgentsPerProject: 5,
      appReviewCooldownMs: 0,
      idleReviewEnabled: false,
      domainAutonomy: { cos: 'execute' },
    },
  };
  emit = vi.spyOn(cosEvents, 'emit');
});

afterEach(() => {
  __resetCosAdmissionReservations();
  emit.mockRestore();
  setUseRunner(originalUseRunner);
  resetHostShutdownFlagForTests();
});

const decisionTypes = () => mocks.recordDecision.mock.calls.map(([type]) => type);

describe('dequeueNextTask — behavior', () => {
  const run = dequeueNextTask;

  it('admits tiers in precedence order: on-demand, then user, then auto-approved', async () => {
    mocks.onDemand = [pendingTask('od-1')];
    mocks.userPending = [pendingTask('user-1')];
    mocks.autoApproved = [pendingTask('sys-1', { analysisType: 'enabled' })];

    await run();

    expect(readyIds(emit)).toEqual(['od-1', 'user-1', 'sys-1']);
  });

  it('spends one slot budget across tiers, so a lower tier is cut when higher ones fill it', async () => {
    mocks.state.config.maxConcurrentAgents = 2;
    mocks.onDemand = [pendingTask('od-1')];
    mocks.userPending = [pendingTask('user-1'), pendingTask('user-2')];
    mocks.autoApproved = [pendingTask('sys-1', { analysisType: 'enabled' })];

    await run();

    expect(readyIds(emit)).toEqual(['od-1', 'user-1']);
  });

  it('a P0 on-demand request still fires while the daemon is globally paused; every lower tier is withheld', async () => {
    mocks.state.paused = true;
    mocks.onDemand = [pendingTask('od-1')];
    mocks.userPending = [pendingTask('user-1')];
    mocks.autoApproved = [pendingTask('sys-1', { analysisType: 'enabled' })];

    await run();

    expect(readyIds(emit)).toEqual(['od-1']);
  });

  it('short-circuits before any tier runs when running agents saturate the cap', async () => {
    mocks.state.config.maxConcurrentAgents = 1;
    mocks.state.agents = { 'agent-0': { status: 'running', metadata: {} } };
    mocks.onDemand = [pendingTask('od-1')];
    mocks.userPending = [pendingTask('user-1')];

    await run();

    expect(mocks.drainCalls).toBe(0);
    expect(readyIds(emit)).toEqual([]);
  });

  it('short-circuits when the cap is over-saturated (shrunk below current load)', async () => {
    mocks.state.config.maxConcurrentAgents = 1;
    mocks.state.agents = {
      'agent-0': { status: 'running', metadata: {} },
      'agent-1': { status: 'running', metadata: {} },
    };
    mocks.userPending = [pendingTask('user-1')];

    await run();

    expect(mocks.drainCalls).toBe(0);
    expect(readyIds(emit)).toEqual([]);
  });

  it('a persistent-Mind slot reservation fills the cap: no tier drains and nothing is consumed', async () => {
    mocks.state.config.maxConcurrentAgents = 1;
    const held = acquireCosGlobalSlot({ agents: {}, limit: 1, reservationId: 'persistent-mind:turn-1' });
    mocks.onDemand = [pendingTask('od-1')];
    mocks.userPending = [pendingTask('user-1')];
    mocks.autoApproved = [pendingTask('sys-1', { analysisType: 'enabled' })];

    await run();

    expect(mocks.drainCalls).toBe(0);
    expect(readyIds(emit)).toEqual([]);

    held.release();
    await run();
    expect(readyIds(emit)).toEqual(['od-1']);
  });

  it('a reservation shrinks the budget shared by the tiers', async () => {
    mocks.state.config.maxConcurrentAgents = 2;
    const held = acquireCosGlobalSlot({ agents: {}, limit: 2, reservationId: 'persistent-mind:turn-1' });
    mocks.onDemand = [pendingTask('od-1')];
    mocks.userPending = [pendingTask('user-1')];

    await run();

    expect(readyIds(emit)).toEqual(['od-1']);
    held.release();
  });

  const claim = (id, app, metadata) => pendingTask(id, { app, claimFlow: true, ...metadata });
  const githubCiWait = { sourceAgentId: 'agent-1' };
  const openNativeLane = () => {
    mocks.nativeLane = { limit: 1, nativeAppIds: new Set(['ios', 'mac']), knownAppIds: new Set(['ios', 'mac', 'web']) };
    mocks.state.config.maxConcurrentAgents = 3;
  };

  it.each([
    ['is pinned to another Mac', { metadata: { targetInstanceId: 'instance-b' } }],
    ['waits for GitHub on another Mac', { metadata: { githubCiWait: { instanceId: 'instance-b' }, taskOutcome: { recovery: { mode: 'github-ci' } } } }],
    ['runs on another Mac', { metadata: { claimedBy: 'instance-b', claimedAt: new Date().toISOString(), leaseExpiresAt: new Date(Date.now() + 600_000).toISOString() } }],
    ['waits for approval after a recovery', { autoApproved: false }],
  ])('starts a resumed native claim when the native claim before it cannot start here because it %s', async (_case, { metadata, ...row }) => {
    openNativeLane();
    mocks.userPending = [{ ...claim('not-here', 'mac', metadata), ...row }, claim('resumed-1', 'ios', { githubCiWait })];

    await run();
    expect(readyIds(emit)).toEqual(['resumed-1']);
  });

  it('starts only one of two native claims that resume at once', async () => {
    openNativeLane();
    mocks.userPending = [claim('resumed-1', 'ios', { githubCiWait }), claim('resumed-2', 'mac', { githubCiWait })];

    await run();
    expect(readyIds(emit)).toEqual(['resumed-1']);
  });

  it('keeps a native claim that resumes after a GitHub wait queued while another one builds, without taking a slot', async () => {
    openNativeLane();
    mocks.state.agents = { builder: { status: 'running', taskId: 'other', metadata: { taskApp: 'mac', configClaimFlow: true } } };
    mocks.userPending = [claim('resumed-1', 'ios', { githubCiWait }), claim('resumed-2', 'mac', { githubCiWait }), claim('web-1', 'web', { githubCiWait })];
    mocks.autoApproved = [pendingTask('sys-1', { analysisType: 'enabled' })];

    await run();
    expect(readyIds(emit)).toEqual(['web-1', 'sys-1']);

    emit.mockClear();
    mocks.state.agents.builder.status = 'completed';
    await run();
    expect(readyIds(emit)).toEqual(['resumed-1', 'web-1', 'sys-1']);
  });

  it('lets an eligible user task use global capacity when the project cap is unset', async () => {
    delete mocks.state.config.maxConcurrentAgentsPerProject;
    mocks.state.agents = { busy: { status: 'running', metadata: { taskApp: 'example' } } };
    mocks.userPending = [pendingTask('user-1', { app: 'example' })];

    await run();

    expect(readyIds(emit)).toEqual(['user-1']);
  });

  it.each(['off', 'dry-run'])('allows user and on-demand work while autonomy is %s', async mode => {
    mocks.state.config.domainAutonomy.cos = mode;
    mocks.onDemand = [pendingTask('od-1')];
    mocks.userPending = [
      { ...pendingTask('held'), autoApproved: false },
      pendingTask('elsewhere', { targetInstanceId: 'instance-b' }),
      pendingTask('user-1'),
    ];
    mocks.autoApproved = [pendingTask('sys-1', { analysisType: 'enabled' })];

    await run();

    expect(readyIds(emit)).toEqual(['od-1', 'user-1']);
  });
});

describe('evaluateTasks — housekeeping, then the one spawn engine', () => {
  it.each([
    ['a maintenance hold', () => vi.spyOn(maintenance, 'held').mockReturnValue(true)],
    ['host shutdown', () => markHostShuttingDown()],
    ['a CoS Runner outage', () => { setUseRunner(true); mocks.runnerReachable = false; }],
  ])('admits nothing during %s, while housekeeping still runs', async (_gate, arrange) => {
    const restore = arrange();
    try {
      mocks.onDemand = [pendingTask('od-1')];
      mocks.userPending = [pendingTask('user-1')];
      mocks.autoApproved = [pendingTask('sys-1', { analysisType: 'enabled' })];

      await evaluateTasks();

      expect(mocks.sweep).toHaveBeenCalledOnce();
      expect(mocks.drainCalls).toBe(0);
      expect(readyIds(emit)).toEqual([]);
    } finally { restore?.mockRestore?.(); }
  });

  it('holds automatic local work when the endpoint is full', async () => {
    mocks.localEndpoint = 'http://localhost:11434';
    mocks.state.agents = { busy: { status: 'running' } };
    mocks.onDemand = [pendingTask('od-1')];
    mocks.userPending = [pendingTask('user-1')];
    mocks.autoApproved = [pendingTask('sys-1', { analysisType: 'enabled' })];

    await evaluateTasks();

    expect(readyIds(emit)).toEqual(['od-1']);
  });

  it('admits against the agent pool as it stands after the sweeps', async () => {
    mocks.state.config.maxConcurrentAgents = 1;
    mocks.state.agents = { busy: { status: 'running' } };
    mocks.userPending = [pendingTask('user-1')];
    mocks.sweep.mockImplementationOnce(async () => {
      mocks.state.agents = {};
      return { merged: 1, escalated: 0, timedOut: 0 };
    });

    await evaluateTasks();

    expect(readyIds(emit)).toEqual(['user-1']);
  });

  it('admits a task the cooldown sweep revived in the same pass', async () => {
    mocks.userBlocked = [{
      ...pendingTask('revived'), status: 'blocked',
      metadata: { blockedCategory: 'orphan-cooldown', blockedAt: '2026-01-01T00:00:00.000Z', cooldownUntil: '2026-01-01T00:05:00.000Z' },
    }];

    await evaluateTasks();

    expect(readyIds(emit)).toEqual(['revived']);
  });

  it('records a saturated pool and per-project deferrals; event-driven cycles stay silent', async () => {
    mocks.state.config.maxConcurrentAgents = 1;
    mocks.state.agents = { busy: { status: 'running' } };
    await evaluateTasks();
    expect(decisionTypes()).toEqual(['capacity_full']);

    mocks.recordDecision.mockClear();
    mocks.state.agents = {};
    mocks.state.config.maxConcurrentAgents = 5;
    mocks.state.config.maxConcurrentAgentsPerProject = 1;
    mocks.userPending = [pendingTask('user-1', { app: 'example' }), pendingTask('user-2', { app: 'example' })];
    await evaluateTasks();
    expect(readyIds(emit)).toEqual(['user-1']);
    expect(mocks.recordDecision).toHaveBeenCalledWith('capacity_full',
      expect.stringContaining('user-2'), expect.objectContaining({ taskId: 'user-2', project: 'example', limit: 1 }));

    mocks.recordDecision.mockClear();
    await dequeueNextTask();
    expect(mocks.recordDecision).not.toHaveBeenCalled();
  });

  it('records idle when nothing was admitted', async () => {
    await evaluateTasks();
    expect(decisionTypes()).toEqual(['idle']);
  });

  it('regenerates the improvement queue after the auto-approved tier, except on the boot pass', async () => {
    mocks.state.config.idleReviewEnabled = true;
    mocks.autoApproved = [pendingTask('sys-1', { analysisType: 'enabled' })];

    await evaluateTasks();
    expect(mocks.queueImprovements).toHaveBeenCalledOnce();
    const queuedAt = mocks.queueImprovements.mock.invocationCallOrder[0];
    const dispatchedAt = emit.mock.invocationCallOrder[emit.mock.calls.findIndex(([event]) => event === 'task:ready')];
    expect(dispatchedAt).toBeLessThan(queuedAt);

    mocks.queueImprovements.mockClear();
    await evaluateTasks({ initialStartup: true });
    await dequeueNextTask();
    expect(mocks.queueImprovements).not.toHaveBeenCalled();
  });
});

describe('evaluateTasks pending merges', () => {
  it.each([
    ['execute', false, 1], ['execute', true, 0], ['off', false, 0], ['dry-run', false, 0],
  ])('in %s with pause=%s sweeps %i times even with a full agent pool', async (mode, paused, count) => {
    mocks.state.config.domainAutonomy.cos = mode;
    mocks.state.config.maxConcurrentAgents = 1;
    mocks.state.agents = { busy: { status: 'running' } };
    mocks.state.paused = paused;

    await evaluateTasks();

    expect(mocks.sweep).toHaveBeenCalledTimes(count);
    expect(readyIds(emit)).toEqual([]);
  });
});

describe('dequeueNextTask', () => {
  it('holds automatic local work when the endpoint is full while handing explicit work to the spawn gate', async () => {
    mocks.localEndpoint = 'http://localhost:11434';
    mocks.state.agents = { busy: { status: 'running' } };
    mocks.onDemand = [pendingTask('od-1')];
    mocks.userPending = [pendingTask('user-1')];
    mocks.autoApproved = [pendingTask('sys-1', { analysisType: 'enabled' })];

    await dequeueNextTask();

    expect(readyIds(emit)).toEqual(['od-1']);
  });

  it('does nothing while the daemon is stopped', async () => {
    mocks.daemonRunning = false;
    mocks.onDemand = [pendingTask('od-1')];

    await dequeueNextTask();

    expect(mocks.drainCalls).toBe(0);
    expect(readyIds(emit)).toEqual([]);
  });
});

describe('tasks:changed scheduler wake', () => {
  const drainCallbacks = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));

  beforeAll(async () => { await init(); });

  it('starts the dequeue cycle before the immediate user spawn', async () => {
    const dequeueStarted = vi.spyOn(maintenance, 'held').mockReturnValue(true);
    try {
      cosEvents.emit('tasks:changed', { action: 'added', type: 'user', task: pendingTask('added') });
      await drainCallbacks();

      expect(dequeueStarted).toHaveBeenCalledOnce();
      expect(readyIds(emit)).toEqual(['added']);
      const dispatchedAt = emit.mock.calls.findIndex(([event]) => event === 'task:ready');
      expect(dequeueStarted.mock.invocationCallOrder[0]).toBeLessThan(emit.mock.invocationCallOrder[dispatchedAt]);
    } finally { dequeueStarted.mockRestore(); }
  });

  it('dispatches a task returned to pending by the requeue event', async () => {
    const task = pendingTask('released-retry');
    mocks.userPending = [task];

    cosEvents.emit('tasks:changed', { action: 'requeued', type: 'user', previousStatus: 'in_progress', task });

    await vi.waitFor(() => expect(readyIds(emit)).toEqual([task.id]));
    expect(mocks.drainCalls).toBe(1);
  });

  it.each(['added', 'approved', 'requeued'])('leaves a suppressed %s event to its caller', async action => {
    mocks.onDemand = [pendingTask('od-1')];
    cosEvents.emit('tasks:changed', { action, type: 'user', suppressDequeue: true, task: pendingTask('explicit') });
    await drainCallbacks();

    expect(mocks.drainCalls).toBe(0);
    expect(readyIds(emit)).toEqual([]);
  });

  it('hands only a transition into completed to the investigation retry and to the run behind a follow-up', async () => {
    const task = { id: 'investigation', status: 'completed', metadata: { isInvestigation: true } };
    cosEvents.emit('tasks:changed', { action: 'updated', previousStatus: 'in_progress', task });
    cosEvents.emit('tasks:changed', { action: 'updated', previousStatus: 'completed', task });
    await drainCallbacks();

    expect(mocks.retryInvestigation).toHaveBeenCalledExactlyOnceWith(task);
    await vi.waitFor(() => expect(mocks.finishFollowUpSource).toHaveBeenCalledExactlyOnceWith(task));
  });
});

describe('forceSpawnTask — refusals emit no task:ready', () => {
  it('spawns a pending task when everything resolves (control)', async () => {
    const result = await forceSpawnTask('task-run-now');

    expect(result.error).toBeUndefined();
    expect(readyIds(emit)).toEqual(['task-run-now']);
  });

  it('refuses while the daemon is stopped', async () => {
    mocks.daemonRunning = false;

    const result = await forceSpawnTask('task-run-now');

    expect(result.code).toBe('COS_NOT_RUNNING');
    expect(readyIds(emit)).toEqual([]);
  });

  it('returns the provider-resolution error instead of a false success', async () => {
    mocks.resolution = { ok: false, error: 'Provider "api-only" has no file-writing harness' };

    const result = await forceSpawnTask('task-run-now');

    expect(result).toEqual({ error: 'Provider "api-only" has no file-writing harness', code: 'PROVIDER_UNRESOLVED' });
    expect(readyIds(emit)).toEqual([]);
  });

  it('refuses when the resolved provider\'s local endpoint is full', async () => {
    mocks.localCapacityError = 'Local endpoint localhost:1234 is at capacity (1/1)';

    const result = await forceSpawnTask('task-run-now');

    expect(result).toEqual({ error: 'Local endpoint localhost:1234 is at capacity (1/1)', code: 'NO_CAPACITY' });
    expect(readyIds(emit)).toEqual([]);
  });
});
