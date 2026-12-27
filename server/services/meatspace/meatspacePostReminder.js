/**
 * MeatSpace POST Daily Reminder Scheduler
 *
 * Optional, opt-in (default OFF) scheduled nudge: fires a single deterministic
 * (no LLM) in-app notification at a user-chosen time-of-day when today's POST
 * (Power On Self Test) session is still incomplete.
 *
 * All the scheduling machinery — cron registration, the feature gate, the
 * fire-time re-read, the day-scoped duplicate guard, the missed-slot catch-up
 * and its `updatedAt` floors, the timezone reconcile — lives in
 * dailyReminderScheduler.js. This module is the two things that are actually
 * specific to POST: what "already handled today" means (any scored session or
 * training entry on today's local day) and what the nudge says.
 */

import { createDailyReminderScheduler } from '../dailyReminderScheduler.js';
import { filterPostEvidenceHistory, hasPostActivityOnDay } from '../../lib/post/postStreak.js';
import { getPostConfig, postConfigEvents } from './postConfig.js';
import { getPostSessions } from './postSessionHistory.js';
import { getAllTrainingEntries } from '../postTrainingLogStore.js';
import { replaceByMetadata, NOTIFICATION_TYPES, PRIORITY_LEVELS } from '../notifications.js';
import { claimQueueDelivery } from '../reviewQueueDelivery.js';
import { recordPostFunnelStep } from './meatspacePostFunnel.js';

export const POST_REMINDER_EVENT_ID = 'post-daily-reminder';

const scheduler = createDailyReminderScheduler({
  id: POST_REMINDER_EVENT_ID,
  logPrefix: '🔔 POST reminder',
  source: 'meatspacePostReminder',
  featureId: 'post',
  notificationType: NOTIFICATION_TYPES.DAILY_POST_REMINDER,
  readReminderSlice: async () => (await getPostConfig()).reminder,
  // Derive each scored session and training entry's local calendar day via
  // `hasPostActivityOnDay` (which uses `recordDayKey`, preferring precise
  // `startedAt` / `completedAt` / `timestamp` instants over any stored `date`
  // bucket with legacy date-only fallback), matching `getPostStats` and
  // `summarizePostEngagement`.
  alreadyHandledToday: async ({ timezone, todayStr }) => {
    const [sessions, trainingEntries] = await Promise.all([
      getPostSessions(),
      getAllTrainingEntries(),
    ]);
    const evidence = filterPostEvidenceHistory({ sessions, training: trainingEntries });
    return hasPostActivityOnDay(evidence.sessions, evidence.training, todayStr, timezone);
  },
  notify: async ({ todayStr }) => {
    const delivery = await claimQueueDelivery('product:daily-post', 'scheduled', todayStr);
    if (!delivery.claimed) return;
    // The reminder of an earlier day says "today", so the new one takes its place.
    await replaceByMetadata('actionId', 'product:daily-post', {
      type: NOTIFICATION_TYPES.DAILY_POST_REMINDER,
      title: "Today's POST is still open",
      description: "A short Power On Self Test session is ready when you are.",
      priority: PRIORITY_LEVELS.LOW,
      link: '/post/launcher?start=one&from=reminder',
      metadata: { actionId: 'product:daily-post', occurrence: todayStr },
    });
    await recordPostFunnelStep('shown', 'reminder');
    console.log(`🔔 POST reminder: nudge sent (today's session incomplete)`);
  },
  configEvents: { emitter: postConfigEvents, event: 'post-config:updated' }
});

export const firePostReminderIfIncomplete = scheduler.fire;
export const registerPostReminderSchedule = scheduler.register;
export const stopPostReminderSchedule = scheduler.stop;
