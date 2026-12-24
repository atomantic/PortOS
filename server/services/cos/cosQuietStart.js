/**
 * Starts "When agents are done" tasks once PortOS has had no agent work for their quiet time.
 *
 * Events arm one timer per task: the end of an agent, a change of the queue, an
 * app operation or update, a setting, and the start of the daemon. Nothing polls.
 * A task is `due` once per quiet period: when PortOS starts or the choice is
 * made, then again only after an agent of another kind has finished, so its own
 * run never starts the next one. The state is in memory: a restart makes the
 * task due again, and the run itself looks for changed work.
 */

import { quietStartMinutes } from '../../lib/cos/quietStart.js';
import { describeActivityBlockers } from '../../lib/systemIdle.js';
import { schedule as scheduleEvent, cancel as cancelEvent } from '../eventScheduler.js';
import { getActiveApps } from '../apps.js';
import { dashboardEvents } from '../dashboardEvents.js';
import { onSystemActivity } from '../systemActivityNotify.js';
import { ON_DEMAND_ORIGINS, quietStartScopes } from '../taskScheduleConstants.js';
import { ensureExecutionRecord, loadSchedule, updateSchedule } from '../taskScheduleStore.js';
import { cosEvents, emitLog } from './cosEvents.js';
import { agentScheduledType } from './cosPerpetualRefill.js';
import { canQueueImprovementTasks, isDaemonRunning, isImprovementEnabled, loadState } from './cosState.js';

const timerId = taskType => `cos-quiet-start:${taskType}`;

// taskType -> { due, startsAt, waitsFor }, for the tasks with the choice on and something to run for.
const tasks = new Map();
// Since when no agent work was seen, or null while there is some.
let quietSince = null;
let refreshing = null;
let refreshAgain = false;

/** What holds every quiet start now, as text for the user, or null. */
async function readHold() {
  if (!isDaemonRunning()) return 'Chief of Staff is stopped';
  const state = await loadState();
  if (state.paused) return 'Chief of Staff is paused';
  if (!isImprovementEnabled(state)) return 'Improve is off';
  if (!canQueueImprovementTasks(state)) return 'automatic Chief of Staff work is off';
  const { getAgentWorkActivity } = await import('../activeProcessing.js');
  const { idle, blockers } = await getAgentWorkActivity();
  return idle ? null : describeActivityBlockers(blockers);
}

/** The tasks that start this way now, with their quiet minutes and scopes. */
async function readChosen(schedule) {
  const chosen = new Map();
  const configs = Object.entries(schedule.tasks).filter(([, config]) => config.enabled && quietStartMinutes(config) !== null);
  if (!configs.length) return chosen;
  const apps = await getActiveApps();
  for (const [taskType, config] of configs) {
    const scopes = quietStartScopes(taskType, config, apps);
    if (scopes.length) chosen.set(taskType, { minutes: quietStartMinutes(config), scopes });
  }
  return chosen;
}

async function applyActivity() {
  const chosen = await readChosen(await loadSchedule());
  let changed = false;
  for (const taskType of [...tasks.keys()].filter(type => !chosen.has(type))) {
    cancelEvent(timerId(taskType));
    tasks.delete(taskType);
    changed = true;
  }
  if (!chosen.size) {
    quietSince = null;
    if (changed) dashboardEvents.emit('cos:schedule:changed');
    return;
  }
  const hold = await readHold();
  quietSince = hold ? null : quietSince ?? Date.now();
  for (const [taskType, { minutes }] of chosen) {
    const task = tasks.get(taskType) ?? { due: true, startsAt: null };
    const startsAt = task.due && !hold ? quietSince + minutes * 60_000 : null;
    const waitsFor = hold ?? (task.due ? null : 'no agent has finished since the last run');
    if (startsAt !== task.startsAt) {
      cancelEvent(timerId(taskType));
      if (startsAt !== null) armTimer(taskType, startsAt);
      changed = true;
    }
    if (waitsFor !== task.waitsFor) changed = true;
    tasks.set(taskType, Object.assign(task, { startsAt, waitsFor }));
  }
  if (changed) dashboardEvents.emit('cos:schedule:changed');
}

function armTimer(taskType, startsAt) {
  scheduleEvent({
    id: timerId(taskType),
    type: 'once',
    delayMs: Math.max(1, startsAt - Date.now()),
    handler: () => startDueTask(taskType),
    metadata: { description: `Start ${taskType} when agents are done` }
  });
}

/** Bring the timers in line with the activity and the settings. Bursts of events share one more read. */
export function refreshQuietStarts() {
  if (refreshing) {
    refreshAgain = true;
    return refreshing;
  }
  refreshing = (async () => {
    do {
      refreshAgain = false;
      await applyActivity();
    } while (refreshAgain);
  })()
    .catch(err => console.error(`❌ Quiet start check failed: ${err.message}`))
    .finally(() => { refreshing = null; });
  return refreshing;
}

/** The timer fired: read the settings and the activity again, and only then start the task. */
async function startDueTask(taskType) {
  if (!tasks.has(taskType)) return;
  tasks.get(taskType).startsAt = null;
  const schedule = await loadSchedule();
  const { minutes, scopes } = (await readChosen(schedule)).get(taskType) ?? {};
  const hold = scopes ? await readHold() : null;
  const task = tasks.get(taskType);
  if (scopes && !hold && task?.due && quietSince !== null && Date.now() >= quietSince + minutes * 60_000) {
    task.due = false;
    await requestRuns(taskType, scopes, schedule);
  }
  await refreshQuietStarts();
}

async function requestRuns(taskType, scopes, schedule) {
  const { loadActiveTypeCheck, shouldStartWhenAgentsDone, triggerOnDemandTask } = await import('../taskSchedule.js');
  const hasActiveTask = await loadActiveTypeCheck();
  let requested = 0;
  for (const appId of scopes) {
    const readiness = await shouldStartWhenAgentsDone(taskType, appId, { hasActiveTask, schedule });
    const refusal = readiness.shouldRun
      ? (await triggerOnDemandTask(taskType, appId, { origin: ON_DEMAND_ORIGINS.AGENTS_DONE, emit: false })).error
      : readiness.reason;
    if (refusal) emitLog('info', `${taskType} not started after the quiet time: ${refusal}`, { taskType, appId });
    else requested += 1;
  }
  if (!requested) return;
  await updateSchedule(async (current) => {
    ensureExecutionRecord(current, taskType).quietStartedAt = new Date().toISOString();
    return { result: null, changed: true };
  });
  emitLog('info', `Agents are done and PortOS is quiet: starting ${taskType} for ${requested} target(s)`, { taskType });
  cosEvents.emit('cos:dequeue-requested');
}

/** When a task starts next, or what it waits for, for the schedule views. */
export function getQuietStartView(taskType) {
  const { startsAt = null, waitsFor = null } = tasks.get(taskType) ?? {};
  return { nextRunAt: startsAt === null ? null : new Date(startsAt).toISOString(), waitsFor };
}

/** Listen for everything that can start, move or stop a quiet period. Called once at boot, before the daemon starts. */
export function initQuietStarts() {
  cosEvents.on('agent:spawned', () => {
    quietSince = null;
    void refreshQuietStarts();
  });
  cosEvents.on('agent:completed', (agent) => {
    quietSince = null;
    // The end of a run that started this way is no new work for any such task.
    if (!tasks.has(agentScheduledType(agent))) for (const task of tasks.values()) task.due = true;
    void refreshQuietStarts();
  });
  for (const event of ['tasks:changed', 'schedule:changed', 'config:changed', 'status', 'status:paused', 'status:resumed']) {
    cosEvents.on(event, () => void refreshQuietStarts());
  }
  onSystemActivity((source) => {
    if (source === 'appOperations' || source === 'update') void refreshQuietStarts();
  });
  void refreshQuietStarts();
}
