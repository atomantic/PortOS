/**
 * The `agent:completed` handler registered by init(): perpetual refill, then
 * dequeue. Drives the real listener through `cosEvents.emit` with the refill's
 * collaborators doubled, so ordering and gating are observed rather than
 * grepped from source. Own file because the module-wide mocks would replace
 * helpers cos.test.js exercises for real.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

const calls = vi.hoisted(() => ({ log: [], parkActive: false, refillGate: null, paused: false, manualRecheck: false, verificationPass: null, agents: {}, task: null }));
const baseConfig = vi.hoisted(() => ({
  improvementEnabled: true, idleReviewEnabled: true, domainAutonomy: { cos: 'execute' }, maxConcurrentAgents: 3,
}));

vi.mock('../../lib/maintenanceAdmission.js', async original => {
  const actual = await original();
  // dequeueNextTask's first statement; recording it marks "dequeue ran".
  return { ...actual, maintenance: { ...actual.maintenance, held: () => { calls.log.push('dequeue'); return true; }, agentDiskPressure: () => null, continueSettlement: work => work() } };
});
vi.mock('./cosState.js', async importOriginal => ({
  ...(await importOriginal()),
  ensureDirectories: vi.fn(async () => {}),
  loadState: vi.fn(async () => ({ running: false, paused: calls.paused, agents: calls.agents, config: structuredClone(baseConfig) })),
  saveState: vi.fn(async () => {}),
}));
vi.mock('../agent/agentRunTracking.js', async importOriginal => ({
  ...(await importOriginal()),
  reconcileAgentRunDelivery: vi.fn(async () => {}),
}));
vi.mock('../instanceIdentity.js', async importOriginal => ({ ...(await importOriginal()), getInstanceId: vi.fn(async () => 'local') }));
vi.mock('../agent/agentRepoStateVerification.js', async importOriginal => ({
  ...(await importOriginal()),
  isManualCleanupRecheck: () => calls.manualRecheck,
  verificationPassesDone: async () => { await calls.verificationPass; },
}));
// The proof contract has its own suite; here only the path's once-marker matters.
vi.mock('../swarmCleanupDelivery.js', async importOriginal => ({
  ...(await importOriginal()),
  cleanupRefillSourceMatches: vi.fn(() => true),
  validCleanupRefillSource: vi.fn(async () => true),
}));
vi.mock('./cosTaskStore.js', async importOriginal => ({
  ...(await importOriginal()),
  getCosTasks: vi.fn(async () => ({ tasks: [] })),
  getTaskById: vi.fn(async () => calls.task),
}));
vi.mock('../taskSchedule.js', async importOriginal => ({
  ...(await importOriginal()),
  loadSchedule: vi.fn(async () => ({ tasks: { 'claim-issue': { enabled: true, perpetual: true } } })),
  isPerpetualParkActive: vi.fn(async () => calls.parkActive),
  queuePerpetualRefill: vi.fn(async () => {
    calls.log.push('refill:onDemand');
    await calls.refillGate;
    return {};
  }),
  acknowledgeSwarmCleanupRefill: vi.fn(async () => true),
}));
vi.mock('./cosImprovementTasks.js', async importOriginal => ({
  ...(await importOriginal()),
  queueEligibleImprovementTasks: vi.fn(async () => { calls.log.push('refill:queue'); }),
}));
vi.mock('../blockedSystemInvestigation.js', () => ({ recoverBlockedSystemTask: vi.fn(async () => {}) }));

const { init } = await import('./cos.js');
const { cosEvents } = await import('./cosEvents.js');
const { setDaemonRunning } = await import('./cosState.js');
const { recordRepoStateVerification, recordCompletionCleanup, recordCleanupOutcome } = await import('./cosCompletionReceipts.js');
const { COMPLETION_STAGE } = await import('../../lib/agent/agentCompletionStages.js');
const taskSchedule = await import('../taskSchedule.js');
const { queueEligibleImprovementTasks } = await import('./cosImprovementTasks.js');

const agentOf = (overrides = {}) => ({
  id: 'agent-1', taskId: 'task-1', result: { success: true },
  metadata: { taskAnalysisType: 'claim-issue', taskApp: 'app-1' }, ...overrides,
});
const waitForLog = async (entry) => {
  for (let i = 0; i < 2000 && !calls.log.includes(entry); i++) await new Promise(r => setImmediate(r));
  expect(calls.log).toContain(entry);
};
const complete = async (agent) => {
  cosEvents.emit('agent:completed', agent);
  await waitForLog('dequeue');
};

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await init();
});

beforeEach(() => {
  calls.log.length = 0;
  calls.parkActive = false;
  calls.refillGate = null;
  calls.paused = false;
  calls.manualRecheck = false;
  calls.verificationPass = null;
  calls.agents = {};
  calls.task = null;
  setDaemonRunning(true);
  vi.clearAllMocks();
});

afterEach(() => setDaemonRunning(false));

describe('agent:completed → perpetual refill → dequeue', () => {
  it('a failed run skips the refill but still dequeues', async () => {
    await complete(agentOf({ result: { success: false } }));
    expect(calls.log).toEqual(['dequeue']);
  });

  it('a live perpetual park on a manual drain skips the re-issue (#3848)', async () => {
    calls.parkActive = true;
    await complete(agentOf({ metadata: { taskAnalysisType: 'claim-issue', taskApp: 'app-1', taskOnDemand: true } }));
    expect(taskSchedule.isPerpetualParkActive).toHaveBeenCalledWith('claim-issue', 'app-1');
    expect(taskSchedule.queuePerpetualRefill).not.toHaveBeenCalled();
    expect(calls.log).toEqual(['dequeue']);
  });

  it('an unparked manual drain re-issues for the same type and app before dequeue', async () => {
    await complete(agentOf({ metadata: { taskAnalysisType: 'claim-issue', taskApp: 'app-1', taskOnDemand: true } }));
    expect(taskSchedule.queuePerpetualRefill).toHaveBeenCalledWith('claim-issue', 'app-1');
    expect(calls.log).toEqual(['refill:onDemand', 'dequeue']);
  });

  it('a scheduled drain forwards the completing task as ignoreTaskId', async () => {
    await complete(agentOf());
    expect(queueEligibleImprovementTasks).toHaveBeenCalledExactlyOnceWith(
      expect.anything(), expect.anything(),
      expect.objectContaining({ ignoreTaskId: 'task-1', wakeAfterRecord: false }),
    );
    expect(calls.log).toEqual(['refill:queue', 'dequeue']);
  });

  it('dequeue waits for a slow refill to settle', async () => {
    let release;
    calls.refillGate = new Promise(resolve => { release = resolve; });
    cosEvents.emit('agent:completed', agentOf({ metadata: { taskAnalysisType: 'claim-issue', taskApp: 'app-1', taskOnDemand: true } }));
    await waitForLog('refill:onDemand');
    for (let i = 0; i < 200; i++) await new Promise(r => setImmediate(r));
    expect(calls.log).toEqual(['refill:onDemand']);
    release();
    await waitForLog('dequeue');
    expect(calls.log).toEqual(['refill:onDemand', 'dequeue']);
  });

  it('starts waiting dependents after the finished task settles and its refill is queued', async () => {
    const task = { id: 'task-1', status: 'completed', metadata: { app: 'app-1', analysisType: 'claim-issue' } };
    taskSchedule.loadSchedule.mockResolvedValue({ tasks: {
      'claim-issue': { enabled: true, perpetual: true },
      'feature-ideas': { enabled: true, runAfter: ['claim-issue'] },
    } });
    cosEvents.emit('agent:completed', agentOf());
    cosEvents.emit('tasks:changed', { type: 'internal', action: 'updated', task, previousStatus: 'in_progress' });
    for (let i = 0; i < 2000 && queueEligibleImprovementTasks.mock.calls.length < 2; i++) await new Promise(r => setImmediate(r));
    expect(calls.log.slice(0, 3)).toEqual(['refill:queue', 'dequeue', 'refill:queue']);

    // An edit of a finished task, a requeue and an unrelated type are not a finish.
    queueEligibleImprovementTasks.mockClear();
    for (const change of [
      { task, previousStatus: 'completed' },
      { task: { ...task, status: 'pending' }, previousStatus: 'in_progress' },
      { task: { ...task, metadata: { ...task.metadata, analysisType: 'security' } }, previousStatus: 'in_progress' },
      { task, previousStatus: 'in_progress', suppressCompletionWake: true },
    ]) cosEvents.emit('tasks:changed', { type: 'internal', action: 'updated', ...change });
    for (let i = 0; i < 200; i++) await new Promise(r => setImmediate(r));
    expect(queueEligibleImprovementTasks).not.toHaveBeenCalled();
  });

  it('a refill failure is contained and dequeue still runs', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    queueEligibleImprovementTasks.mockRejectedValueOnce(new Error('boom'));
    await complete(agentOf());
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Perpetual refill after agent-1 failed'));
  });
});

describe('checkout cleanup settlement → perpetual refill (#25664)', () => {
  const stages = Object.fromEntries(Object.values(COMPLETION_STAGE).map(key => [key, { status: 'done' }]));
  // A run whose delivery is done but whose checkout retirement is still held,
  // one receipt (the repository verification) short of settling.
  const heldRun = (metadata = {}) => ({
    id: 'agent-held', taskId: 'task-held', status: 'completed', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z',
    result: { success: false, executionSuccess: true, cleanupPending: true, deliveryRecoveryOwned: true,
      taskOutcome: { status: 'incomplete', recovery: { mode: 'cleanup' } } },
    metadata: { taskAnalysisType: 'claim-issue', taskApp: 'app-1', taskOnDemand: true, checkoutCapture: { status: 'captured' },
      repoStateVerification: { status: 'pending' }, completionCleanup: { version: 1, status: 'completed', stages },
      cleanupOutcome: { status: 'verified', unresolved: 0, committedIntegrationVerified: true }, ...metadata },
  });
  const hold = (run = heldRun()) => { calls.agents = { [run.id]: run }; return run; };
  const settle = () => recordRepoStateVerification('agent-held', { status: 'completed' });
  const quiesce = async () => { for (let i = 0; i < 200; i++) await new Promise(r => setImmediate(r)); };

  it('continues a manual drain once, only after cleanup settles', async () => {
    await complete(hold());
    await recordRepoStateVerification('agent-held', { status: 'pending' });
    await quiesce();
    expect(calls.log).toEqual(['dequeue']);

    calls.log.length = 0;
    await settle();
    await waitForLog('dequeue');
    expect(calls.agents['agent-held'].result).toMatchObject({ success: true, cleanupPending: false });
    expect(calls.log).toEqual(['refill:onDemand', 'dequeue']);
    expect(taskSchedule.queuePerpetualRefill).toHaveBeenCalledExactlyOnceWith('claim-issue', 'app-1');

    // Replayed receipts, as after a restart, read an already settled run.
    calls.log.length = 0;
    await settle();
    await recordCompletionCleanup('agent-held', '2026-01-01T00:00:00Z', { status: 'completed' });
    await quiesce();
    expect(calls.log).toEqual([]);
  });

  it('continues a scheduled drain past the settled task when auto-run is on', async () => {
    hold(heldRun({ taskOnDemand: false }));
    await settle();
    await waitForLog('dequeue');
    expect(queueEligibleImprovementTasks).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(),
      expect.objectContaining({ ignoreTaskId: 'task-held' }));
    expect(calls.log).toEqual(['refill:queue', 'dequeue']);
  });

  it('keeps dependents waiting until the drain has continued', async () => {
    taskSchedule.loadSchedule.mockResolvedValue({ tasks: {
      'claim-issue': { enabled: true, perpetual: true },
      'feature-ideas': { enabled: true, runAfter: ['claim-issue'] },
    } });
    hold();
    let endPass;
    calls.verificationPass = new Promise(resolve => { endPass = resolve; });
    // One verification pass completes the task first, then settles the run.
    cosEvents.emit('tasks:changed', { type: 'internal', action: 'updated', previousStatus: 'in_progress',
      task: { id: 'task-held', status: 'completed', metadata: { app: 'app-1', analysisType: 'claim-issue' } } });
    await quiesce();
    expect(calls.log).toEqual([]);

    await settle();
    endPass();
    await waitForLog('refill:queue');
    expect(calls.log.slice(0, 3)).toEqual(['refill:onDemand', 'dequeue', 'refill:queue']);
  });

  it('does not repeat the refill of a run that was successful at completion', async () => {
    const run = hold();
    await complete({ ...run, result: { ...run.result, success: true } });
    run.result.success = true;
    calls.log.length = 0;
    await settle();
    await quiesce();
    expect(calls.log).toEqual([]);
  });

  it.each([
    ['failed', () => recordCompletionCleanup('agent-held', '2026-01-01T00:00:00Z', { status: 'failed' })],
    ['abandoned', () => recordCompletionCleanup('agent-held', '2026-01-01T00:00:00Z', { status: 'abandoned' })],
    ['blocked', () => recordCleanupOutcome('agent-held', { status: 'blocked', reason: 'worktree-dirty' })],
  ])('starts nothing when cleanup is %s', async (_label, refuse) => {
    hold();
    await refuse();
    await settle();
    await quiesce();
    expect(calls.agents['agent-held'].result.cleanupPending).toBe(true);
    expect(calls.log).toEqual([]);
  });

  it.each(['a repair of an old record', 'a manual cleanup recheck'])('stays quiet when %s settles it', async source => {
    hold();
    // A recheck still announces the settlement; the listener has to decline it.
    const manual = source === 'a manual cleanup recheck';
    calls.manualRecheck = manual;
    await recordRepoStateVerification('agent-held', { status: 'completed' }, { announceSettlement: manual });
    await quiesce();
    expect(calls.agents['agent-held'].result.success).toBe(true);
    expect(calls.log).toEqual([]);
  });

  it('starts nothing while CoS is paused or the daemon is stopped', async () => {
    hold();
    calls.paused = true;
    await settle();
    await waitForLog('dequeue');
    expect(calls.log).toEqual(['dequeue']);

    calls.log.length = 0;
    calls.paused = false;
    setDaemonRunning(false);
    hold();
    await settle();
    await waitForLog('dequeue');
    expect(calls.log).toEqual(['dequeue']);
  });

  it.each([false, true])('leaves a swarm with delivery proof to its once-marker (early start issued: %s)', async continuationIssued => {
    const proof = { version: 1, branches: [], ...(continuationIssued && { continuationIssued: true }) };
    hold(heldRun({ swarmCleanupDelivery: proof }));
    calls.task = { id: 'task-held', status: 'completed', metadata: { app: 'app-1', analysisType: 'claim-issue' } };
    await settle();
    // The verification pass also notifies the swarm path; both must share one issue.
    cosEvents.emit('swarm:cleanup-delivery-verified', { agentId: 'agent-held' });
    await quiesce();
    await vi.waitFor(() => expect(calls.log).toContain('dequeue'));
    cosEvents.emit('swarm:cleanup-delivery-verified', { agentId: 'agent-held' });
    await quiesce();
    expect(calls.log.filter(entry => entry === 'refill:onDemand')).toHaveLength(continuationIssued ? 0 : 1);
    expect(calls.agents['agent-held'].metadata.swarmCleanupDelivery.continuationIssued).toBe(true);
  });
});
