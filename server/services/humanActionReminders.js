/**
 * Human action reminders — one notification when a scheduled step comes due.
 *
 * Arms a one-shot `eventScheduler` timer per open `human-action` thread, re-arms
 * on every thread write (a moved due time, a finished step, a peer-sync apply)
 * and fires `ACTION_DUE` through the normal notification store, which fans out
 * to the bell, Telegram forwarding and voice. The thread records the due time it
 * was reminded for (`remindedFor`), so a restart never repeats a reminder and a
 * step that came due while the server was down is caught up at boot.
 *
 * Only the machine that created a step reminds for it: threads federate to the
 * user's other machines, and each one pinging for the same step would be noise.
 *
 * Deterministic: no provider calls. Started from boot, never by import side
 * effect, so a test that loads the services never writes the notification store.
 */

import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import * as brainStorage from './brain/brainStorage.js';
import { brainEvents } from './brain/brainStorage.js';
import * as eventScheduler from './eventScheduler.js';
import { addNotification, getNotifications, removeByMetadata, NOTIFICATION_TYPES } from './notifications.js';
import { humanActionReminderDecision } from '../lib/humanActions.js';
import { isTerminalThreadStatus } from '../lib/brainThreads.js';
import { getInstanceId } from './instanceIdentity.js';

const EVENT_PREFIX = 'human-action-due:';

// threadId → the dueAt its armed timer is for, so a write that leaves the due
// time alone doesn't cancel and re-arm (and re-log) the same timer.
const armed = new Map();
let instanceId = null;
const queueReminderReconcile = createFileWriteQueue();
let started = false;

const threadLink = (id) => `/brain/threads?thread=${encodeURIComponent(id)}`;

function disarm(id) {
  armed.delete(id);
  eventScheduler.cancel(`${EVENT_PREFIX}${id}`);
}

/** Send the reminder for one thread if it is still due and not yet reminded. */
async function fireHumanActionReminder(threadId, deps = {}) {
  const storage = deps.storage || brainStorage;
  const notify = deps.addNotification || addNotification;
  const now = deps.now ? deps.now() : Date.now();
  armed.delete(threadId);
  let reminded = null;
  let notYet = false;
  // Stamp first, under the record's write queue, so two fires (a timer and a
  // boot catch-up) can't both notify.
  await storage.updateWith('threads', threadId, (fresh) => {
    const decision = humanActionReminderDecision(fresh, now);
    if (decision?.fire !== true) {
      notYet = Boolean(decision?.delayMs);
      return null;
    }
    reminded = fresh;
    return { remindedFor: fresh.dueAt };
  });
  // Woke before its time (a moved due date, a clock adjustment): arm it again
  // rather than dropping the reminder until the next unrelated write.
  if (notYet) (deps.requeue || queueReconcile)();
  if (!reminded) return false;
  const sent = await notify({
    type: NOTIFICATION_TYPES.ACTION_DUE,
    title: `Time to: ${reminded.title}`,
    description: reminded.nextAction || 'Open the step for its instructions.',
    priority: ['high', 'urgent'].includes(reminded.priority) ? 'high' : 'medium',
    link: threadLink(threadId),
    metadata: { threadId, dueAt: reminded.dueAt },
  }).then(() => true, (err) => {
    console.error(`❌ Human action notification failed for ${threadId}: ${err.message}`);
    return false;
  });
  if (!sent) {
    // Un-stamp so the retry (and the next boot) can deliver it.
    await storage.updateWith('threads', threadId, (fresh) => (
      fresh.remindedFor === reminded.dueAt ? { remindedFor: null } : null
    ));
    return false;
  }
  console.log(`⏰ Human action due: thread ${threadId}`);
  return true;
}

/** Arm, re-arm, disarm or fire for every human action thread this machine created. */
async function reconcileHumanActionReminders(deps = {}) {
  const storage = deps.storage || brainStorage;
  const scheduler = deps.scheduler || eventScheduler;
  const now = deps.now ? deps.now() : Date.now();
  const origin = deps.instanceId ?? instanceId;
  const threads = await storage.getThreads();
  // A failed or malformed read is not an empty store. Keep existing reminders
  // and timers intact so a later reconcile can retry safely.
  if (!Array.isArray(threads)) return { armed: armed.size, fired: 0 };

  const notifications = await (deps.getNotifications || getNotifications)({ type: NOTIFICATION_TYPES.ACTION_DUE });
  if (!Array.isArray(notifications)) return { armed: armed.size, fired: 0 };
  const threadsById = new Map(threads.map(thread => [thread.id, thread]));
  const staleThreadIds = new Set();
  for (const notification of notifications) {
    const id = notification.metadata?.threadId;
    if (typeof id !== 'string') continue;
    const thread = threadsById.get(id);
    if (!thread || isTerminalThreadStatus(thread.status) || thread.status === 'someday'
      || thread.dueAt !== notification.metadata?.dueAt) {
      staleThreadIds.add(id);
    }
  }
  for (const id of staleThreadIds) {
    const thread = threadsById.get(id);
    try {
      await (deps.removeByMetadata || removeByMetadata)('threadId', id, notification => (
        notification.type === NOTIFICATION_TYPES.ACTION_DUE
        && (!thread || isTerminalThreadStatus(thread.status) || thread.status === 'someday'
          || thread.dueAt !== notification.metadata?.dueAt)
      ));
    } catch (err) {
      console.error(`❌ Human action reminder withdrawal failed for ${id}: ${err.message}`);
    }
  }

  const keep = new Set();
  const dueNow = [];
  for (const thread of threads) {
    if (origin && thread.originInstanceId && thread.originInstanceId !== origin) continue;
    const decision = humanActionReminderDecision(thread, now);
    if (!decision) continue;
    if (decision.fire) { dueNow.push(thread.id); continue; }
    keep.add(thread.id);
    if (armed.get(thread.id) === thread.dueAt) continue;
    armed.set(thread.id, thread.dueAt);
    scheduler.schedule({
      id: `${EVENT_PREFIX}${thread.id}`,
      type: 'once',
      delayMs: decision.delayMs,
      metadata: { description: `Reminder: ${thread.title}`, threadId: thread.id },
      handler: () => fireHumanActionReminder(thread.id, deps).catch((err) => {
        console.error(`❌ Human action reminder failed for ${thread.id}: ${err.message}`);
      }),
    });
  }
  for (const id of [...armed.keys()]) {
    if (!keep.has(id)) {
      armed.delete(id);
      scheduler.cancel(`${EVENT_PREFIX}${id}`);
    }
  }
  for (const id of dueNow) await fireHumanActionReminder(id, deps);
  return { armed: keep.size, fired: dueNow.length };
}

// Writes arrive in bursts (a whole plan at once), so chain reconciles: each one
// reads the freshest records after the previous one settles.
function queueReconcile() {
  return queueReminderReconcile(() => reconcileHumanActionReminders().catch((err) => console.error(`❌ Human action reminders could not reconcile: ${err.message}`)));
}

const onThreadEvent = () => { queueReconcile(); };
const onRecordChanged = ({ type } = {}) => { if (type === 'threads') queueReconcile(); };

export async function initHumanActionReminders() {
  if (started) return;
  started = true;
  instanceId = await getInstanceId().catch(() => null);
  brainEvents.on('threads:upserted', onThreadEvent);
  brainEvents.on('threads:deleted', onThreadEvent);
  brainEvents.on('record:changed', onRecordChanged);
  const { armed: count, fired } = await queueReconcile() || {};
  console.log(`⏰ Human action reminders ready${count ? ` (${count} armed)` : ''}${fired ? `, ${fired} caught up` : ''}`);
}

function stopHumanActionReminders() {
  brainEvents.off('threads:upserted', onThreadEvent);
  brainEvents.off('threads:deleted', onThreadEvent);
  brainEvents.off('record:changed', onRecordChanged);
  for (const id of [...armed.keys()]) disarm(id);
  started = false;
}

// Test hooks: the clock with injected storage, scheduler and time.
export {
  fireHumanActionReminder as _fireHumanActionReminder,
  reconcileHumanActionReminders as _reconcileHumanActionReminders,
  stopHumanActionReminders as _stopHumanActionReminders,
};
