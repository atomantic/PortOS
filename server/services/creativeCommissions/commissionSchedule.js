/**
 * The one rule for whether a commission schedule can arm a run (#26656). The
 * scheduler registers exactly what this returns, and the store refuses to enable
 * a commission whose schedule it cannot return, so the two never disagree.
 * Lives apart from directive.js because it needs the cron validators, and
 * directive.js stays import-free of the event scheduler.
 */

import { isValidCron, isValidRecurrence } from '../eventScheduler.js';
import { commissionToCron, commissionToRecurrence } from './directive.js';

/** `{ recurrence }` or `{ cron }` the scheduler arms, or null when the schedule can't run. */
export function commissionRunnable(schedule) {
  const recurrence = commissionToRecurrence(schedule);
  if (recurrence) return isValidRecurrence(recurrence) ? { recurrence } : null;
  const cron = commissionToCron(schedule);
  return cron && isValidCron(cron) ? { cron } : null;
}
