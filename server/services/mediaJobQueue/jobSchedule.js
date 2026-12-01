import { formatClockWithZone } from '../../lib/timezone.js';

/**
 * A queued job's optional run window (`params.schedule`): `startAt` holds it in
 * the queue until then, and a job still waiting at `stopBy` never starts. A job
 * already running when `stopBy` passes finishes normally.
 */
export function jobScheduleState(job, now = Date.now()) {
  const schedule = job?.params?.schedule;
  if (!schedule) return null;
  const stopBy = jobStopBy(job);
  if (Number.isFinite(stopBy) && now >= stopBy) return { expired: true };
  const startAt = schedule.startAt ? Date.parse(schedule.startAt) : NaN;
  if (Number.isFinite(startAt) && now < startAt) return { startAt };
  return null;
}

export function jobStopBy(job) {
  const stopBy = job?.params?.schedule?.stopBy;
  return stopBy ? Date.parse(stopBy) : NaN;
}

// Built from the absolute start so the message stays constant while the job waits.
export const scheduledWaitMessage = (startAt, timeZone) =>
  `Scheduled — starts at ${formatClockWithZone(startAt, timeZone)}`;

export const SCHEDULED_WAIT_PATTERN = /^Scheduled — starts at /;
export const SCHEDULE_EXPIRED_ERROR = 'Its stop-by time passed before it started';
