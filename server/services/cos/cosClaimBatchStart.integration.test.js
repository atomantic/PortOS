/**
 * The two ways a claim batch starts at all: its schedule, and Run now. Real
 * `cos.js` listeners, schedule evaluator and store, improvement queue, on-demand
 * drain and dequeue on a scratch data root. Only the clock, the prompt
 * preparation and the agent spawn are doubled.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('claim-batch-start-') }));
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
const { __resetTaskCache, getCosTasks, updateTask } = await import('./cosTaskStore.js');
const { __resetCosTaskRepository } = await import('./cosTaskRepository.js');
const { queueEligibleImprovementTasks } = await import('./cosImprovementTasks.js');
const { DEFAULT_TASK_INTERVALS, getScheduleStatus, triggerOnDemandTask } = await import('../taskSchedule.js');
const { invalidateCache } = await import('../apps.js');

const APP = 'example-app';
const START = '2026-06-01T07:00:00.000Z';
const dataPath = (...parts) => join(lazyTempDataRoot('claim-batch-start-'), ...parts);
const at = time => vi.setSystemTime(new Date(time));
// Only `Date` is faked.
const quiesce = async () => {
  for (let idle = 0; idle < 5;) {
    await new Promise(resolve => setTimeout(resolve, 10));
    idle = f.running > 0 ? 0 : idle + 1;
  }
};

const spawned = [];
// The spawn lifecycle admits a task once and marks it running. `quiesce` waits for that write too.
const markRunning = f.tracked(id => updateTask(id, { status: 'in_progress' }, 'internal'));
const onReady = task => {
  if (spawned.includes(task.id)) return;
  spawned.push(task.id);
  markRunning(task.id).catch(() => {});
};

const batches = async () => (await getCosTasks()).tasks;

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

/** The hourly improvement check, with the auto-run gate its timer applies. */
async function hourlyCheck(time) {
  at(time);
  const state = await loadState();
  if (canQueueImprovementTasks(state)) await queueEligibleImprovementTasks(state, await getCosTasks());
  await dequeueNextTask();
  await quiesce();
}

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

const manual = { type: 'on-demand', autoStart: false };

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
