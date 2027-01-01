/**
 * Refresh a research report on the schedule its user set (#28169).
 *
 * Setting a schedule is the consent for its runs, so it needs host control, and each run uses the report's own
 * provider and model. A run that cannot start is skipped with its reason. It is not queued, moved to
 * another provider or made up later. Starting PortOS only arms timers, and none while the feature is off.
 */
import { getLocalParts } from '../../lib/timezone.js';
import { createSettingsGatedScheduler } from '../createSettingsGatedScheduler.js';
import { getEvent } from '../eventScheduler.js';
import { isInstanceFeatureEnabled } from '../instanceFeatures.js';
import { getUserTimezone } from '../userTimezone.js';
import { refreshResearch, requireHostControl } from './runs.js';
import { claimScheduledRun, listSchedules, readSchedule, recordSkip, saveSchedule } from './scheduleStore.js';
import { announce, readReport } from './store.js';

const SKIP_REASON_MAX_CHARS = 500;
// The 29th to the 31st do not exist in every month.
const LAST_MONTH_DAY = 28;
const eventId = (seriesId) => `research-refresh-${seriesId}`;

/** The weekday or day of the month, and the time, at which the schedule was set. */
function recurrenceOf({ cadence, anchorAt }, timezone) {
  const { day, dayOfWeek, hour, minute } = getLocalParts(new Date(anchorAt), timezone);
  const time = [hour, minute].map((part) => String(part).padStart(2, '0')).join(':');
  return cadence === 'weekly'
    ? { frequency: 'weekly', time, weekdays: [dayOfWeek] }
    : { frequency: 'monthly-date', time, dayOfMonth: Math.min(day, LAST_MONTH_DAY) };
}

const scheduler = createSettingsGatedScheduler({
  label: 'Research refresh scheduler',
  source: 'researchSchedules',
  inventorySource: {
    read: async () => (await isInstanceFeatureEnabled('brain-research') ? listSchedules() : []),
    retryDelays: [5_000, 15_000, 60_000, 300_000],
    onError: (error, count) => console.error(`❌ Research schedules could not be read, keeping ${count} armed: ${error.code || error.message}`),
  },
  toRegistration: async (_settings, schedules) => {
    const timezone = await getUserTimezone();
    return schedules.map((schedule) => ({
      id: eventId(schedule.seriesId), key: schedule.seriesId, recurrence: recurrenceOf(schedule, timezone), timezone,
    }));
  },
  run: runScheduledResearch,
});

/** Match the armed timers to the saved schedules and the feature switch. A settings change does this as well. */
export const syncResearchSchedules = () => scheduler.reconcile();
export const stopResearchSchedules = scheduler.stop;

/** One due slot. The result tells the event scheduler whether the run was skipped. */
export async function runScheduledResearch(seriesId) {
  const report = await claimScheduledRun(seriesId);
  if (!report) return { skipped: true, reason: 'This run was already taken, or its report was deleted.' };
  try {
    await refreshResearch(report.id, { hasHostControl: true, scheduled: true });
    return { skipped: false };
  } catch (error) {
    const reason = String(error?.message || 'The run could not start.').slice(0, SKIP_REASON_MAX_CHARS);
    await recordSkip(seriesId, reason);
    announce([report.id], report.status, seriesId);
    console.log(`⏭️ Scheduled research ${seriesId} skipped: ${reason}`);
    return { skipped: true, reason };
  }
}

/** A report's schedule with its next run, or null. `nextRunAt` is null when no timer is armed. */
export async function getResearchSchedule(seriesId) {
  const schedule = await readSchedule(seriesId);
  if (!schedule) return null;
  const { cadence, skippedAt, skipReason } = schedule;
  const next = getEvent(eventId(seriesId))?.nextRunAt;
  return { cadence, skippedAt, skipReason, nextRunAt: next ? new Date(next).toISOString() : null };
}

/** Set a report's schedule, or remove it with null. It covers every version of the report. */
export async function setResearchSchedule(reportId, cadence, { hasHostControl = false } = {}) {
  const { seriesId, status } = await readReport(reportId);
  if (cadence) requireHostControl(hasHostControl);
  await saveSchedule(seriesId, cadence);
  await syncResearchSchedules();
  announce([reportId], status, seriesId);
  return getResearchSchedule(seriesId);
}
