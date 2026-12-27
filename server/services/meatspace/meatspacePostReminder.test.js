/**
 * Tests for the POST daily reminder's own contract. The scheduling machinery —
 * registration gates, catch-up floors, day-scoped de-dupe, reconcile — is
 * shared and covered once in dailyReminderScheduler.test.js; what's left here
 * is what only POST decides: that "already handled today" means a session was
 * started on the user's LOCAL calendar day (not the raw-UTC `session.date`
 * bucket the sessions file is keyed by), and what the nudge itself says.
 *
 * The timezone helpers are deliberately real — the UTC-instant-to-local-day
 * derivation is the thing under test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const settingsEventEmitter = vi.hoisted(() => ({ on() {}, emit() {} }));
const postConfigEventEmitter = vi.hoisted(() => {
  const listeners = {};
  return {
    on(event, fn) { (listeners[event] ||= []).push(fn); },
    emit(event, ...args) { (listeners[event] || []).forEach(fn => fn(...args)); },
  };
});

vi.mock('../eventScheduler.js', () => ({
  schedule: vi.fn(),
  cancel: vi.fn(),
  parseCronToPrevRun: vi.fn()
}));
vi.mock('../userTimezone.js', () => ({
  getUserTimezone: vi.fn().mockResolvedValue('UTC'),
  getTimezoneUpdatedAt: vi.fn().mockResolvedValue(null),
}));
vi.mock('./postConfig.js', () => ({
  getPostConfig: vi.fn(),
  postConfigEvents: postConfigEventEmitter,
}));
vi.mock('./postSessionHistory.js', () => ({ getPostSessions: vi.fn() }));
vi.mock('../postTrainingLogStore.js', () => ({ getAllTrainingEntries: vi.fn() }));
vi.mock('../instanceFeatures.js', () => ({
  isInstanceFeatureEnabled: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications.js', () => ({
  replaceByMetadata: vi.fn().mockResolvedValue({ id: 'n1' }),
  getNotifications: vi.fn().mockResolvedValue([]),
  NOTIFICATION_TYPES: { DAILY_POST_REMINDER: 'daily_post_reminder' },
  PRIORITY_LEVELS: { LOW: 'low' }
}));
vi.mock('../settings.js', () => ({ settingsEvents: settingsEventEmitter }));
vi.mock('./meatspacePostFunnel.js', () => ({ recordPostFunnelStep: vi.fn() }));
vi.mock('../reviewQueueDelivery.js', () => ({ claimQueueDelivery: vi.fn().mockResolvedValue({ claimed: true, generation: 0 }) }));

const { schedule, cancel } = await import('../eventScheduler.js');
const { getUserTimezone } = await import('../userTimezone.js');
const { getPostConfig } = await import('./postConfig.js');
const { getPostSessions } = await import('./postSessionHistory.js');
const { getAllTrainingEntries } = await import('../postTrainingLogStore.js');
const { isInstanceFeatureEnabled } = await import('../instanceFeatures.js');
const { replaceByMetadata, getNotifications } = await import('../notifications.js');
const { recordPostFunnelStep } = await import('./meatspacePostFunnel.js');
const {
  registerPostReminderSchedule,
  stopPostReminderSchedule,
  POST_REMINDER_EVENT_ID
} = await import('./meatspacePostReminder.js');

async function fireScheduledReminder() {
  await registerPostReminderSchedule();
  await schedule.mock.calls.at(-1)[0].handler();
}

beforeEach(() => {
  stopPostReminderSchedule();
  vi.clearAllMocks();
  vi.useFakeTimers({ now: new Date('2026-07-01T12:00:00.000Z'), toFake: ['Date'] });
  isInstanceFeatureEnabled.mockResolvedValue(true);
  getUserTimezone.mockResolvedValue('UTC');
  getNotifications.mockResolvedValue([]);
  getPostSessions.mockResolvedValue([]);
  getAllTrainingEntries.mockResolvedValue([]);
  getPostConfig.mockResolvedValue({ reminder: { enabled: true, time: '09:00' } });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('scheduled POST reminder handler', () => {
  it('nudges to the POST launcher when no session exists at all', async () => {
    await fireScheduledReminder();

    expect(replaceByMetadata).toHaveBeenCalledTimes(1);
    expect(replaceByMetadata.mock.calls[0][2]).toMatchObject({
      type: 'daily_post_reminder',
      priority: 'low',
      link: '/post/launcher?start=one&from=reminder'
    });
    // The reminder of an earlier day says "today" and goes.
    expect(replaceByMetadata.mock.calls[0].slice(0, 2)).toEqual(['actionId', 'product:daily-post']);
    expect(recordPostFunnelStep).toHaveBeenCalledWith('shown', 'reminder');
  });

  it('does not nag once a session has been started today', async () => {
    getPostSessions.mockResolvedValue([{ startedAt: '2026-07-01T15:00:00.000Z' }]);

    await fireScheduledReminder();

    expect(replaceByMetadata).not.toHaveBeenCalled();
  });

  it('does not nag once a training entry exists for today in the user timezone', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    // 2026-07-01T12:00:00Z is 05:00 PDT on 2026-07-01; 08:30Z is 01:30 PDT on 2026-07-01.
    getAllTrainingEntries.mockResolvedValue([{ timestamp: '2026-07-01T08:30:00.000Z' }]);

    await fireScheduledReminder();

    expect(replaceByMetadata).not.toHaveBeenCalled();
  });

  it('nags when the only training entry is from yesterday in the user timezone', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    // 04:00Z on July 1 is 21:00 PDT on June 30 — yesterday locally.
    getAllTrainingEntries.mockResolvedValue([{ date: '2026-07-01', timestamp: '2026-07-01T04:00:00.000Z' }]);

    await fireScheduledReminder();

    expect(replaceByMetadata).toHaveBeenCalledTimes(1);
  });

  it('nags when every session on record is from a different local day', async () => {
    getPostSessions.mockResolvedValue([{ startedAt: '2026-06-30T15:00:00.000Z' }]);

    await fireScheduledReminder();

    expect(replaceByMetadata).toHaveBeenCalledTimes(1);
  });

  it('falls back to stored date when a legacy session has no timestamp instant', async () => {
    getPostSessions.mockResolvedValue([{ date: '2026-07-01' }]); // no startedAt

    await fireScheduledReminder();

    expect(replaceByMetadata).not.toHaveBeenCalled();
  });

  it('ignores an undatable session missing both timestamps and date rather than crashing', async () => {
    getPostSessions.mockResolvedValue([{}]);

    await fireScheduledReminder();

    expect(replaceByMetadata).toHaveBeenCalledTimes(1);
  });

  it('does not nag once a training entry has been completed today', async () => {
    getAllTrainingEntries.mockResolvedValue([
      { date: '2026-07-01', timestamp: '2026-07-01T08:30:00.000Z', module: 'memory', drillType: 'memory-practice' }
    ]);

    await fireScheduledReminder();

    expect(replaceByMetadata).not.toHaveBeenCalled();
  });

  it('nags when training entries are only from a different local day', async () => {
    getAllTrainingEntries.mockResolvedValue([
      { date: '2026-06-30', timestamp: '2026-06-30T20:00:00.000Z', module: 'morse', drillType: 'morse-copy' }
    ]);

    await fireScheduledReminder();

    expect(replaceByMetadata).toHaveBeenCalledTimes(1);
  });

  it('suppresses reminders for an evening training run matching today in the user local timezone', async () => {
    // 2026-07-02T04:00:00.000Z is 21:00 on 2026-07-01 in America/Los_Angeles.
    vi.setSystemTime(new Date('2026-07-02T04:30:00.000Z'));
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    getAllTrainingEntries.mockResolvedValue([
      { date: '2026-07-02', timestamp: '2026-07-02T04:00:00.000Z', module: 'learn', drillType: 'learn-cards' }
    ]);

    await fireScheduledReminder();

    expect(replaceByMetadata).not.toHaveBeenCalled();
  });

  // Regression: sessions are day-bucketed server-side by a raw-UTC
  // `session.date` string, which for any negative-offset zone rolls over hours
  // before local midnight. The completeness check must derive the local day
  // from the precise `startedAt` instead, or a session finished in that gap is
  // credited to the wrong day.
  it('reads a session\'s local day from startedAt, not its UTC date bucket', async () => {
    // Now is 05:00 on July 1 in Los Angeles. The session's UTC stamp is also
    // July 1, but locally it is 21:00 on JUNE 30 — yesterday — so today is
    // still outstanding and the nudge must go out.
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    getPostSessions.mockResolvedValue([
      { date: '2026-07-01', startedAt: '2026-07-01T04:00:00.000Z' }
    ]);

    await fireScheduledReminder();

    expect(replaceByMetadata).toHaveBeenCalledTimes(1);
  });
});

describe('registerPostReminderSchedule', () => {
  it('registers under the POST reminder id at the configured time', async () => {
    await registerPostReminderSchedule();

    expect(schedule.mock.calls[0][0]).toMatchObject({
      id: POST_REMINDER_EVENT_ID, cron: '0 9 * * *', timezone: 'UTC'
    });
  });

  it('stays silent on an install where the POST feature is off', async () => {
    isInstanceFeatureEnabled.mockResolvedValue(false);

    await registerPostReminderSchedule();

    expect(isInstanceFeatureEnabled).toHaveBeenCalledWith('post');
    expect(schedule).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith(POST_REMINDER_EVENT_ID);
  });

  // updatePostConfig() emits on every save; the reminder re-registers whenever
  // the `reminder` slice was in the patch, whichever caller saved it (#2015).
  it('reschedules when updatePostConfig saves a reminder change', async () => {
    postConfigEventEmitter.emit('post-config:updated', {
      config: { reminder: { enabled: true, time: '09:00' } },
      updates: { reminder: { enabled: true, time: '09:00' } }
    });

    await vi.waitFor(() => expect(schedule).toHaveBeenCalledTimes(1));
  });
});
