/**
 * A drain whose batch merged while checkout cleanup is still held: nothing new
 * starts during the hold, and the drain continues once cleanup settles. Real
 * `cos.js` listeners, completion receipts, schedule evaluator and store,
 * improvement queue, on-demand drain and dequeue on a scratch data root. Only
 * the clock, the prompt preparation and the agent spawn are doubled.
 *
 * The same root also shows both ways a claim batch starts at all.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const f = vi.hoisted(() => {
  const state = { running: 0 };
  state.tracked = fn => (...args) => {
    state.running += 1;
    return fn(...args).finally(() => { state.running -= 1; });
  };
  return state;
});

vi.mock('../../lib/fileUtils.js', async original =>
  makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('cleanup-held-drain-') }));
vi.mock('../../lib/maintenanceAdmission.js', async original => {
  const actual = await original();
  return { ...actual, maintenance: { ...actual.maintenance, held: () => false, agentDiskPressure: () => null, continueSettlement: work => work() } };
});
// Every continuation is a refill, then a dequeue; `quiesce` waits for both.
vi.mock('./cosPerpetualRefill.js', async original => {
  const actual = await original();
  return { ...actual, refillPerpetualForCompletedAgent: f.tracked(actual.refillPerpetualForCompletedAgent) };
});
vi.mock('./cosDequeue.js', async original => {
  const actual = await original();
  return { ...actual, dequeueNextTask: f.tracked(actual.dequeueNextTask) };
});
vi.mock('../userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));
vi.mock('../instanceIdentity.js', async original => ({
  ...(await original()), getInstanceId: vi.fn(async () => 'local'), ensureInstanceId: vi.fn(async () => 'local'),
}));
vi.mock('../agent/agentRunTracking.js', async original => ({ ...(await original()), reconcileAgentRunDelivery: vi.fn(async () => {}) }));
vi.mock('../blockedSystemInvestigation.js', () => ({ recoverBlockedSystemTask: vi.fn(async () => {}) }));
vi.mock('./cosPreflightResolvers.js', async original => ({
  ...(await original()), resolveRepoSyncBlock: vi.fn(async () => ({ skip: false, block: '' })),
}));
vi.mock('./cosManagedAppPreparation.js', async original => ({
  ...(await original()),
  prepareManagedAppImprovementTask: vi.fn(async (taskType, app) => ({
    task: { id: `app-improve-${app.id}-${taskType}-${Math.random().toString(36).slice(2)}`, status: 'pending', priority: 'LOW', description: 'Claim the next issues',
      metadata: { app: app.id, analysisType: taskType, perpetual: true, claimFlow: true, swarmCount: 6, autoApproved: true } },
    pendingPerpetualDispatch: null, skip: null,
  })),
}));

const { init, dequeueNextTask } = await import('./cos.js');
const { cosEvents } = await import('./cosEvents.js');
const { DEFAULT_CONFIG, canQueueImprovementTasks, loadState, saveConfig, saveState, setDaemonRunning } = await import('./cosState.js');
const { recordRepoStateVerification } = await import('./cosCompletionReceipts.js');
const { getAgentRecord } = await import('./cosAgentLifecycle.js');
const { __resetTaskCache, addTask, getCosTasks, updateTask } = await import('./cosTaskStore.js');
const { __resetCosTaskRepository } = await import('./cosTaskRepository.js');
const { queueEligibleImprovementTasks } = await import('./cosImprovementTasks.js');
const { loadSchedule, updateSchedule } = await import('../taskScheduleStore.js');
const { DEFAULT_TASK_INTERVALS, getScheduleStatus, triggerOnDemandTask } = await import('../taskSchedule.js');
const { invalidateCache } = await import('../apps.js');
const { COMPLETION_STAGE } = await import('../../lib/agent/agentCompletionStages.js');

const APP = 'example-app';
const START = '2026-06-01T07:00:00.000Z';
const branches = ['claim/issue-1', 'claim/issue-2'];
const stages = Object.fromEntries(Object.values(COMPLETION_STAGE).map(key => [key, { status: 'done' }]));
const incomplete = { status: 'incomplete', recovery: { mode: 'cleanup' } };
const dataPath = (...parts) => join(lazyTempDataRoot('cleanup-held-drain-'), ...parts);
const at = time => vi.setSystemTime(new Date(time));
// Only `Date` is faked.
const quiesce = async () => {
  for (let idle = 0; idle < 5;) {
    await new Promise(resolve => setTimeout(resolve, 10));
    idle = f.running > 0 ? 0 : idle + 1;
  }
};

const spawned = [];
// The spawn lifecycle marks an admitted task running.
const onReady = task => {
  spawned.push(task.id);
  updateTask(task.id, { status: 'in_progress' }, 'internal').catch(() => {});
};

const batches = async () => (await getCosTasks()).tasks.filter(task => task.id !== 'sys-swarm-1');
const requests = async () => (await loadSchedule()).onDemandRequests || [];

/** One app with claims on, on a schedule where every other shipped task type is off. */
function install(tasks) {
  const disabled = Object.fromEntries(Object.keys(DEFAULT_TASK_INTERVALS).map(type => [type, { enabled: false }]));
  mkdirSync(dataPath('cos'), { recursive: true });
  writeFileSync(dataPath('cos', 'task-schedule.json'), JSON.stringify({ version: 2,
    executions: { 'task:claim-issue': { lastRun: START, count: 1, perApp: { [APP]: { lastRun: START, count: 1 } } } },
    tasks: { ...disabled, ...tasks } }));
  writeFileSync(dataPath('apps.json'), JSON.stringify({ apps: { [APP]: { name: 'Example App', repoPath: '/tmp/example-app',
    taskTypeOverrides: { 'claim-issue': { enabled: true } } } } }));
  // An earlier case leaves the app bound to its run, which hides it from idle review.
  rmSync(dataPath('cos', 'app-activity.json'), { force: true });
  invalidateCache();
}

const claims = settings => ({ 'claim-issue': { enabled: true, perpetual: true, runAfter: [], ...settings } });
const configure = autonomy => saveConfig({ ...structuredClone(DEFAULT_CONFIG), appReviewCooldownMs: 1, domainAutonomy: { cos: autonomy } });

/** Batch 1 finished with both pull requests merged and checkout retirement held. */
async function holdSwarm({ claimIssue, onDemand, autonomy = 'execute', proof = undefined }) {
  at(START);
  install(claims(claimIssue));
  await addTask({ id: 'sys-swarm-1', status: 'pending', priority: 'LOW', description: 'Claim the next issues', metadata: {
    app: APP, analysisType: 'claim-issue', perpetual: true, claimFlow: true, swarmCount: 6, ...(onDemand && { onDemand: true, onDemandOrigin: 'user' }),
  } }, 'internal', { raw: true, suppressDequeue: true });
  await updateTask('sys-swarm-1', { status: 'in_progress', metadata: { claimedBy: 'local', claimedAt: START, lastSpawnedAt: START, totalSpawnCount: 1 } }, 'internal');
  const agent = { id: 'agent-swarm', taskId: 'sys-swarm-1', status: 'completed', startedAt: START, completedAt: '2026-06-01T07:40:00.000Z',
    result: { success: false, executionSuccess: true, cleanupPending: true, deliveryRecoveryOwned: true, taskOutcome: incomplete },
    metadata: { instanceId: 'local', taskApp: APP, taskAnalysisType: 'claim-issue', configClaimFlow: true, isWorktree: false, workspacePath: '/repo',
      ...(onDemand && { taskOnDemand: true, taskOnDemandOrigin: 'user' }), claimBranches: branches, claimReleasedBranches: [],
      completionTaskDispatch: { taskId: 'sys-swarm-1', taskType: 'internal', expected: [
        ['claimedBy', 'local'], ['claimedAt', START], ['lastSpawnedAt', START], ['totalSpawnCount', 1]] },
      completedCheckouts: branches.map((branch, index) => ({ version: 1, agentId: 'agent-swarm', startedAt: START, capturedAt: START,
        repoPath: '/repo', path: `/tree/${index}`, branch, head: String(index + 1).repeat(40) })),
      checkoutCapture: { status: 'captured' }, repoStateVerification: { status: 'pending' }, completionCleanup: { version: 1, status: 'completed', stages },
      cleanupOutcome: { status: 'verified', unresolved: 0, committedIntegrationVerified: true }, ...(proof && { swarmCleanupDelivery: proof }) } };
  await configure(autonomy);
  await saveState({ ...(await loadState()), agents: { [agent.id]: agent } });
  at('2026-06-01T07:40:00.000Z');
  cosEvents.emit('agent:completed', agent);
  await updateTask('sys-swarm-1', { metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-swarm', taskOutcome: incomplete } }, 'internal');
  await quiesce();
}

/** The hourly improvement check, with the auto-run gate its timer applies. */
async function hourlyCheck(time) {
  at(time);
  const state = await loadState();
  if (canQueueImprovementTasks(state)) await queueEligibleImprovementTasks(state, await getCosTasks());
  await dequeueNextTask();
  await quiesce();
}

/** The writes of the verification pass that retires the last held checkout. */
async function settleCleanup(time = '2026-06-01T10:20:00.000Z') {
  at(time);
  await updateTask('sys-swarm-1', { status: 'completed', metadata: { deliveryRecovery: undefined, deliveryRecoveryAgentId: undefined } }, 'internal');
  await recordRepoStateVerification('agent-swarm', { status: 'completed' });
}

const finishBatch = async (task, time) => {
  at(time);
  cosEvents.emit('agent:completed', { id: `agent-${task.id}`, taskId: task.id, status: 'completed', result: { success: true },
    metadata: { taskApp: APP, taskAnalysisType: 'claim-issue', taskOnDemand: true, taskOnDemandOrigin: 'refill' } });
  await quiesce();
  await updateTask(task.id, { status: 'completed' }, 'internal');
  await quiesce();
};

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  cosEvents.on('task:ready', onReady);
  mkdirSync(dataPath('cos'), { recursive: true });
  await init();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  spawned.length = 0;
  __resetCosTaskRepository();
  __resetTaskCache();
  setDaemonRunning(true);
});
afterEach(() => { setDaemonRunning(false); vi.useRealTimers(); });
afterAll(cleanupTempDataRoots);

const automatic = { type: 'on-demand' };
const manual = { type: 'on-demand', autoStart: false };

describe('a merged swarm whose checkout cleanup is held', () => {
  it.each([
    ['automatic', { claimIssue: automatic, onDemand: false }],
    ['cron', { claimIssue: { type: 'cron', cronExpression: '0 7 * * *' }, onDemand: false }],
    ['manual-start', { claimIssue: manual, onDemand: true }],
    ['user-run with auto-run off', { claimIssue: automatic, onDemand: true, autonomy: 'off' }],
    ['user-run with auto-run dry-run', { claimIssue: automatic, onDemand: true, autonomy: 'dry-run' }],
  ])('starts no second batch until cleanup settles, then continues once: %s', async (_posture, setup) => {
    await holdSwarm(setup);
    for (const hour of ['08:00', '09:00', '10:00']) await hourlyCheck(`2026-06-01T${hour}:00.000Z`);
    expect(await batches()).toEqual([]);
    expect(await requests()).toEqual([]);

    await settleCleanup();
    await quiesce();
    expect(await getAgentRecord('agent-swarm')).toMatchObject({ result: { success: true, cleanupPending: false } });
    const next = await batches();
    expect(next).toEqual([expect.objectContaining({ status: 'in_progress', metadata: expect.objectContaining({ app: APP, analysisType: 'claim-issue' }) })]);
    expect(spawned).toEqual([next[0].id]);
    await hourlyCheck('2026-06-01T11:00:00.000Z');
    expect(await batches()).toHaveLength(1);
    expect(await requests()).toEqual([]);
  });
});

// Versions before #25531 could start the next batch during the hold. An install
// can update while that early batch is queued, being prepared or running.
describe('a hold that an older version had already continued', () => {
  const issued = { version: 1, branches: [], continuationIssued: true };
  const earlyRequest = { id: 'demand-early', taskType: 'claim-issue', appId: APP, origin: 'refill', requestedAt: START, cleanupSourceAgentId: 'agent-swarm' };
  const store = patch => updateSchedule(async schedule => { Object.assign(schedule, patch); return { changed: true }; });
  const storeEarlyBatch = () => addTask({ id: 'sys-swarm-refill-agent-swarm', status: 'pending', priority: 'LOW', description: 'Claim the next issues', autoApproved: true,
    metadata: { app: APP, analysisType: 'claim-issue', perpetual: true, claimFlow: true, swarmCount: 6, onDemand: true, onDemandOrigin: 'refill',
      cleanupRefillSource: 'agent-swarm', idempotencyKey: 'swarm-cleanup-refill:agent-swarm' } },
  'internal', { raw: true, ignoreTaskId: 'sys-swarm-1', suppressDequeue: true });

  it.each([
    ['queued', issued, { onDemandRequests: [earlyRequest] }],
    ['queued but not yet marked', { version: 1, branches: [] }, { onDemandRequests: [earlyRequest] }],
    ['being prepared', issued, { onDemandHandoffs: { [earlyRequest.id]: {
      request: earlyRequest, owner: 'previous-process', ownerPid: 2147483647, token: 'old', status: 'preparing', claimedAt: START } } }],
  ])('keeps an early request that was %s until cleanup settles, then starts one batch', async (_state, proof, pending) => {
    await holdSwarm({ claimIssue: manual, onDemand: true, proof });
    await store({ ...pending, swarmCleanupRefillPending: { 'agent-swarm': earlyRequest } });
    for (const hour of ['08:00', '09:00']) await hourlyCheck(`2026-06-01T${hour}:00.000Z`);
    expect(await batches()).toEqual([]);
    expect(await requests()).toEqual([earlyRequest]);

    await settleCleanup();
    await quiesce();
    expect(await batches()).toHaveLength(1);
    expect(spawned).toHaveLength(1);
    expect(await requests()).toEqual([]);
  });

  it.each(['before', 'after'])('continues once when the early batch finishes %s cleanup settles', async order => {
    await holdSwarm({ claimIssue: manual, onDemand: true, proof: issued });
    const early = await storeEarlyBatch();
    await updateTask(early.id, { status: 'in_progress' }, 'internal');
    if (order === 'before') {
      await finishBatch(early, '2026-06-01T09:30:00.000Z');
      expect(spawned).toEqual([]);
      await settleCleanup();
    } else {
      await settleCleanup();
      await quiesce();
      expect(await requests()).toEqual([]);
      expect(spawned).toEqual([]);
      await finishBatch(early, '2026-06-01T11:30:00.000Z');
    }
    await quiesce();
    expect(spawned).toHaveLength(1);
    expect((await batches()).filter(task => task.status !== 'completed')).toHaveLength(1);
    expect(await requests()).toEqual([]);
  });
});

describe('a schedule that still stores the retired development watchdog', () => {
  it.each([
    ['the claim schedule', { type: 'cron', cronExpression: '0 9 * * *' }, async () => {}],
    ['Run now', manual, () => triggerOnDemandTask('claim-issue', APP)],
  ])('loads, and a claim batch starts from %s', async (_starter, claimIssue, start) => {
    at(START);
    install({ 'development-watchdog': { type: 'on-demand', enabled: true, taskMetadata: null }, ...claims(claimIssue) });
    await configure('execute');
    await saveState({ ...(await loadState()), agents: {} });
    expect((await getScheduleStatus()).tasks['claim-issue']).toMatchObject({ enabled: true });
    await hourlyCheck('2026-06-01T08:00:00.000Z');
    expect(await batches()).toEqual([]);

    await start();
    await hourlyCheck('2026-06-01T09:00:00.000Z');
    // Run now also leaves its finished progress card.
    const started = (await batches()).filter(task => task.status === 'in_progress');
    expect(started).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ app: APP, analysisType: 'claim-issue' }) })]);
    expect(spawned).toEqual([started[0].id]);
  });
});
