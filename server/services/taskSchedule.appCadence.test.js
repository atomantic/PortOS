/**
 * An app's own cadence on a perpetual task (#25242), through the real schedule
 * and app stores on a temp data root.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';
import { registerLateBoundService } from '../lib/lateBoundServices.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-app-cadence-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
vi.mock('./cos/cosEvents.js', () => ({ cosEvents: { emit: vi.fn(), on: vi.fn() }, emitLog: vi.fn() }));

registerLateBoundService('taskSchedulePerpetual', () => import('./taskSchedulePerpetual.js'));

const { queueEligibleImprovementTasks } = await import('./cos/cosImprovementTasks.js');
const { updateTaskInterval, parkPerpetual, getPerpetualParkInfo, recordExecution, getUpcomingTasks, getScheduleStatus } = await import('./taskSchedule.js');
const { updateAppTaskTypeOverride, invalidateCache } = await import('./apps.js');
const { updateSchedule } = await import('./taskScheduleStore.js');
const { parseCronToNextRun } = await import('./eventScheduler.js');
const { getUserTimezone } = await import('./userTimezone.js');

afterAll(cleanup);

const TASK = 'claim-issue';
const OWN = 'app-own-cadence';
const HEIR = 'app-inherits';
const YEARLY = '0 0 1 1 *';
const app = name => ({ name, type: 'node', repoPath: tempRoot, taskTypeOverrides: { [TASK]: { enabled: true } } });

const setGlobal = settings => updateTaskInterval(TASK, { enabled: true, perpetual: true, ...settings });
const setAppCadence = interval => updateAppTaskTypeOverride(OWN, TASK, { interval });
const parkedUntil = async appId => (await getPerpetualParkInfo(TASK, appId)).parkedUntil;
const nextSlot = async cron => parseCronToNextRun(cron, new Date(), await getUserTimezone()).toISOString();

/** App ids the scheduler queued `claim-issue` for. */
async function queuedApps(options = {}) {
  const queued = [];
  await queueEligibleImprovementTasks({ config: { improvementEnabled: true } }, { tasks: [] }, {
    prepareTask: async (taskType, target) => ({ task: { description: taskType, metadata: { app: target.id, analysisType: taskType } } }),
    persistTask: async task => { queued.push(task.metadata.app); return { ...task }; },
    ...options,
  });
  return queued;
}

beforeEach(async () => {
  await writeFile(join(tempRoot, 'apps.json'), JSON.stringify({ apps: { [OWN]: app('Example Own'), [HEIR]: app('Example Heir') } }));
  invalidateCache();
  await rm(join(tempRoot, 'cos', 'task-schedule.json'), { force: true });
});

describe('an app stating On Demand on a perpetual task', () => {
  it.each([
    ['on-demand', { type: 'on-demand' }, [HEIR]],
    ['cron', { type: 'cron', cronExpression: YEARLY }, []],
  ])('is never queued by the scheduler when the global cadence is %s', async (_name, global, expected) => {
    await setGlobal(global);
    await setAppCadence('on-demand');
    for (let tick = 0; tick < 2; tick++) expect(await queuedApps()).toEqual(expected);
  });

  it.each([
    ['another app drains by itself', true],
    ['every app is manual', false],
  ])('keeps its park from promising a recheck when %s', async (_name, heirEnabled) => {
    await setGlobal({ type: 'cron', cronExpression: YEARLY });
    await updateAppTaskTypeOverride(HEIR, TASK, { enabled: heirEnabled });
    await setAppCadence('on-demand');
    await parkPerpetual(TASK, OWN, { reason: 'no-actionable-issues' });

    const { perpetualStatus } = (await getScheduleStatus()).tasks[TASK];

    expect(perpetualStatus.nextRecheckAt).toBeNull();
    expect(perpetualStatus).toMatchObject(heirEnabled
      ? { trackedAppCount: 0, parkedAppCount: 0 }
      : { manualOnly: true, parkedAppCount: 1, parkReason: 'no-actionable-issues' });
  });

  it('does not report the app\'s unparked record as due now', async () => {
    await setGlobal({ type: 'cron', cronExpression: YEARLY });
    await updateAppTaskTypeOverride(HEIR, TASK, { enabled: false });
    await setAppCadence('on-demand');
    await recordExecution(`task:${TASK}`, OWN);

    const upcoming = await getUpcomingTasks(100);

    expect(upcoming.find(row => row.taskType === TASK)).toBeUndefined();
  });

  it('still drains a run the user started until the work runs out', async () => {
    await setGlobal({ type: 'cron', cronExpression: YEARLY });
    await setAppCadence('on-demand');
    const continuation = { perpetualContinuation: { taskType: TASK, appId: OWN } };

    expect(await queuedApps(continuation)).toEqual([OWN]);
    await parkPerpetual(TASK, OWN, { reason: 'no-actionable-issues' });
    expect(await queuedApps(continuation)).toEqual([]);
  });
});

describe('parking on the app cadence', () => {
  it.each([
    ['less', '0 4 * * *', '0 7 * * 1'],
    ['more', '0 4 * * *', '0 * * * *'],
  ])('parks until the app\'s own slot when its cron is %s frequent than the global one', async (_name, globalCron, appCron) => {
    await setGlobal({ type: 'cron', cronExpression: globalCron });
    await setAppCadence(appCron);
    await parkPerpetual(TASK, OWN);
    await parkPerpetual(TASK, HEIR);

    expect(await parkedUntil(OWN)).toBe(await nextSlot(appCron));
    expect(await parkedUntil(HEIR)).toBe(await nextSlot(globalCron));
  });

  it('moves only inheriting parks when the global cadence is edited', async () => {
    await setGlobal({ type: 'cron', cronExpression: '0 4 * * *' });
    await setAppCadence('0 7 * * 1');
    await parkPerpetual(TASK, OWN);
    await parkPerpetual(TASK, HEIR);

    await setGlobal({ type: 'cron', cronExpression: YEARLY });

    expect(await parkedUntil(OWN)).toBe(await nextSlot('0 7 * * 1'));
    expect(await parkedUntil(HEIR)).toBe(await nextSlot(YEARLY));
  });

  it('applies an app cadence change to its unexpired park, and leaves an elapsed one due', async () => {
    await setGlobal({ type: 'cron', cronExpression: YEARLY });
    await parkPerpetual(TASK, OWN);

    await setAppCadence('0 * * * *');
    expect(await parkedUntil(OWN)).toBe(await nextSlot('0 * * * *'));

    await setAppCadence(null);
    expect(await parkedUntil(OWN)).toBe(await nextSlot(YEARLY));

    const elapsed = new Date(Date.now() - 1000).toISOString();
    await updateSchedule(async schedule => {
      schedule.executions[`task:${TASK}`].perApp[OWN].parkedUntil = elapsed;
      return { changed: true };
    });
    await setAppCadence('0 * * * *');
    expect(await parkedUntil(OWN)).toBe(elapsed);
  });
});
