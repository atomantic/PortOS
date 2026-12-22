/**
 * Brain Scheduler Service
 *
 * Manages scheduled jobs for the Brain feature:
 * - Daily digest generation (default midnight)
 * - Weekly review generation (default Sunday midnight)
 *
 * Configured times are wall-clock times in the user's timezone (Settings > General),
 * not the server's TZ=UTC host time.
 *
 * Handles catch-up logic for missed runs (max 1 per type)
 */

import { schedule } from '../eventScheduler.js';
import * as storage from './brainStorage.js';
import { runDailyDigest, runWeeklyReview, TOOL_FREE_REQUIRED } from './brain.js';
import { redactOutput } from '../../lib/commandSecurity.js';
import { redactPii } from '../../lib/piiRedactionPatterns.js';
import { getUserTimezone } from '../userTimezone.js';
import { maintenance, isMaintenanceHold } from '../../lib/maintenanceAdmission.js';
import { addLocalDays, getLocalParts, isLocalDay, todayInTimezone } from '../../lib/timezone.js';

let lastCheckTime = null;
const CHECK_INTERVAL_MS = 60000; // Check every minute
const FAILURE_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes cooldown after failure

// Track failures to prevent retry spam
let lastDailyFailure = null;
let lastWeeklyFailure = null;

// Track in-flight runs to prevent overlapping calls
let dailyRunning = false;
let weeklyRunning = false;

// At most one catch-up per type per boot (a failed catch-up is not retried
// until the next restart; the in-memory cooldown alone resets on restart).
let dailyCatchUpAttempted = false;
let weeklyCatchUpAttempted = false;

// Day name to number mapping
const DAY_MAP = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6
};

/**
 * Parse time string (HH:MM) to hours and minutes
 */
function parseTime(timeStr) {
  const [hours, minutes] = timeStr.split(':').map(Number);
  return { hours, minutes };
}

/**
 * Check if it's time for daily digest. `parts` is the local wall clock in the
 * user's timezone (see getLocalParts), not the host's, which runs TZ=UTC.
 */
function isDailyDigestTime(settings, parts) {
  const { hours, minutes } = parseTime(settings.dailyDigestTime);
  return parts.hour === hours && parts.minute === minutes;
}

/**
 * Check if it's time for weekly review
 */
function isWeeklyReviewTime(settings, parts) {
  const { hours, minutes } = parseTime(settings.weeklyReviewTime);
  const targetDay = DAY_MAP[settings.weeklyReviewDay];
  return parts.dayOfWeek === targetDay &&
         parts.hour === hours &&
         parts.minute === minutes;
}

/**
 * Check if we're in cooldown after a failure
 */
function isInCooldown(lastFailure, now) {
  if (!lastFailure) return false;
  return (now.getTime() - lastFailure.getTime()) < FAILURE_COOLDOWN_MS;
}

/**
 * Check if daily digest was missed (should have run today but didn't)
 */
function isDailyDigestMissed(settings, now, parts, timezone) {
  // Don't re-trigger while already running
  if (dailyRunning || dailyCatchUpAttempted) return false;
  // Respect cooldown after failure
  if (isInCooldown(lastDailyFailure, now)) return false;

  const { hours, minutes } = parseTime(settings.dailyDigestTime);

  // Only consider catch-up once local wall-clock time is past today's target
  if (parts.hour * 60 + parts.minute <= hours * 60 + minutes) return false;

  const today = todayInTimezone(timezone, now);
  return !isLocalDay(settings.lastDailyDigest, timezone, today) &&
         !isLocalDay(settings.lastDailyDigestSkippedAt, timezone, today);
}

/**
 * Check if weekly review was missed: the most recent configured local weekday
 * slot has passed and the last run predates that slot's local day. Local
 * weekday/minute math, not elapsed 24h periods, so DST weeks and the configured
 * weekday are honored.
 */
function isWeeklyReviewMissed(settings, now, parts, timezone) {
  // Don't re-trigger while already running
  if (weeklyRunning || weeklyCatchUpAttempted) return false;
  // Respect cooldown after failure
  if (isInCooldown(lastWeeklyFailure, now)) return false;

  // Never run before — catch up now
  if (!settings.lastWeeklyReview) return true;

  const { hours, minutes } = parseTime(settings.weeklyReviewTime);
  const slotPassedToday = parts.hour * 60 + parts.minute > hours * 60 + minutes;
  let daysBack = (parts.dayOfWeek - DAY_MAP[settings.weeklyReviewDay] + 7) % 7;
  // Today's slot has not passed yet, so the most recent occurrence is last week's.
  if (daysBack === 0 && !slotPassedToday) daysBack = 7;
  const occurrenceDate = todayInTimezone(timezone, addLocalDays(now.getTime(), -daysBack, timezone));

  // A run on or after the occurrence's local day already covers it.
  return todayInTimezone(timezone, new Date(settings.lastWeeklyReview)) < occurrenceDate;
}

/**
 * Run the scheduler check
 */
// A provider that cannot run tool-free is a deliberate policy refusal (the user
// must pick another provider), not a defect, so it stays off stderr.
function logRunFailure(err, label, isCatchUp) {
  const refused = err?.code === TOOL_FREE_REQUIRED;
  const log = refused ? console.log : console.error;
  log(`🧠 Scheduler: ${refused ? '🚫 ' : ''}${label} ${refused ? 'skipped' : 'failed'}: ${err?.message ?? err}${isCatchUp ? ' (no retry until restart)' : ''}`);
}

function recordRunFailure(field, err, at) {
  return storage.updateMeta({
    [field]: {
      at: at.toISOString(),
      code: typeof err?.code === 'string' ? err.code.slice(0, 128) : 'RUN_FAILED',
      message: redactPii(redactOutput(String(err?.responseMessage || err?.message || err || 'Brain run failed'))).slice(0, 500)
    }
  }).catch(writeError => {
    console.error(`🧠 Scheduler: Could not save run failure: ${writeError.message}`);
  });
}

// A maintenance hold (every update boots into one) refuses the run before any
// provider call, so it must not spend the one catch-up this boot allows.
function logHeldRun(label) {
  console.log(`🧠 Scheduler: ⏸️ ${label} waiting for maintenance to finish`);
}

async function checkSchedule() {
  if (maintenance.held()) return;
  const now = new Date();
  const settings = await storage.loadMeta();
  const timezone = await getUserTimezone();
  const parts = getLocalParts(now, timezone);

  // Avoid running multiple times in the same minute
  const currentMinute = `${parts.year}-${parts.month}-${parts.day}-${parts.hour}-${parts.minute}`;
  if (lastCheckTime === currentMinute) return;
  lastCheckTime = currentMinute;

  // Digests and reviews call an AI provider: run only when the user opted in.
  if (settings.scheduledReviewsEnabled !== true) return;

  // Check for daily digest
  const dailySkippedToday = isLocalDay(settings.lastDailyDigestSkippedAt, timezone, todayInTimezone(timezone, now));
  if (!dailyRunning && !dailySkippedToday && (isDailyDigestTime(settings, parts) || isDailyDigestMissed(settings, now, parts, timezone))) {
    const isCatchUp = !isDailyDigestTime(settings, parts);
    console.log(`🧠 Scheduler: Running ${isCatchUp ? 'missed ' : ''}daily digest${isCatchUp ? ' (catch-up)' : ''}...`);
    dailyRunning = true;
    if (isCatchUp) dailyCatchUpAttempted = true;
    runDailyDigest()
      // A completed run recorded lastDailyDigest/SkippedAt, so the missed check
      // cannot loop; only a failure keeps the no-retry-until-restart latch.
      .then(() => { if (isCatchUp) dailyCatchUpAttempted = false; })
      .catch(err => {
        if (isMaintenanceHold(err)) {
          if (isCatchUp) dailyCatchUpAttempted = false;
          logHeldRun('Daily digest');
          return;
        }
        lastDailyFailure = new Date();
        logRunFailure(err, `${isCatchUp ? 'Catch-up d' : 'D'}aily digest`, isCatchUp);
        return recordRunFailure('lastDailyDigestError', err, lastDailyFailure);
      })
      .finally(() => { dailyRunning = false; });
  }

  // Check for weekly review
  if (!weeklyRunning && (isWeeklyReviewTime(settings, parts) || isWeeklyReviewMissed(settings, now, parts, timezone))) {
    const isCatchUp = !isWeeklyReviewTime(settings, parts);
    console.log(`🧠 Scheduler: Running ${isCatchUp ? 'missed ' : ''}weekly review${isCatchUp ? ' (catch-up)' : ''}...`);
    weeklyRunning = true;
    if (isCatchUp) weeklyCatchUpAttempted = true;
    runWeeklyReview()
      .then(() => { if (isCatchUp) weeklyCatchUpAttempted = false; })
      .catch(err => {
        if (isMaintenanceHold(err)) {
          if (isCatchUp) weeklyCatchUpAttempted = false;
          logHeldRun('Weekly review');
          return;
        }
        lastWeeklyFailure = new Date();
        logRunFailure(err, `${isCatchUp ? 'Catch-up w' : 'W'}eekly review`, isCatchUp);
        return recordRunFailure('lastWeeklyReviewError', err, lastWeeklyFailure);
      })
      .finally(() => { weeklyRunning = false; });
  }
}

/**
 * Start the Brain scheduler
 */
export function startBrainScheduler() {
  console.log('🧠 Scheduler: Starting Brain scheduler...');
  checkSchedule().catch(err => {
    console.error(`🧠 Scheduler: Initial check failed: ${err.message}`);
  });

  schedule({
    id: 'brain-schedule-check',
    type: 'interval',
    intervalMs: CHECK_INTERVAL_MS,
    metadata: { source: 'brainScheduler' },
    handler: () => {
      void checkSchedule().catch(err => {
        console.error(`🧠 Scheduler: Check failed: ${err.message}`);
      });
    },
  });
  schedule({
    id: 'brain-source-watch-check',
    type: 'interval',
    intervalMs: CHECK_INTERVAL_MS,
    metadata: { source: 'brainScheduler' },
    handler: () => {
      void import('../sourceWatches.js')
        .then(({ checkDueSourceWatches }) => checkDueSourceWatches())
        .catch(err => console.error(`❌ Source watch scheduler failed: ${err.code ?? err.name}`));
    },
  });
  schedule({
    id: 'brain-idea-workbench-check',
    type: 'interval',
    intervalMs: CHECK_INTERVAL_MS,
    metadata: { source: 'brainScheduler' },
    handler: () => {
      void import('./ideaWorkbench.js')
        .then(({ checkIdeaWorkbench }) => checkIdeaWorkbench())
        .catch(err => console.error(`❌ Idea Workbench scheduler failed: ${err.code ?? err.name}`));
    },
  });
  schedule({
    id: 'catalog-idea-review-check',
    type: 'interval',
    intervalMs: CHECK_INTERVAL_MS,
    metadata: { source: 'brainScheduler' },
    handler: () => {
      void import('../catalog/ideaReviews.js')
        .then(({ checkQueuedIdeaReviews }) => checkQueuedIdeaReviews())
        .catch(err => console.error(`❌ Catalog idea review failed: ${err.code ?? err.name}`));
    },
  });
  console.log('🧠 Scheduler: Brain scheduler started');
}
