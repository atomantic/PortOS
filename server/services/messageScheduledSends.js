/**
 * Send an approved message draft at the time the user chose for it.
 *
 * The draft store owns `sendAt`; this module only keeps one timer per scheduled draft and reports a send
 * that did not happen. A timer is a hint: the claim in messageDrafts.js checks the time again and clears
 * it in the write that starts the send, so a stale timer, a restart or a manual send cannot repeat it.
 */

import { emitToOperators, getIo } from './socketIo.js';
import * as eventScheduler from './eventScheduler.js';
import { addNotificationOnce, NOTIFICATION_TYPES } from './notifications.js';
import { listDrafts, settleScheduledSend, watchDraftSaves } from './messageDrafts.js';
import { sendDraft } from './messageSender.js';
import { getUserTimezone } from './userTimezone.js';
import { ServerError } from '../lib/errorHandler.js';
import { formatDateTimeWithZone } from '../lib/timezone.js';
import { messageLogError } from '../lib/messageLogError.js';
import { scheduledSendState } from '../lib/messages/scheduledSend.js';

// Chat bridges and the managed browser connect while PortOS starts. A send that is due already
// would be refused before they are ready, so it waits this long.
const START_DELAY_MS = 60 * 1000;

// draftId → the send time its timer is for.
const armed = new Map();
let readyAt = 0;

const eventId = (id, sendAt) => `message-send:${id}:${sendAt}`;

function arm(id, sendAt) {
  armed.set(id, sendAt);
  eventScheduler.schedule({
    id: eventId(id, sendAt),
    type: 'once',
    delayMs: Math.max(1, Math.max(Date.parse(sendAt), readyAt) - Date.now()),
    metadata: { description: 'Send a scheduled message', draftId: id },
    handler: () => sendAtChosenTime(id, sendAt),
  });
}

function followDrafts(drafts) {
  const scheduled = new Map(drafts.filter(d => d.status === 'approved' && d.sendAt).map(d => [d.id, d.sendAt]));
  for (const [id, sendAt] of armed) {
    if (scheduled.get(id) === sendAt) continue;
    armed.delete(id);
    eventScheduler.cancel(eventId(id, sendAt));
  }
  for (const [id, sendAt] of scheduled) {
    if (armed.get(id) !== sendAt) arm(id, sendAt);
  }
}

const REPORTS = {
  missed: {
    title: 'A scheduled message was not sent',
    text: time => `PortOS was off or asleep at ${time}, and the message is now more than 30 minutes late. The draft is still approved. Send it now or choose a new time.`,
  },
  not_started: {
    title: 'A scheduled message was not sent',
    text: (time, reason) => `PortOS could not start the send planned for ${time}. The draft is still approved. Reason: ${reason}`,
  },
  failed: {
    title: 'A scheduled message was not sent',
    text: (time, reason) => `The send planned for ${time} failed. Approve the draft again before another attempt. Reason: ${reason}`,
  },
  delivery_unknown: {
    title: 'Check whether a scheduled message was sent',
    text: time => `PortOS cannot tell whether the message planned for ${time} left. Check your sent mailbox or the chat, then record the outcome in Drafts. PortOS will not send it again.`,
  },
};

async function report(kind, { id, sendAt, reason }) {
  const { title, text } = REPORTS[kind];
  const time = formatDateTimeWithZone(Date.parse(sendAt), await getUserTimezone());
  await addNotificationOnce('scheduledSend', `${id}:${sendAt}`, {
    type: NOTIFICATION_TYPES.SCHEDULED_SEND,
    title,
    description: text(time, reason),
    priority: 'high',
    link: '/messages/drafts',
    metadata: { scheduledSend: `${id}:${sendAt}`, draftId: id, sendAt },
  });
}

async function sendAtChosenTime(id, sendAt) {
  const state = scheduledSendState(sendAt);
  // The system clock was set back after the timer was armed.
  if (state === 'waiting') return arm(id, sendAt);

  let reason;
  if (state === 'due') {
    const result = await sendDraft(id, getIo(), { scheduledFor: sendAt }).catch(error => {
      // Only a ServerError message is written for the user. A provider error has a status too, and can quote the message.
      if (error instanceof ServerError) return { success: false, error: error.message };
      console.warn(`⚠️ Scheduled send of draft ${id} stopped: ${messageLogError(error)}`);
      return { success: false, error: 'An unexpected error stopped the send.' };
    });
    if (result.success) return undefined;
    reason = result.error;
  }

  const outcome = await settleScheduledSend(id, sendAt);
  const kind = outcome === 'not_started' && state === 'missed' ? 'missed' : outcome;
  if (!Object.hasOwn(REPORTS, kind ?? '')) return { skipped: true, reason: 'The draft was changed or sent first' };
  emitToOperators('messages:changed', {});
  console.log(`📧 Scheduled send of draft ${id} ended: ${kind}`);
  return report(kind, { id, sendAt, reason });
}

/** Arm every stored send time and follow later changes of the drafts. Called once while PortOS starts. */
export async function initMessageScheduledSends() {
  readyAt = Date.now() + START_DELAY_MS;
  watchDraftSaves(followDrafts);
  const drafts = await listDrafts();
  followDrafts(drafts);
  if (armed.size) console.log(`📧 Scheduled message sends ready: ${armed.size} waiting`);
  // A crash during a scheduled send left nobody to report it.
  for (const draft of drafts) {
    const attempt = draft.status === 'delivery_unknown' && draft.sendAttempts.find(a => a.id === draft.sendAttemptId);
    if (attempt?.scheduledFor) await report('delivery_unknown', { id: draft.id, sendAt: attempt.scheduledFor });
  }
}
