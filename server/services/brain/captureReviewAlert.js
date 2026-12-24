/**
 * One standing notification for the captures a classification could not file.
 *
 * It is added, which alerts, when a capture arrives in review and none is standing. Later changes edit it in
 * place without an alert, and it goes away with the last capture. The standing notification is the only state,
 * so a restart repeats nothing. An old capture never raises it: only the brain's own `classified` event does.
 *
 * Only captures this machine made count; the others are the business of the machine that made them.
 *
 * Deterministic: no provider calls. Started from boot, never by import side effect, so a test that loads the
 * brain never writes the notification store.
 */

import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { getInstanceId } from '../instanceIdentity.js';
import {
  addNotification, getNotifications, removeNotification, updateNotificationDetails, NOTIFICATION_TYPES,
} from '../notifications.js';
import { brainEvents, listInboxEntries } from './brainStorage.js';

const queue = createFileWriteQueue();
let started = false;

// A completed classification leaves its result or its error. A capture made with classification off has neither.
const wasClassified = (entry) => Boolean(entry.classification || entry.error);

async function countWaiting() {
  const [entries, instanceId] = await Promise.all([
    listInboxEntries({ status: 'needs_review', includeArchived: false }), getInstanceId(),
  ]);
  return entries.filter(entry => wasClassified(entry)
    && (!entry.originInstanceId || entry.originInstanceId === instanceId)).length;
}

async function reconcile({ arrived = false } = {}) {
  const [standing] = await getNotifications({ type: NOTIFICATION_TYPES.CAPTURE_REVIEW });
  if (!standing && !arrived) return;
  const count = await countWaiting();
  if (!count) {
    if (standing) await removeNotification(standing.id);
    return;
  }
  const title = count === 1 ? '1 capture needs your decision' : `${count} captures need your decision`;
  if (standing) {
    await updateNotificationDetails(standing.id, { title, silent: true });
    return;
  }
  await addNotification({
    type: NOTIFICATION_TYPES.CAPTURE_REVIEW,
    title,
    description: 'Open the Brain inbox to decide.',
    link: '/brain/inbox',
  });
}

const queueReconcile = (options) => queue(() => reconcile(options)
  .catch((err) => console.error(`❌ Capture review notification could not update: ${err.message}`)));

const onClassified = ({ status } = {}) => { if (status === 'needs_review') queueReconcile({ arrived: true }); };
const onInboxEvent = () => { queueReconcile(); };
const onRecordChanged = ({ type } = {}) => { if (type === 'inbox') queueReconcile(); };

const LISTENERS = [
  ['classified', onClassified], ['inbox:upserted', onInboxEvent], ['inbox:deleted', onInboxEvent],
  ['record:changed', onRecordChanged],
];

export async function initCaptureReviewAlert() {
  if (started) return;
  started = true;
  for (const [event, listener] of LISTENERS) brainEvents.on(event, listener);
  await queueReconcile();
}

// Test hook: a restart is a stop and a new init. Resolves after the queued work.
export async function _stopCaptureReviewAlert() {
  for (const [event, listener] of LISTENERS) brainEvents.off(event, listener);
  started = false;
  await queue(async () => {});
}
