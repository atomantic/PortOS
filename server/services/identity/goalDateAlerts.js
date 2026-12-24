/**
 * One notification on the day an active goal, or an open milestone of one, reaches its target date.
 *
 * A single one-shot timer waits for the next date and is armed again on each goal write. Only the day itself
 * alerts: a date that passed while PortOS was off, or before this existed, stays quiet. The delivery claim is
 * per goal and date, so neither a restart nor a dismissed notification repeats one, and a moved date can alert.
 *
 * Goals are on all of the user's machines, and one of them alerts: the one where the date was set
 * (`dateInstanceId`, identity/store.js), or for a goal without it the first machine by id.
 *
 * Deterministic: no provider calls. Started from boot, never by import side effect, so a test that loads the
 * goals never writes the notification store.
 */

import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { resolveEffectiveCategories } from '../../lib/instanceSyncCategories.js';
import { localDayRangeUtc, nextLocalTime } from '../../lib/timezone.js';
import { dashboardEvents } from '../dashboardEvents.js';
import * as eventScheduler from '../eventScheduler.js';
import { getPeers } from '../instances.js';
import { getInstanceId } from '../instanceIdentity.js';
import { addNotification, getNotifications, removeNotification, NOTIFICATION_TYPES } from '../notifications.js';
import { claimActionDelivery } from '../reviewQueueDelivery.js';
import { settingsEvents } from '../settings.js';
import { getUserTimezone } from '../userTimezone.js';
import { DEFAULT_GOALS, GOALS_FILE, loadJSON, normalizeGoal } from './store.js';

const EVENT_ID = 'goal-date-alert';
// A target date has no time. Midnight would ring a phone at night.
const ALERT_HOUR = 9;
// Node timers can fire a moment before `Date.now()` reaches the time they were set for.
const EARLY_FIRE_MS = 1000;

const queue = createFileWriteQueue();
let started = false;
let armedAt = null;

/** Every open target date: one entry for the goal, one for each open milestone. */
function openDates(goals) {
  return goals.map(normalizeGoal).filter(goal => goal.status === 'active').flatMap(goal => [
    { goal, key: goal.id, title: goal.title, date: goal.targetDate, description: 'Open the goal to check in or finish it.' },
    ...goal.milestones.filter(milestone => !milestone.completedAt && !milestone.completed).map(milestone => ({
      goal, key: `${goal.id}:${milestone.id}`, title: milestone.title, date: milestone.targetDate,
      description: `Milestone of ${goal.title}`,
    })),
  ]).filter(({ date }) => typeof date === 'string');
}

/** Whether this machine is the one that alerts for a goal. */
async function goalOwnerCheck() {
  const [self, peers] = await Promise.all([getInstanceId(), getPeers()]);
  const machines = [self, ...peers
    .filter(peer => peer.enabled !== false && peer.instanceId && resolveEffectiveCategories(peer).goals)
    .map(peer => peer.instanceId)].sort();
  return goal => (machines.includes(goal.dateInstanceId) ? goal.dateInstanceId : machines[0]) === self;
}

function arm(at, now) {
  if (at === armedAt) return;
  armedAt = at;
  if (at === null) {
    eventScheduler.cancel(EVENT_ID);
    return;
  }
  eventScheduler.schedule({
    id: EVENT_ID,
    type: 'once',
    delayMs: at - now,
    metadata: { description: 'Next goal date' },
    handler: () => {
      armedAt = null;
      return queueReconcile();
    },
  });
}

async function reconcile() {
  const [{ goals }, timezone, standing] = await Promise.all([
    loadJSON(GOALS_FILE, DEFAULT_GOALS, { strict: true }), getUserTimezone(),
    getNotifications({ type: NOTIFICATION_TYPES.GOAL_CHECK_IN }),
  ]);
  const open = openDates(goals ?? []);

  // Finished, paused, deleted or moved: the notification is no longer true.
  const occurrences = new Set(open.map(({ key, date }) => `${key}@${date}`));
  for (const { id, metadata } of standing) {
    if (metadata?.goalDate && !occurrences.has(metadata.goalDate)) await removeNotification(id);
  }

  const alertsHere = await goalOwnerCheck();
  const now = Date.now();
  const due = [];
  let next = null;
  for (const entry of open) {
    const day = localDayRangeUtc(entry.date, timezone);
    if (!day || now >= day.end.getTime() || !alertsHere(entry.goal)) continue;
    const at = nextLocalTime(day.start.getTime(), ALERT_HOUR, 0, timezone);
    if (at - now <= EARLY_FIRE_MS) due.push(entry);
    else next = next === null ? at : Math.min(next, at);
  }
  arm(next, now);

  for (const entry of due) {
    const { claimed } = await claimActionDelivery({ id: `goal-date:${entry.key}`, occurrence: entry.date }, 'scheduled');
    if (!claimed) continue;
    await addNotification({
      type: NOTIFICATION_TYPES.GOAL_CHECK_IN,
      title: `Today is the date for: ${entry.title}`,
      description: entry.description,
      link: `/goals/list/${encodeURIComponent(entry.goal.id)}`,
      metadata: { goalId: entry.goal.id, goalDate: `${entry.key}@${entry.date}` },
    });
  }
}

function queueReconcile() {
  return queue(() => reconcile().catch((err) => console.error(`❌ Goal date alerts could not update: ${err.message}`)));
}

const onChange = () => { queueReconcile(); };

export async function initGoalDateAlerts() {
  if (started) return;
  started = true;
  dashboardEvents.on('goals:changed', onChange);
  // The timezone decides which day it is.
  settingsEvents.on('settings:updated', onChange);
  await queueReconcile();
}

// Test hook: a restart is a stop and a new init. Resolves after the queued work.
export async function _stopGoalDateAlerts() {
  dashboardEvents.off('goals:changed', onChange);
  settingsEvents.off('settings:updated', onChange);
  started = false;
  await queue(async () => arm(null));
}
