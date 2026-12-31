/**
 * `runAfter` over several simulated days: the real schedule evaluator, store and
 * app overrides on a scratch data root, driven through the improvement queue and
 * the finished-task wake-up. Only the clock, the task store and the prompt
 * preparation are doubled.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { PROGRAMMATIC_SCHEDULED_TASK_TYPES } from '../../lib/taskTargetScope.js';

const f = vi.hoisted(() => ({
  tasks: [], history: [], prepare: null, beforePersist: null,
  state: { paused: false, agents: {}, config: { improvementEnabled: true, idleReviewEnabled: true, domainAutonomy: { cos: 'execute' }, appReviewCooldownMs: 1 } },
}));

vi.mock('../../lib/fileUtils.js', async original => {
  const actual = await original();
  return {
    ...makePathsProxy(actual, { dataRoot: () => lazyTempDataRoot('run-after-') }),
    readJSONFile: vi.fn((...args) => actual.readJSONFile(...args)),
  };
});
vi.mock('../instanceFeatures.js', async original => {
  const actual = await original();
  return { ...actual, isInstanceFeatureEnabled: vi.fn(feature => feature === 'stitch-loop' ? Promise.resolve(true) : actual.isInstanceFeatureEnabled(feature)) };
});
vi.mock('../userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));
vi.mock('./cosEvents.js', () => ({ cosEvents: { emit: vi.fn(), on: vi.fn() }, emitLog: vi.fn() }));
vi.mock('./cosState.js', async original => ({ ...(await original()), loadState: vi.fn(async () => f.state), isDaemonRunning: () => true }));
vi.mock('./cosTaskStore.js', async original => ({
  ...(await original()),
  getCosTasks: vi.fn(async () => ({ tasks: structuredClone(f.tasks) })),
  getTaskView: vi.fn(async () => ({ user: { tasks: [] }, cos: { tasks: structuredClone(f.tasks) } })),
  getTaskById: vi.fn(async () => null),
  findScheduledClaimBatchById: vi.fn(async id => {
    const task = [...f.tasks, ...f.history].find(row => row.id === id);
    return task ? { ...task, taskType: 'internal' } : null;
  }),
  addTask: vi.fn(async task => {
    await f.beforePersist?.(task);
    f.tasks.push({ ...task, status: 'pending' });
    return task;
  }),
}));
vi.mock('../scheduledHandlers/index.js', () => ({ runScheduledHandler: vi.fn(async () => ({ dispatched: true })) }));
// The install-wide `repo-sync` lane would otherwise sweep real git checkouts.
vi.mock('./cosPreflightResolvers.js', async original => ({
  ...(await original()), resolveRepoSyncBlock: vi.fn(async () => ({ skip: false, block: '' })),
}));
vi.mock('./cosManagedAppPreparation.js', async original => ({
  ...(await original()), prepareManagedAppImprovementTask: vi.fn((...args) => f.prepare(...args)),
}));

const { readJSONFile } = await import('../../lib/fileUtils.js');
const { queueEligibleImprovementTasks, generateIdleReviewTask } = await import('./cosImprovementTasks.js');
const { getCosTasks } = await import('./cosTaskStore.js');
const { queueDependentsOfFinishedTask } = await import('./cosJobScheduler.js');
const taskSchedule = await import('../taskSchedule.js');
const { runScheduledHandler } = await import('../scheduledHandlers/index.js');
const { cosEvents, emitLog } = await import('./cosEvents.js');
const { invalidateCache, updateAppTaskTypeOverride } = await import('../apps.js');

const APP = 'example-app';
const dataPath = (...parts) => join(lazyTempDataRoot('run-after-'), ...parts);
const schedulePath = () => dataPath('cos', 'task-schedule.json');
const record = type => JSON.parse(readFileSync(schedulePath(), 'utf8')).executions[`task:${type}`]?.perApp?.[APP];
const at = time => vi.setSystemTime(new Date(`2026-06-${time}:00Z`));
const daily = hour => ({ type: 'cron', cronExpression: `0 ${hour} * * *`, enabled: true });

/** Every other shipped task type stays disabled, so a tick reads only these. */
function install(tasks, executions = {}, appTypes = Object.keys(tasks), appFields = {}) {
  const disabled = Object.fromEntries(Object.keys(taskSchedule.DEFAULT_TASK_INTERVALS).map(type => [type, { enabled: false }]));
  mkdirSync(dataPath('cos'), { recursive: true });
  writeFileSync(schedulePath(), JSON.stringify({ version: 2, executions, tasks: { ...disabled, ...tasks } }));
  writeFileSync(dataPath('apps.json'), JSON.stringify({ apps: { [APP]: {
    name: 'Example App', repoPath: '/tmp/example-app',
    taskTypeOverrides: Object.fromEntries(appTypes.map(type => [type, { enabled: true }])),
    ...appFields,
  } } }));
  invalidateCache();
}

const tick = async (time) => {
  at(time);
  await queueEligibleImprovementTasks(f.state, { tasks: structuredClone(f.tasks) });
};
const active = () => f.tasks.filter(task => ['pending', 'in_progress'].includes(task.status)).map(task => task.metadata.analysisType);
/** Finish the active run of a type at `time`, then let the store event wake its dependents. */
const finish = async (type, time) => {
  at(time);
  const task = f.tasks.find(row => row.metadata.analysisType === type && row.status !== 'completed');
  task.status = 'completed';
  await queueDependentsOfFinishedTask(task);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  f.tasks = [];
  f.history = [];
  f.beforePersist = null;
  f.prepare = async (taskType, app) => ({
    task: { description: `[Improvement] ${taskType}`, metadata: { app: app.id, analysisType: taskType } },
    pendingPerpetualDispatch: null, skip: null,
  });
});
afterEach(() => vi.useRealTimers());
afterAll(cleanupTempDataRoots);

describe('a scheduled task that runs after another task', () => {
  it('runs daily after a weekly dependency, and waits for it on the shared day', async () => {
    install({
      'do-replan': { type: 'cron', cronExpression: '0 7 * * 1', enabled: true, runAfter: [] },
      'feature-ideas': { ...daily(8), runAfter: ['do-replan'] },
    });

    // 2026-06-01 is a Monday; the replan takes until 09:20.
    for (const monday of ['01', '08']) {
      await tick(`${monday}T07:00`);
      await tick(`${monday}T08:00`);
      await tick(`${monday}T09:00`);
      expect(active()).toEqual(['do-replan']);
      await finish('do-replan', `${monday}T09:20`);
      expect(active()).toEqual(['feature-ideas']);
      await finish('feature-ideas', `${monday}T09:40`);

      for (let day = Number(monday) + 1; day < Number(monday) + 7; day++) {
        const date = String(day).padStart(2, '0');
        await tick(`${date}T07:00`);
        expect(active()).toEqual([]);
        await tick(`${date}T08:00`);
        expect(active()).toEqual(['feature-ideas']);
        await finish('feature-ideas', `${date}T08:30`);
        await tick(`${date}T09:00`);
        expect(active()).toEqual([]);
      }
    }
    expect(record('feature-ideas').count).toBe(14);
    expect(record('do-replan').count).toBe(2);
  });

  // `feature-ideas` precedes `do-replan` in the registry.
  it.each([['do-replan', 'feature-ideas'], ['feature-ideas', 'do-replan']])(
    'runs %s once per day before %s when both share a slot', async (dependency, dependent) => {
      install({ [dependency]: { ...daily(7), runAfter: [] }, [dependent]: { ...daily(7), runAfter: [dependency] } });
      for (const day of ['01', '02', '03', '04']) {
        await tick(`${day}T07:00`);
        expect(active()).toEqual([dependency]);
        await tick(`${day}T07:30`);
        expect(active()).toEqual([dependency]);
        await finish(dependency, `${day}T07:45`);
        expect(active()).toEqual([dependent]);
        await finish(dependent, `${day}T08:15`);
        await tick(`${day}T09:00`);
        expect(active()).toEqual([]);
      }
      expect(record(dependent).count).toBe(4);
      expect(record(dependency).count).toBe(4);
    });

  it('runs once a day at its own slot after a weekly dependency misses its slot', async () => {
    install({
      'do-replan': { type: 'cron', cronExpression: '0 7 * * 1', enabled: true, runAfter: [] },
      'feature-ideas': { ...daily(8), runAfter: ['do-replan'] },
    });

    // Nothing checks at 07:00 on Monday 06-01.
    for (const day of ['01', '02', '03', '04', '05', '06', '07']) {
      await tick(`${day}T08:00`);
      expect(active()).toEqual(['feature-ideas']);
      await finish('feature-ideas', `${day}T08:30`);
      await tick(`${day}T09:00`);
      expect(active()).toEqual([]);
    }

    await tick('08T07:00');
    await tick('08T08:00');
    expect(active()).toEqual(['do-replan']);
    await finish('do-replan', '08T09:20');
    expect(active()).toEqual(['feature-ideas']);
    await finish('feature-ideas', '08T09:40');
    await tick('08T10:00');
    expect(active()).toEqual([]);
    expect(record('feature-ideas').count).toBe(8);
  });

  const block = () => f.tasks.push({ id: 'blocked-replan', status: 'blocked', metadata: { app: APP, analysisType: 'do-replan' } });

  it.each([
    ['is failure-parked', () => {}, { 'task:do-replan': { perApp: { [APP]: { failureParkedAt: '2026-05-31T00:00:00.000Z' } } } }],
    ['is in failure cooldown', async day => {
      at(`${day}T06:30`);
      await taskSchedule.recordTaskTypeFailure('do-replan', APP);
    }, {}],
    ['is held by a blocked task', day => { if (day === '01') block(); }, {}],
  ])('starts at a shared slot when the dependency %s', async (_name, fail, executions) => {
    install({ 'do-replan': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(7), runAfter: ['do-replan'] } }, executions);
    for (const day of ['01', '02', '03']) {
      await fail(day);
      await tick(`${day}T07:00`);
      expect(active()).toEqual(['feature-ideas']);
      await finish('feature-ideas', `${day}T07:30`);
      await tick(`${day}T08:00`);
      expect(active()).toEqual([]);
    }
    expect(record('feature-ideas').count).toBe(3);
  });

  // `repo-sync` runs once for the whole install, and per app where an app enables it.
  it.each([
    ['without', ['feature-ideas']],
    ['with', ['feature-ideas', 'repo-sync']],
  ])('waits for an install-wide run of its dependency, %s an app override', async (_name, appTypes) => {
    install({ 'repo-sync': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(8), runAfter: ['repo-sync'] } }, {}, appTypes);
    const runs = type => f.tasks.filter(task => task.metadata.analysisType === type && task.status !== 'completed');
    for (const day of ['01', '02']) {
      await tick(`${day}T07:00`);
      await tick(`${day}T08:00`);
      expect(runs('repo-sync')).toHaveLength(appTypes.length);
      expect(runs('feature-ideas')).toEqual([]);
      // The install-wide run goes on after the app's own run has finished.
      const installRun = runs('repo-sync').find(task => !task.metadata.app);
      for (const appRun of runs('repo-sync').filter(task => task !== installRun)) appRun.status = 'completed';
      await tick(`${day}T08:30`);
      expect(active()).toEqual(['repo-sync']);
      at(`${day}T09:00`);
      installRun.status = 'completed';
      await queueDependentsOfFinishedTask(installRun);
      expect(active()).toEqual(['feature-ideas']);
      await finish('feature-ideas', `${day}T09:30`);
    }
    expect(record('feature-ideas').count).toBe(2);
  });

  it('ignores another app\'s run of an install-wide dependency', async () => {
    install({ 'repo-sync': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(8), runAfter: ['repo-sync'] } }, {}, ['feature-ideas']);
    f.tasks.push({ id: 'other', status: 'in_progress', metadata: { app: 'other-app', analysisType: 'repo-sync' } });
    at('01T08:00');
    const { createActiveTypeCheck } = await import('./cosImprovementQueuePolicy.js');
    expect(await taskSchedule.shouldRunTask('feature-ideas', APP, { hasActiveTask: createActiveTypeCheck(f.tasks) }))
      .toMatchObject({ shouldRun: true });
  });

  it('runs a chain of three tasks in order', async () => {
    install({
      'do-replan': { ...daily(7), runAfter: [] },
      'feature-ideas': { ...daily(8), runAfter: ['do-replan'] },
      'plan-feature': { ...daily(9), runAfter: ['feature-ideas'] },
    });
    for (const day of ['01', '02']) {
      for (const hour of ['07', '08', '09']) await tick(`${day}T${hour}:00`);
      expect(active()).toEqual(['do-replan']);
      await finish('do-replan', `${day}T09:20`);
      expect(active()).toEqual(['feature-ideas']);
      await finish('feature-ideas', `${day}T09:40`);
      expect(active()).toEqual(['plan-feature']);
      await finish('plan-feature', `${day}T10:00`);
      await tick(`${day}T11:00`);
      expect(active()).toEqual([]);
    }
    expect(record('plan-feature').count).toBe(2);
  });

  it('owes at most one run when the dependency outlasts several slots', async () => {
    install({ 'do-replan': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(8), runAfter: ['do-replan'] } });
    await tick('01T07:00');
    await tick('01T08:00');
    expect(record('feature-ideas').heldSlotAt).toBe('2026-06-01T08:00:00.000Z');
    await tick('02T07:00');
    await tick('02T08:00');
    expect(record('feature-ideas').heldSlotAt).toBe('2026-06-02T08:00:00.000Z');
    await tick('03T07:00');
    // The slot of 06-03 passes without a check, so nothing replaces the held one.
    at('03T08:30');
    expect(await taskSchedule.shouldRunTask('feature-ideas', APP, { hasActiveTask: () => false }))
      .toMatchObject({ shouldRun: false, reason: 'cron-cooldown' });
  });

  it('wakes for its next slot while it waits', async () => {
    install({ 'do-replan': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(8), runAfter: ['do-replan'] } });
    await tick('01T07:00');
    await tick('01T08:00');
    at('01T08:10');
    expect(await taskSchedule.shouldRunTask('feature-ideas', APP, { hasActiveTask: () => true })).toMatchObject({
      reason: 'waiting-on-dependencies', pendingDeps: ['do-replan'], nextRunAt: '2026-06-02T08:00:00.000Z',
    });
  });

  it('reports the dependent as waiting in status while the dependency runs', async () => {
    install({ 'do-replan': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(8), runAfter: ['do-replan'] } });
    await updateAppTaskTypeOverride(APP, 'feature-ideas', { interval: '0 8 * * 1-5' });
    await tick('01T07:00');
    at('01T08:00');
    getCosTasks.mockClear();

    const { tasks } = await taskSchedule.getScheduleStatus();

    expect(getCosTasks).toHaveBeenCalledTimes(1);
    const waiting = { shouldRun: false, reason: 'waiting-on-dependencies' };
    expect(tasks['feature-ideas'].status).toMatchObject(waiting);
    expect(tasks['feature-ideas'].appSchedules).toMatchObject([{ appId: APP, ...waiting }]);
    const upcoming = await taskSchedule.getUpcomingTasks();
    expect(upcoming.find(entry => entry.taskType === 'feature-ideas')).toMatchObject({ status: 'scheduled' });
  });

  it.each([
    ['its cadence', () => taskSchedule.updateTaskInterval('feature-ideas', { cronExpression: '0 8 * * 1-5' })],
    ['its dependencies', () => taskSchedule.updateTaskInterval('feature-ideas', { runAfter: null })],
    ['its enabled state', async () => {
      await taskSchedule.updateTaskInterval('feature-ideas', { enabled: false });
      await taskSchedule.updateTaskInterval('feature-ideas', { enabled: true });
    }],
    ['the app cadence', () => updateAppTaskTypeOverride(APP, 'feature-ideas', { interval: '0 8 * * 1-5' })],
    ['the app enabled state', async () => {
      await updateAppTaskTypeOverride(APP, 'feature-ideas', { enabled: false });
      await updateAppTaskTypeOverride(APP, 'feature-ideas', { enabled: true });
    }],
  ])('drops the held slot when %s changes', async (_name, edit) => {
    install({ 'do-replan': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(8), runAfter: ['do-replan'] } });
    await tick('01T07:00');
    await tick('01T08:00');
    expect(record('feature-ideas').heldSlotAt).toBeTruthy();
    at('01T08:10');
    await edit();
    expect(record('feature-ideas').heldSlotAt).toBeUndefined();
    await finish('do-replan', '01T08:20');
    expect(active()).toEqual([]);
  });

  it('keeps the held slot when an unrelated setting changes', async () => {
    install({ 'do-replan': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(8), runAfter: ['do-replan'] } });
    await tick('01T07:00');
    await tick('01T08:00');
    await taskSchedule.updateTaskInterval('feature-ideas', { ...daily(8), runAfter: ['do-replan'], model: 'example-model' });
    await updateAppTaskTypeOverride(APP, 'feature-ideas', { model: 'example-model' });
    await finish('do-replan', '01T08:20');
    expect(active()).toEqual(['feature-ideas']);
  });

  it('never replays a missed slot of a task without dependencies', async () => {
    install({ 'do-replan': { ...daily(7), runAfter: [] } });
    for (const time of ['01T07:01', '01T08:00', '02T06:59']) await tick(time);
    expect(active()).toEqual([]);
    await tick('02T07:00');
    expect(active()).toEqual(['do-replan']);
  });

  it.each([
    ['its drain parks', { perpetual: true }, app => taskSchedule.parkPerpetual('do-replan', app.id, { reason: 'no-actionable-work' })],
    ['its dispatch has nothing to run', {}, async () => {}],
  ])('starts in the same pass when the dependency finds no work: %s', async (_name, config, settle) => {
    install({ 'do-replan': { ...daily(7), ...config, runAfter: [] }, 'feature-ideas': { ...daily(7), runAfter: ['do-replan'] } });
    const prepare = f.prepare;
    f.prepare = async (taskType, app, ...rest) => {
      if (taskType !== 'do-replan') return prepare(taskType, app, ...rest);
      await settle(app);
      return { task: null, pendingPerpetualDispatch: null, skip: { gate: 'perpetual-work' } };
    };
    for (const day of ['01', '02', '03']) {
      await tick(`${day}T07:00`);
      expect(active()).toEqual(['feature-ideas']);
      await finish('feature-ideas', `${day}T07:30`);
      await tick(`${day}T08:00`);
      expect(active()).toEqual([]);
    }
    expect(record('feature-ideas').count).toBe(3);
  });

  it('tries a released slot once even when nothing is queued for it', async () => {
    install({ 'do-replan': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(7), runAfter: ['do-replan'] } });
    await tick('01T07:00');
    const prepare = f.prepare;
    let attempts = 0;
    f.prepare = async () => { attempts++; return { task: null, pendingPerpetualDispatch: null, skip: { gate: 'precondition' } }; };
    await finish('do-replan', '01T07:20');
    f.prepare = prepare;
    await tick('01T08:00');
    expect(attempts).toBe(1);
    expect(active()).toEqual([]);
  });

  it('waits for the whole drain of a perpetual dependency', async () => {
    install({ 'do-replan': { ...daily(7), perpetual: true, runAfter: [] }, 'feature-ideas': { ...daily(7), runAfter: ['do-replan'] } });
    await tick('01T07:00');
    const [first] = f.tasks;
    // The completion refill runs while the finished task still reads in_progress.
    first.status = 'in_progress';
    at('01T07:20');
    await queueEligibleImprovementTasks(f.state, { tasks: structuredClone(f.tasks) },
      { ignoreTaskId: first.id, perpetualContinuation: { taskType: 'do-replan', appId: APP } });
    first.status = 'completed';
    await queueDependentsOfFinishedTask(first);
    expect(active()).toEqual(['do-replan']);
  });

  it('ignores weekend slots of a weekday-only dependency', async () => {
    install({ 'do-replan': { ...daily(7), weekdaysOnly: true, runAfter: [] }, 'feature-ideas': { ...daily(8), runAfter: ['do-replan'] } });
    await tick('05T07:00'); // Friday
    await finish('do-replan', '05T07:30');
    await tick('05T08:00');
    await finish('feature-ideas', '05T08:30');
    await tick('06T07:00');
    await tick('06T08:00');
    expect(active()).toEqual(['feature-ideas']);
  });

  it('keeps idle review from starting a dependent early', async () => {
    install({ 'do-replan': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(7), runAfter: ['do-replan'] } });
    await tick('01T07:00');
    at('01T07:10');
    const review = () => generateIdleReviewTask(f.state, { isAppEligible: app => app.id === APP });
    expect((await review()).task).toBeNull();
    f.tasks[0].status = 'completed';
    at('01T07:20');
    expect((await review()).task.metadata.analysisType).toBe('feature-ideas');
  });
});

// #25497: every evaluation of a "Run after" task is told what is running.
describe('"Run after" outside the queue pass', () => {
  const running = () => f.tasks.push({ id: 'replan', status: 'in_progress', metadata: { app: APP, analysisType: 'do-replan' } });
  const pair = dependent => install({ 'do-replan': { ...daily(7), runAfter: [] }, [dependent]: { ...daily(8), runAfter: ['do-replan'] } });

  it('refuses to evaluate the task without that answer', async () => {
    pair('feature-ideas');
    for (const evaluate of [
      () => taskSchedule.shouldRunTask('feature-ideas', APP),
      () => taskSchedule.shouldContinuePerpetualDrain('feature-ideas', APP),
      () => taskSchedule.getDueTasks(APP),
    ]) await expect(evaluate()).rejects.toThrow('hasActiveTask is required');
  });

  it('holds the maintainer\'s drain gate while the dependency runs', async () => {
    pair('claim-issue');
    running();
    at('01T08:00');
    const hasActiveTask = await taskSchedule.loadActiveTypeCheck();
    expect(await taskSchedule.shouldContinuePerpetualDrain('claim-issue', APP, { hasActiveTask }))
      .toMatchObject({ shouldRun: false, reason: 'waiting-on-dependencies', pendingDeps: ['do-replan'] });
  });

  it('claims a programmatic clock slot only once the dependency has finished', async () => {
    install({ 'do-replan': { ...daily(7), runAfter: [] }, 'quality-audit-batch': { ...daily(8), runAfter: ['do-replan'] } });
    at('01T08:00');
    const claim = hasActiveTask => taskSchedule.claimProgrammaticCron('quality-audit-batch', Date.now(), { hasActiveTask });
    expect(await claim(() => true)).toBeNull();
    expect(await claim(() => false)).not.toBeNull();
  });

  it('dispatches due programmatic handlers beside an app task once their dependency has finished', async () => {
    const afterReplan = { ...daily(8), runAfter: ['do-replan'] };
    install({
      'do-replan': { ...daily(7), runAfter: [] }, 'feature-ideas': { ...daily(8), runAfter: [] },
      'quality-audit-batch': afterReplan, 'music-video-autopilot': afterReplan,
    }, {}, ['do-replan', 'feature-ideas']);
    await tick('01T07:00');
    await finish('do-replan', '01T07:30');
    runScheduledHandler.mockClear();

    await tick('01T08:00');

    expect(runScheduledHandler.mock.calls.map(([run]) => run.taskType).sort())
      .toEqual(['music-video-autopilot', 'quality-audit-batch']);
    expect(active()).toEqual(['feature-ideas']);
  });

  it('logs why a due quality batch did not start where the Chief of Staff log shows it', async () => {
    install({ 'quality-audit-batch': daily(8) });
    runScheduledHandler.mockResolvedValueOnce({ dispatched: false, reason: 'Choose a provider and model' });
    emitLog.mockClear();

    await tick('01T08:00');

    await vi.waitFor(() => expect(emitLog.mock.calls.filter(([, message]) => message.startsWith('quality-audit-batch:')))
      .toEqual([['info', 'quality-audit-batch: Choose a provider and model']]));
  });

  // Goes through the registered list, so a new programmatic type without a clock run fails here.
  it.each(PROGRAMMATIC_SCHEDULED_TASK_TYPES)('starts %s once at its clock time with its saved settings', async taskType => {
    const { taskMetadata } = taskSchedule.DEFAULT_TASK_INTERVALS[taskType];
    install({ [taskType]: { ...daily(8), taskMetadata, providerId: 'example-provider', model: 'example-model', effort: 'low' } });
    at('01T07:30');
    expect((await taskSchedule.getScheduleStatus()).tasks[taskType].status.nextRunAt).toBe('2026-06-01T08:00:00.000Z');
    expect((await taskSchedule.getUpcomingTasks()).map(row => row.taskType)).toEqual([taskType]);
    runScheduledHandler.mockClear();

    await Promise.all([tick('01T08:00'), tick('01T08:00')]);
    await tick('01T08:00');

    expect(runScheduledHandler).toHaveBeenCalledExactlyOnceWith({
      taskType, params: taskMetadata,
      job: { providerId: 'example-provider', model: 'example-model', effort: 'low', executionOptions: undefined },
    });
    expect(f.tasks).toEqual([]);
  });

  it('starts no programmatic task that has no clock time', async () => {
    install(Object.fromEntries(PROGRAMMATIC_SCHEDULED_TASK_TYPES.map(type => [type, { type: 'on-demand', enabled: true }])));
    runScheduledHandler.mockClear();
    await tick('01T08:00');
    expect(runScheduledHandler).not.toHaveBeenCalled();
  });

  it('does not hold the scheduler while a programmatic run works', async () => {
    install({ 'universe-bible-describe': daily(8), 'feature-ideas': { ...daily(8), runAfter: [] } }, {}, ['feature-ideas']);
    let finishRun;
    runScheduledHandler.mockReturnValueOnce(new Promise(resolve => { finishRun = resolve; }));
    await tick('01T08:00');
    expect(active()).toEqual(['feature-ideas']);
    finishRun({ dispatched: true, summary: 'Described 1 bible entry' });
  });

  it.each([['same time', 8], ['later time', 9]])('waits at the %s until a programmatic dependency has ended', async (_name, hour) => {
    install({ 'universe-bible-describe': daily(8), 'universe-bible-images': { ...daily(hour), runAfter: ['universe-bible-describe'] } });
    const started = () => runScheduledHandler.mock.calls.map(([run]) => run.taskType);
    runScheduledHandler.mockClear();
    cosEvents.emit.mockClear();
    let finishRun;
    runScheduledHandler.mockReturnValueOnce(new Promise(resolve => { finishRun = resolve; }));
    for (const time of ['01T08:00', '01T08:20', '01T09:00', '01T09:20']) await tick(time);
    expect(started()).toEqual(['universe-bible-describe']);

    finishRun({ dispatched: true, summary: 'Described 10 bible entries' });
    const ended = ['schedule:programmatic-finished', { taskType: 'universe-bible-describe' }];
    await vi.waitFor(() => expect(cosEvents.emit.mock.calls).toContainEqual(ended));
    // What cos.js does on that event.
    await queueDependentsOfFinishedTask({ metadata: { analysisType: ended[1].taskType } });

    expect(started()).toEqual(['universe-bible-describe', 'universe-bible-images']);
  });

  it('claims a claim-issue batch slot only once the dependency has finished', async () => {
    install({
      'do-replan': { ...daily(7), runAfter: [] },
      'claim-issue': { ...daily(8), runAfter: ['do-replan'], taskMetadata: { parallelClaimBatches: true, swarmCount: 6 } },
    });
    at('01T08:00');
    const claim = hasActiveTask => taskSchedule.claimIssueBatchCron(APP, Date.now(), { hasActiveTask });
    expect(await claim(() => true)).toBe(false);
    expect(await claim(() => false)).toBe(true);
  });
});

// #25599: a queued or running dependency holds its dependents whatever its cadence.
describe('"Run after" an on-demand dependency', () => {
  const manual = { type: 'on-demand', enabled: true, runAfter: [] };
  const drain = { ...manual, perpetual: true };
  const run = (status = 'in_progress') => f.tasks.push({ id: 'replan', status, metadata: { app: APP, analysisType: 'do-replan' } });

  it('waits at the clock slot and starts when the run finishes', async () => {
    install({ 'do-replan': manual, 'feature-ideas': { ...daily(8), runAfter: ['do-replan'] } });
    run('pending');
    await tick('01T08:00');
    expect(active()).toEqual(['do-replan']);
    await finish('do-replan', '01T09:20');
    expect(active()).toEqual(['feature-ideas']);
  });

  it('holds the maintainer\'s drain gate while the run is active, then releases it', async () => {
    install({ 'do-replan': manual, 'claim-issue': { ...drain, runAfter: ['do-replan'] } });
    run();
    at('01T08:00');
    const gate = async () => taskSchedule.shouldContinuePerpetualDrain('claim-issue', APP,
      { hasActiveTask: await taskSchedule.loadActiveTypeCheck() });
    expect(await gate()).toMatchObject({ reason: 'waiting-on-dependencies', pendingDeps: ['do-replan'] });
    f.tasks[0].status = 'completed';
    expect(await gate()).toMatchObject({ shouldRun: true, reason: 'perpetual-drain' });
  });

  it.each([
    ['blocked', manual, () => run('blocked')],
    ['cancelled', manual, () => run('cancelled')],
    ['deleted', manual, () => {}],
    ['disabled', { ...manual, enabled: false }, () => run()],
    ['renamed or removed', undefined, () => run()],
    ['disabled for the app', manual, async () => {
      run();
      await updateAppTaskTypeOverride(APP, 'do-replan', { enabled: false });
    }],
  ])('does not wait for a dependency that is %s', async (name, config, arrange) => {
    install({ ...(config && { 'do-replan': config }), 'feature-ideas': { ...daily(8), runAfter: ['do-replan'] } },
      {}, ['do-replan', 'feature-ideas']);
    if (name === 'renamed or removed') {
      const stored = JSON.parse(readFileSync(schedulePath(), 'utf8'));
      stored.tasks['feature-ideas'].runAfter = ['no-such-task'];
      writeFileSync(schedulePath(), JSON.stringify(stored));
    }
    await arrange();
    await tick('01T08:00');
    expect(active()).toContain('feature-ideas');
  });

  it('resumes an automatic drain as soon as the run finishes', async () => {
    install({ 'do-replan': manual, 'feature-ideas': { ...drain, runAfter: ['do-replan'] } });
    run();
    await tick('01T08:00');
    expect(active()).toEqual(['do-replan']);
    await finish('do-replan', '01T08:20');
    expect(active()).toEqual(['feature-ideas']);
  });

  it('resumes a clock drain that was refused between two hops, without waiting for the next slot', async () => {
    install({ 'do-replan': manual, 'feature-ideas': { ...daily(8), perpetual: true, runAfter: ['do-replan'] } });
    await tick('01T08:00');
    const [first] = f.tasks;
    first.status = 'in_progress';
    run();
    at('01T08:20');
    await queueEligibleImprovementTasks(f.state, { tasks: structuredClone(f.tasks) },
      { ignoreTaskId: first.id, perpetualContinuation: { taskType: 'feature-ideas', appId: APP } });
    first.status = 'completed';
    await queueDependentsOfFinishedTask(first);
    expect(active()).toEqual(['do-replan']);
    expect(record('feature-ideas').heldSlotAt).toBe('2026-06-01T08:00:00.000Z');

    await finish('do-replan', '01T09:00');
    expect(active()).toEqual(['feature-ideas']);
    expect(record('feature-ideas').heldSlotAt).toBeUndefined();
  });

  it('shows a waiting drain on the card, the drawer and Upcoming', async () => {
    install({ 'do-replan': manual, 'feature-ideas': { ...drain, runAfter: ['do-replan'] } });
    run();
    at('01T08:00');
    const waiting = { shouldRun: false, reason: 'waiting-on-dependencies', pendingDeps: ['do-replan'] };

    const { tasks } = await taskSchedule.getScheduleStatus();
    expect(tasks['feature-ideas'].status).toMatchObject(waiting);
    const hasActiveTask = await taskSchedule.loadActiveTypeCheck();
    const verdict = await taskSchedule.shouldRunTask('feature-ideas', null, { hasActiveTask });
    expect(await taskSchedule.viewedScheduleStatus('feature-ideas', tasks['feature-ideas'], verdict, { hasActiveTask }))
      .toMatchObject(waiting);
    // Nothing gives a waiting drain a time, so Upcoming promises none.
    expect((await taskSchedule.getUpcomingTasks()).map(entry => entry.taskType)).not.toContain('feature-ideas');
  });

  it('does not show a task as waiting when only another app runs the dependency', async () => {
    install({ 'do-replan': manual, 'feature-ideas': { ...drain, runAfter: ['do-replan'] } });
    f.tasks.push({ id: 'elsewhere', status: 'in_progress', metadata: { app: 'other-app', analysisType: 'do-replan' } });
    at('01T08:00');

    const { tasks } = await taskSchedule.getScheduleStatus();

    expect(tasks['feature-ideas'].status).toMatchObject({ shouldRun: true, reason: 'perpetual-drain' });
  });

  it('shows a clock drain with a held slot as waiting after its minute', async () => {
    install({ 'do-replan': manual, 'feature-ideas': { ...daily(8), perpetual: true, runAfter: ['do-replan'] } },
      { 'task:feature-ideas': { perApp: { [APP]: { heldSlotAt: '2026-06-01T08:00:00.000Z' } } } });
    run();
    at('01T08:20');

    const { tasks } = await taskSchedule.getScheduleStatus();

    expect(tasks['feature-ideas'].status)
      .toMatchObject({ shouldRun: false, reason: 'waiting-on-dependencies', nextRunAt: '2026-06-02T08:00:00.000Z' });
    expect(tasks['feature-ideas'].status.idleUntil).toBeUndefined();
  });

  // The global check reads the dependency's global cadence; only the app's own has the slot.
  it('shows a drain as waiting when only its app is held', async () => {
    install({ 'do-replan': manual, 'feature-ideas': { ...drain, runAfter: ['do-replan'] } }, {}, ['do-replan', 'feature-ideas']);
    await updateAppTaskTypeOverride(APP, 'do-replan', { interval: '0 8 * * *' });
    at('01T08:00');

    const { tasks } = await taskSchedule.getScheduleStatus();

    expect(tasks['feature-ideas'].status)
      .toMatchObject({ shouldRun: false, reason: 'waiting-on-dependencies', pendingDeps: ['do-replan'] });
  });
});

describe('shared schedule snapshot across a multi-app tick', () => {
  it('reads task-schedule.json once across install-wide and per-app due checks', async () => {
    const disabled = Object.fromEntries(Object.keys(taskSchedule.DEFAULT_TASK_INTERVALS).map(type => [type, { enabled: false }]));
    const enabledTypes = ['security', 'error-handling', 'feature-ideas', 'do-replan'];
    const tasks = Object.fromEntries(enabledTypes.map(type => [type, { type: 'on-demand', enabled: true }]));
    mkdirSync(dataPath('cos'), { recursive: true });
    writeFileSync(schedulePath(), JSON.stringify({ version: 2, executions: {}, tasks: { ...disabled, ...tasks } }));

    const apps = Object.fromEntries(['app-1', 'app-2', 'app-3', 'app-4', 'app-5'].map(id => [id, {
      name: `App ${id}`, repoPath: `/tmp/${id}`,
      taskTypeOverrides: Object.fromEntries(enabledTypes.map(type => [type, { enabled: true }])),
    }]));
    writeFileSync(dataPath('apps.json'), JSON.stringify({ apps }));
    invalidateCache();
    // Prime one-time schema normalization on disk before measuring steady-state tick reads.
    await taskSchedule.loadSchedule();

    readJSONFile.mockClear();
    await tick('01T08:00');

    const scheduleReads = readJSONFile.mock.calls.filter(([filePath]) => String(filePath).endsWith('task-schedule.json'));
    expect(scheduleReads).toHaveLength(1);
  });
});

describe('clocked upstream contributions use single pinned claims', () => {
  const settings = { parallelClaimBatches: true, swarmCount: 6 };
  const appFields = {
    contributionMode: 'upstream',
    taskTypeOverrides: { 'claim-issue': { enabled: true, taskMetadata: { swarmCount: 4 } } },
  };
  const pin = { originId: 10, upstreamId: 20, originRepo: 'github.com/fork/repo', upstreamRepo: 'github.com/upstream/repo', baseBranch: 'main' };
  const installClaim = () => install({ 'claim-issue': { ...daily(7), taskMetadata: settings } }, {}, ['claim-issue'], appFields);
  const preparePinned = () => vi.fn(async (taskType, app) => ({ task: {
    description: 'Claim verified upstream issue 17', metadata: {
      app: app.id, analysisType: taskType, claimFlow: true, claimTarget: '17',
      contributionModeAtQueue: 'upstream', contributionTargetAtQueue: pin,
    },
  }, pendingPerpetualDispatch: null, skip: null }));

  it('queues one ordinary pinned claim on its cron slot despite stored swarm preferences, without probing the batch lane', async () => {
    installClaim();
    const prep = preparePinned();
    f.prepare = prep;
    const cpu = vi.spyOn(await import('../../lib/cos/scheduledClaimCpuAdmission.js'), 'scheduledClaimCpuHoldReason').mockReturnValue(null);
    const tracker = vi.spyOn(await import('../../lib/workTracker.js'), 'resolveAppForgeTarget').mockResolvedValue({ tracker: 'github' });
    const forge = vi.spyOn(await import('../forgeExecOptions.js'), 'resolveForgeExecOptions').mockResolvedValue({ env: {} });
    const work = vi.spyOn(await import('../perpetualWork.js'), 'detectActionableWork').mockResolvedValue({ actionable: true, candidates: [{ number: 17 }] });
    try {
      await tick('01T07:00');
      expect(prep).toHaveBeenCalledOnce();
      expect(f.tasks).toEqual([expect.objectContaining({
        metadata: expect.objectContaining({
          app: APP, claimTarget: '17', contributionModeAtQueue: 'upstream', contributionTargetAtQueue: pin,
          scheduledClaimCronAt: '2026-06-01T07:00:00.000Z',
        }),
      })]);
      expect(f.tasks[0].metadata).not.toHaveProperty('swarmCount');
      expect(f.tasks[0].metadata).not.toHaveProperty('scheduledClaimBatchAt');
      expect(tracker).not.toHaveBeenCalled();
      expect(work).not.toHaveBeenCalled();
      await tick('01T07:10');
      expect(f.tasks).toHaveLength(1);
      expect(record('claim-issue')).toMatchObject({ count: 1 });
      expect(JSON.parse(readFileSync(schedulePath(), 'utf8')).tasks['claim-issue'].taskMetadata).toMatchObject(settings);
      expect(JSON.parse(readFileSync(dataPath('apps.json'), 'utf8')).apps[APP].taskTypeOverrides['claim-issue'].taskMetadata.swarmCount).toBe(4);
    } finally {
      for (const mock of [cpu, tracker, forge, work]) mock.mockRestore();
    }
  });

  it('allows idle review to prepare the due upstream single claim instead of deferring to the batch lane', async () => {
    installClaim();
    const prep = preparePinned();
    f.prepare = prep;
    at('01T07:00');
    await (await import('../appActivity.js')).updateAppActivity(APP, { activeAgentId: null, lastReviewedAt: null });
    const result = await generateIdleReviewTask(f.state, { isAppEligible: app => app.id === APP });
    expect(result.task?.metadata).toMatchObject({ claimTarget: '17', contributionTargetAtQueue: pin });
    expect(result.task.metadata).not.toHaveProperty('swarmCount');
    expect(prep).toHaveBeenCalledOnce();
  });
});

describe('clocked claim CPU deferral with the real schedule store', () => {
  it('a racing queue pass cannot release an in-flight provisional slot', async () => {
    const slotAt = '2026-06-01T07:00:00.000Z';
    const previous = { lastRun: '2026-05-31T07:00:00.000Z', count: 1 };
    install({ 'claim-issue': { ...daily(7), taskMetadata: { parallelClaimBatches: true, swarmCount: 6 } } }, {
      'task:claim-issue': { ...previous, perApp: { [APP]: { ...previous, heldSlotAt: slotAt } } },
    });
    const originalConfig = f.state.config;
    f.state.config = { ...originalConfig, maxConcurrentAgents: 3, maxConcurrentAgentsPerProject: 2 };
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.prepare = async (taskType, app) => {
      entered.resolve();
      await release.promise;
      return { task: { description: 'Claim swarm', metadata: { app: app.id, analysisType: taskType, claimFlow: true, swarmCount: 6 } } };
    };
    const cpu = vi.spyOn(await import('../../lib/cos/scheduledClaimCpuAdmission.js'), 'scheduledClaimCpuHoldReason').mockReturnValue(null);
    const tracker = vi.spyOn(await import('../../lib/workTracker.js'), 'resolveAppForgeTarget').mockResolvedValue({ tracker: 'github' });
    const forge = vi.spyOn(await import('../forgeExecOptions.js'), 'resolveForgeExecOptions').mockResolvedValue({ env: {} });
    const work = vi.spyOn(await import('../perpetualWork.js'), 'detectActionableWork').mockResolvedValue({ actionable: true, candidates: [{ number: 17 }] });
    let first;
    try {
      first = tick('01T07:30');
      await entered.promise;
      const reservation = record('claim-issue').claimBatchReservation;
      expect(reservation).toBeTruthy();
      await tick('01T07:31');
      expect(record('claim-issue')).toEqual({ ...previous, heldSlotAt: slotAt, claimBatchReservation: reservation });
      expect(work).toHaveBeenCalledOnce();
      expect(active()).toEqual([]);
      release.resolve();
      await first;
      expect(active()).toEqual(['claim-issue']);
      expect(record('claim-issue')).toEqual({ lastRun: '2026-06-01T07:30:00.000Z', count: 2 });
    } finally {
      release.resolve();
      await first?.catch(() => {});
      f.state.config = originalConfig;
      for (const mock of [cpu, tracker, forge, work]) mock.mockRestore();
    }
  });

  it.each([false, true])('reconciles a saved, completed swarm after process interruption without replay or double accounting (already accounted=%s)', async alreadyAccounted => {
    const slotAt = '2026-06-01T07:00:00.000Z';
    const previous = alreadyAccounted ? { lastRun: '2026-06-01T07:20:00.000Z', count: 2 }
      : { lastRun: '2026-05-31T07:00:00.000Z', count: 1 };
    install({ 'claim-issue': { ...daily(7), taskMetadata: { parallelClaimBatches: true, swarmCount: 6 } } }, {
      'task:claim-issue': {
        ...previous, perApp: { [APP]: { ...previous, heldSlotAt: slotAt, claimBatchReservation: 'old-process-receipt' } },
      },
    });
    const historicalId = `sys-claim-batch-${APP.slice(0, 8)}-${Date.parse(slotAt).toString(36)}`;
    f.history = [{ id: historicalId, status: 'completed',
      metadata: { app: APP, analysisType: 'claim-issue', claimFlow: true, swarmCount: 6, scheduledClaimBatchAt: slotAt } }];
    const cpu = vi.spyOn(await import('../../lib/cos/scheduledClaimCpuAdmission.js'), 'scheduledClaimCpuHoldReason').mockReturnValue(null);
    const work = vi.spyOn(await import('../perpetualWork.js'), 'detectActionableWork').mockResolvedValue({ actionable: true, candidates: [{ number: 17 }] });
    vi.mocked(cosEvents.emit).mockClear();
    try {
      await tick('01T07:30');
      const expected = { lastRun: alreadyAccounted ? previous.lastRun : '2026-06-01T07:30:00.000Z', count: 2 };
      expect(record('claim-issue')).toEqual(expected);
      expect(JSON.parse(readFileSync(schedulePath(), 'utf8')).executions['task:claim-issue']).toMatchObject(expected);
      expect(active()).toEqual([]);
      expect(work).not.toHaveBeenCalled();
      expect(cosEvents.emit).not.toHaveBeenCalledWith('cos:dequeue-requested');
      await tick('01T07:40');
      expect(record('claim-issue')).toEqual(expected);
      expect(active()).toEqual([]);
    } finally {
      cpu.mockRestore();
      work.mockRestore();
    }
  });

  it.each(['manual execution', 'cadence edit'])('does not persist work after a %s supersedes its provisional clock receipt', async superseder => {
    const slotAt = '2026-06-01T07:00:00.000Z';
    const previous = { lastRun: '2026-05-31T07:00:00.000Z', count: 1 };
    install({ 'claim-issue': { ...daily(7), taskMetadata: { parallelClaimBatches: true, swarmCount: 6 } } }, {
      'task:claim-issue': { ...previous, perApp: { [APP]: { ...previous, heldSlotAt: slotAt } } },
    });
    const originalConfig = f.state.config;
    f.state.config = { ...originalConfig, maxConcurrentAgents: 3, maxConcurrentAgentsPerProject: 2 };
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.prepare = async (taskType, app) => {
      entered.resolve();
      await release.promise;
      return { task: { description: 'Claim swarm', metadata: { app: app.id, analysisType: taskType, claimFlow: true, swarmCount: 6 } } };
    };
    const cpu = vi.spyOn(await import('../../lib/cos/scheduledClaimCpuAdmission.js'), 'scheduledClaimCpuHoldReason').mockReturnValue(null);
    const tracker = vi.spyOn(await import('../../lib/workTracker.js'), 'resolveAppForgeTarget').mockResolvedValue({ tracker: 'github' });
    const forge = vi.spyOn(await import('../forgeExecOptions.js'), 'resolveForgeExecOptions').mockResolvedValue({ env: {} });
    const work = vi.spyOn(await import('../perpetualWork.js'), 'detectActionableWork').mockResolvedValue({ actionable: true, candidates: [{ number: 17 }] });
    vi.mocked(cosEvents.emit).mockClear();
    let first;
    try {
      first = tick('01T07:30');
      await entered.promise;
      expect(record('claim-issue').claimBatchReservation).toBeTruthy();
      if (superseder === 'manual execution') {
        at('01T07:31');
        await taskSchedule.recordExecution('task:claim-issue', APP);
      } else {
        await updateAppTaskTypeOverride(APP, 'claim-issue', { interval: '0 8 * * *' });
      }
      release.resolve();
      await first;
      expect(active()).toEqual([]);
      expect(cosEvents.emit).not.toHaveBeenCalledWith('cos:dequeue-requested');
      const expected = superseder === 'manual execution' ? { lastRun: '2026-06-01T07:31:00.000Z', count: 2 } : previous;
      expect(record('claim-issue')).toEqual(expected);
      expect(JSON.parse(readFileSync(schedulePath(), 'utf8')).executions['task:claim-issue']).toMatchObject(expected);
    } finally {
      release.resolve();
      await first?.catch(() => {});
      f.state.config = originalConfig;
      for (const mock of [cpu, tracker, forge, work]) mock.mockRestore();
    }
  });

  it('fails closed if interrupted after consuming the receipt but before saving a batch, as the original scheduler did', async () => {
    const slotAt = '2026-06-01T07:00:00.000Z';
    const previous = { lastRun: '2026-05-31T07:00:00.000Z', count: 1 };
    install({ 'claim-issue': { ...daily(7), taskMetadata: { parallelClaimBatches: true, swarmCount: 6 } } }, {
      'task:claim-issue': { ...previous, perApp: { [APP]: { ...previous, heldSlotAt: slotAt } } },
    });
    const originalConfig = f.state.config;
    f.state.config = { ...originalConfig, maxConcurrentAgents: 3, maxConcurrentAgentsPerProject: 2 };
    f.prepare = async (taskType, app) => ({
      task: { description: 'Claim swarm', metadata: { app: app.id, analysisType: taskType, claimFlow: true, swarmCount: 6 } },
    });
    const cpu = vi.spyOn(await import('../../lib/cos/scheduledClaimCpuAdmission.js'), 'scheduledClaimCpuHoldReason').mockReturnValue(null);
    const tracker = vi.spyOn(await import('../../lib/workTracker.js'), 'resolveAppForgeTarget').mockResolvedValue({ tracker: 'github' });
    const forge = vi.spyOn(await import('../forgeExecOptions.js'), 'resolveForgeExecOptions').mockResolvedValue({ env: {} });
    const work = vi.spyOn(await import('../perpetualWork.js'), 'detectActionableWork').mockResolvedValue({ actionable: true, candidates: [{ number: 17 }] });
    try {
      f.beforePersist = () => {
        expect(record('claim-issue')).toEqual({ lastRun: '2026-06-01T07:30:00.000Z', count: 2 });
        throw new Error('synthetic interrupted save');
      };
      await expect(tick('01T07:30')).rejects.toThrow('synthetic interrupted save');
      f.beforePersist = null;
      await tick('01T07:40');
      expect(active()).toEqual([]);
      expect(record('claim-issue')).toEqual({ lastRun: '2026-06-01T07:30:00.000Z', count: 2 });
      expect(work).toHaveBeenCalledOnce();
    } finally {
      f.state.config = originalConfig;
      for (const mock of [cpu, tracker, forge, work]) mock.mockRestore();
    }
  });

  it('preserves an existing dependency-held slot and counts the recovered batch once', async () => {
    const slotAt = '2026-06-01T07:00:00.000Z';
    const previous = { lastRun: '2026-05-31T07:00:00.000Z', count: 1 };
    install({ 'claim-issue': { ...daily(7), taskMetadata: { parallelClaimBatches: true, swarmCount: 6 } } }, {
      'task:claim-issue': { ...previous, perApp: { [APP]: { ...previous, heldSlotAt: slotAt } } },
    });
    const originalConfig = f.state.config;
    f.state.config = { ...originalConfig, maxConcurrentAgents: 3, maxConcurrentAgentsPerProject: 2 };
    f.prepare = async (taskType, app) => ({
      task: { description: 'Claim swarm', metadata: { app: app.id, analysisType: taskType, claimFlow: true, swarmCount: 6 } },
      pendingPerpetualDispatch: null,
    });
    const cpu = vi.spyOn(await import('../../lib/cos/scheduledClaimCpuAdmission.js'), 'scheduledClaimCpuHoldReason');
    const tracker = vi.spyOn(await import('../../lib/workTracker.js'), 'resolveAppForgeTarget').mockResolvedValue({ tracker: 'github' });
    const forge = vi.spyOn(await import('../forgeExecOptions.js'), 'resolveForgeExecOptions').mockResolvedValue({ env: {} });
    const work = vi.spyOn(await import('../perpetualWork.js'), 'detectActionableWork').mockResolvedValue({ actionable: true, candidates: [{ number: 17 }] });
    try {
      cpu.mockReturnValueOnce(null).mockReturnValueOnce(null).mockReturnValueOnce(null).mockReturnValue('CPU remains overloaded');
      await tick('01T07:30');
      expect(work).toHaveBeenCalledOnce();
      expect(active()).toEqual([]);
      expect(record('claim-issue')).toEqual({ ...previous, heldSlotAt: slotAt });
      expect(JSON.parse(readFileSync(schedulePath(), 'utf8')).executions['task:claim-issue']).toMatchObject(previous);

      cpu.mockReturnValue(null);
      await tick('01T07:40');
      expect(active()).toEqual(['claim-issue']);
      expect(f.tasks[0].metadata.scheduledClaimBatchAt).toBe(slotAt);
      expect(record('claim-issue')).toEqual({ lastRun: '2026-06-01T07:40:00.000Z', count: 2 });
      expect(JSON.parse(readFileSync(schedulePath(), 'utf8')).executions['task:claim-issue']).toMatchObject({ lastRun: '2026-06-01T07:40:00.000Z', count: 2 });
      await tick('01T08:00');
      expect(active()).toEqual(['claim-issue']);
      expect(record('claim-issue').count).toBe(2);
    } finally {
      f.state.config = originalConfig;
      for (const mock of [cpu, tracker, forge, work]) mock.mockRestore();
    }
  });
});

describe('Stitch completion-relative cron hold', () => {
  it('retains a clock occurrence through repeated local deferrals and queues at the exact completion-relative deadline', async () => {
    const type = 'stitch-evaluation';
    install({ [type]: { type: 'cron', cronExpression: '0 */2 * * *', enabled: true } });
    const completionAt = Date.parse('2026-06-01T09:35:00Z');
    const generate = f.prepare;
    let preparations = 0;
    f.prepare = async (...args) => {
      preparations++;
      if (Date.now() < completionAt + 120 * 60_000) return { task: null, skip: { gate: 'stitch-evaluation-deferred', reason: 'stitch-evaluation-cooldown' } };
      return generate(...args);
    };
    await tick('01T10:00');
    expect(record(type)).toMatchObject({ heldSlotAt: '2026-06-01T10:00:00.000Z' });
    expect(record(type).lastSkipAt).toBeUndefined();
    await tick('01T11:34');
    expect(active()).toEqual([]);
    expect(record(type).heldSlotAt).toBe('2026-06-01T10:00:00.000Z');
    await tick('01T11:35');
    expect(active()).toEqual([type]);
    expect(record(type)).toMatchObject({ count: 1, lastRun: '2026-06-01T11:35:00.000Z' });
    expect(record(type).heldSlotAt).toBeUndefined();
    await tick('01T11:36');
    expect(preparations).toBe(3);
  });

  it('holds a rank-preparing clock occurrence without blocking another due improvement and queues it after readiness', async () => {
    const type = 'stitch-evaluation';
    install({ [type]: daily(10), 'feature-ideas': { ...daily(10), runAfter: [] } });
    let preparing = true;
    const generate = f.prepare;
    f.prepare = async (...args) => args[0] === type && preparing
      ? { task: null, skip: { gate: 'stitch-evaluation-deferred', reason: 'stitch-evaluation-preparing' } }
      : generate(...args);
    await tick('01T10:00');
    expect(active()).toEqual(['feature-ideas']);
    expect(record(type)).toMatchObject({ heldSlotAt: '2026-06-01T10:00:00.000Z' });
    expect(record(type).lastSkipAt).toBeUndefined();
    preparing = false;
    await tick('01T10:09');
    expect(active()).toContain(type);
    expect(record(type)).toMatchObject({ count: 1, lastRun: '2026-06-01T10:09:00.000Z' });
  });

  it('leaves a manual Stitch request to its durable Priority 0 preflight instead of stealing it in idle review', async () => {
    const type = 'stitch-evaluation';
    install({ [type]: { type: 'on-demand', enabled: true } });
    const request = { id: 'manual-stitch-ranks', taskType: type, appId: APP, origin: 'user', requestedAt: '2026-06-30T10:00:00.000Z' };
    const schedule = JSON.parse(readFileSync(schedulePath(), 'utf8'));
    writeFileSync(schedulePath(), JSON.stringify({ ...schedule, onDemandRequests: [request] }));
    at('30T10:00');
    expect((await taskSchedule.getOnDemandRequests()).map(row => row.id)).toContain(request.id);
    await (await import('../appActivity.js')).updateAppActivity(APP, { activeAgentId: null, lastReviewedAt: null });
    expect((await generateIdleReviewTask(f.state, { isAppEligible: app => app.id === APP })).task).toBeNull();
    expect((await taskSchedule.getOnDemandRequests()).map(row => row.id)).toContain(request.id);
    expect(record(type)).toBeUndefined();
  });

  it('preserves a due occurrence first encountered by idle review', async () => {
    const type = 'stitch-evaluation';
    install({ [type]: { type: 'cron', cronExpression: '0 */2 * * *', enabled: true } });
    const generate = f.prepare;
    f.prepare = async () => ({ task: null, skip: { gate: 'stitch-evaluation-deferred', reason: 'stitch-evaluation-cooldown' } });
    at('30T10:00');
    await (await import('../appActivity.js')).updateAppActivity(APP, { activeAgentId: null, lastReviewedAt: null });
    expect((await generateIdleReviewTask(f.state, { isAppEligible: app => app.id === APP })).task).toBeNull();
    expect(record(type).heldSlotAt).toBe('2026-06-30T10:00:00.000Z');
    f.prepare = generate;
    await tick('30T10:35');
    expect(active()).toEqual([type]);
    expect(record(type).heldSlotAt).toBeUndefined();
  });

  it('holds an occurrence while the previous app evaluation is still running', async () => {
    const type = 'stitch-evaluation';
    install({ [type]: { type: 'cron', cronExpression: '0 */2 * * *', enabled: true } });
    f.tasks.push({ id: 'previous-evaluation', status: 'in_progress', metadata: { app: APP, analysisType: type } });
    await tick('01T10:00');
    expect(record(type).heldSlotAt).toBe('2026-06-01T10:00:00.000Z');
    f.tasks[0].status = 'completed';
    await tick('01T10:30');
    expect(active()).toEqual([type]);
    expect(record(type).heldSlotAt).toBeUndefined();
  });
});
