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
 * specific to POST: what "already handled today" means (today's session
 * completed) and what the nudge says.
 */

import { createDailyReminderScheduler } from '../dailyReminderScheduler.js';
import { recordDayKey } from '../../lib/post/postStreak.js';
import { getPostConfig, postConfigEvents } from './postConfig.js';
import { getPostSessions } from './postSessionHistory.js';
import { getAllTrainingEntries } from '../postTrainingLogStore.js';
import { addNotification, NOTIFICATION_TYPES, PRIORITY_LEVELS } from '../notifications.js';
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
  // Derive each record's local calendar day via `recordDayKey` (preferring
  // precise `startedAt` / `completedAt` / `timestamp` instants over any stored
  // `date` bucket, with legacy date-only fallback), matching
  // `summarizePostEngagement`.
  alreadyHandledToday: async ({ timezone, todayStr }) => {
    const [sessions, trainingEntries] = await Promise.all([
      getPostSessions(),
      getAllTrainingEntries(),
    ]);
    return sessions.some(s => recordDayKey(s, timezone) === todayStr)
      || trainingEntries.some(e => recordDayKey(e, timezone) === todayStr);
  },
  notify: async ({ todayStr }) => {
    const delivery = await claimQueueDelivery('product:daily-post', 'scheduled', todayStr);
    if (!delivery.claimed) return;
    await addNotification({
      type: NOTIFICATION_TYPES.DAILY_POST_REMINDER,
      title: "Today's POST is still open",
      description: "You haven't completed a Power On Self Test session today — a quick one keeps your streak alive.",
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
