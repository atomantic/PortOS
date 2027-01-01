/** Decide whether a message draft's chosen send time is still ahead, due, or too late to send. */

/** PortOS can be off at the chosen time. A message later than this is no longer what the user scheduled. */
export const SCHEDULED_SEND_GRACE_MS = 30 * 60 * 1000;

/** @returns {'waiting' | 'due' | 'missed'} */
export function scheduledSendState(sendAt, now = Date.now()) {
  const lateBy = now - Date.parse(sendAt);
  if (lateBy < 0) return 'waiting';
  return lateBy <= SCHEDULED_SEND_GRACE_MS ? 'due' : 'missed';
}
