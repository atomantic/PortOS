import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

vi.mock('./calendarAccounts.js', () => ({
  getAccount: vi.fn(),
  listAccounts: vi.fn(),
  updateSyncStatus: vi.fn(),
  updateSubcalendars: vi.fn(),
  mergeDiscoveredSubcalendars: vi.fn()
}));

// Force the "no OAuth configured" path deterministically. Without this mock
// the test reads the developer's REAL Google credentials/tokens off disk —
// on a machine with credentials configured, the auth client materializes and
// the sync fails later with a GaxiosError (400 invalid_grant) instead of the
// 401 this test pins.
vi.mock('./googleAuth.js', () => ({
  getAuthenticatedClient: vi.fn(async () => null),
  GOOGLE_API_TIMEOUT_MS: 30_000,
}));

// tribe.js is loaded dynamically by logCalendarTouchpoints and purgeDisabledSubcalendars;
// mock it so the producer test asserts without a live Postgres.
vi.mock('./askConversations.js', () => ({ eraseSources: vi.fn().mockResolvedValue(0) }));
vi.mock('./tribe.js', () => ({
  autoLogTouchpoints: vi.fn().mockResolvedValue({ created: 0, matched: 0 }),
  deleteAutoTouchpoints: vi.fn().mockResolvedValue({ touchpoints: 0, auditRows: 0 }),
}));

vi.mock('../lib/fileUtils.js', async importOriginal => ({
  ...makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('calendar-cache-defaults-') }),
  ensureDir: vi.fn(),
  readJSONFile: vi.fn(),
  atomicWrite: vi.fn(),
}));
vi.mock('./calendarApiSync.js', () => ({ syncOutlookCalendarApi: vi.fn() }));
vi.mock('./activityDigest.js', () => ({ refreshDigestsAfterErase: vi.fn(async () => {}) }));
vi.mock('./humanActivity.js', () => ({
  calendarActivityCandidates: vi.fn(() => []),
  recordEvents: vi.fn(),
  deleteEvents: vi.fn().mockResolvedValue({ deleted: 0 }),
}));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));
vi.mock('../lib/timezone.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolveCalendarInstant: vi.fn((...args) => actual.resolveCalendarInstant(...args)),
  };
});

import { readJSONFile, atomicWrite, ensureDir } from '../lib/fileUtils.js';
import { syncOutlookCalendarApi } from './calendarApiSync.js';
import { syncAccount, logCalendarTouchpoints, purgeDisabledSubcalendars, loadCache, getEvents, CACHE_DIR } from './calendarSync.js';
import { getUserTimezone } from './userTimezone.js';
import { localDayWindowUtc, resolveCalendarInstant } from '../lib/timezone.js';
import { toUserDayKey } from '../lib/activeDays.js';
import { eraseSources } from './askConversations.js';
import { autoLogTouchpoints, deleteAutoTouchpoints } from './tribe.js';
import { deleteEvents } from './humanActivity.js';
import { refreshDigestsAfterErase } from './activityDigest.js';
import { pushSyncEvents } from './calendarGoogleSync.js';
import { apiSyncAccount, apiDiscoverCalendars } from './calendarGoogleApiSync.js';
import { getAccount, listAccounts } from './calendarAccounts.js';

const ACCOUNT_ID = '11111111-1111-1111-1111-111111111111';

// Pins the service-level ServerError statuses the calendar routes rely on —
// routes/calendar.test.js covers the route↔envelope mapping with mocked
// services, so without these a service status regression wouldn't fail CI.
describe('calendar sync services throw ServerError with the documented statuses', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('calendarSync.syncAccount', () => {
    it('throws 404 for an unknown account', async () => {
      getAccount.mockResolvedValue(null);
      await expect(syncAccount(ACCOUNT_ID, null)).rejects.toMatchObject({ status: 404, message: 'Account not found' });
    });

    it('throws 400 for a disabled account', async () => {
      getAccount.mockResolvedValue({ id: ACCOUNT_ID, enabled: false });
      await expect(syncAccount(ACCOUNT_ID, null)).rejects.toMatchObject({ status: 400, message: 'Account is disabled' });
    });
  });

  describe('calendarGoogleApiSync', () => {
    it('apiSyncAccount throws 401 when Google OAuth is not configured', async () => {
      // No credentials/tokens on disk in the test env → getAuthenticatedClient() is null.
      getAccount.mockResolvedValue({ id: ACCOUNT_ID, type: 'google-calendar', subcalendars: [{ calendarId: 'a', enabled: true }] });
      await expect(apiSyncAccount(ACCOUNT_ID, null)).rejects.toMatchObject({ status: 401 });
    });

    it('apiDiscoverCalendars throws 404 for an unknown account', async () => {
      getAccount.mockResolvedValue(null);
      await expect(apiDiscoverCalendars(ACCOUNT_ID)).rejects.toMatchObject({ status: 404 });
    });
  });
});

describe('logCalendarTouchpoints — candidate building (#2033)', () => {
  const PAST = '2020-01-01T10:00:00Z';
  const FUTURE = new Date(Date.now() + 7 * 86400000).toISOString();

  beforeEach(() => {
    autoLogTouchpoints.mockClear();
    autoLogTouchpoints.mockResolvedValue({ created: 1, matched: 1 });
  });

  it('builds a calendar candidate with a stable per-event dedupe key and metadata.subcalendarId', async () => {
    await logCalendarTouchpoints(ACCOUNT_ID, [
      {
        externalId: 'evt-1',
        subcalendarId: 'work@example.com',
        title: 'Coffee with Ada',
        location: 'Cafe',
        startTime: PAST,
        organizer: { name: 'Ada', email: 'ada@work.com' },
        attendees: [{ name: 'Me', email: 'me@x.com' }],
      },
      {
        externalId: 'evt-2',
        title: 'Outlook Sync',
        startTime: PAST,
        attendees: [{ name: 'Ada', email: 'ada@work.com' }],
      },
    ]);

    expect(autoLogTouchpoints).toHaveBeenCalledTimes(1);
    const [candidates] = autoLogTouchpoints.mock.calls[0];
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      source: 'calendar',
      dedupeKey: `cal:${ACCOUNT_ID}:evt-1`,
      calendarEventId: 'evt-1',
      happenedAt: new Date(PAST).toISOString(),
      summary: 'Coffee with Ada',
      metadata: { subcalendarId: 'work@example.com' },
    });
    expect(candidates[0].identities).toHaveLength(2);
    expect(candidates[1].metadata.subcalendarId).toBeNull();
  });

  it('skips future, cancelled, declined, and attendee-less events', async () => {
    await logCalendarTouchpoints(ACCOUNT_ID, [
      { externalId: 'future', startTime: FUTURE, attendees: [{ email: 'ada@work.com' }] },
      { externalId: 'cancelled', startTime: PAST, isCancelled: true, attendees: [{ email: 'ada@work.com' }] },
      { externalId: 'declined', startTime: PAST, myStatus: 'declined', attendees: [{ email: 'ada@work.com' }] },
      { externalId: 'empty', startTime: PAST, attendees: [] },
    ]);
    // All four filtered out → producer never calls the logger.
    expect(autoLogTouchpoints).not.toHaveBeenCalled();
  });
});

describe('purgeDisabledSubcalendars — cache and derived store erasure (#18229)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deleteEvents.mockResolvedValue({ deleted: 0 });
    deleteAutoTouchpoints.mockResolvedValue({ touchpoints: 0, auditRows: 0 });
  });

  it('purges disabled and dormant subcalendars from cache, Timeline, and Tribe while preserving active keys', async () => {
    getAccount.mockResolvedValue({
      id: ACCOUNT_ID,
      type: 'google-calendar',
      subcalendars: [
        { calendarId: 'enabled-cal', enabled: true, dormant: false },
        { calendarId: 'disabled-cal', enabled: false, dormant: false },
        { calendarId: 'dormant-cal', enabled: true, dormant: true },
      ],
    });
    readJSONFile.mockResolvedValue({
      events: [
        { id: '1', externalId: 'gcal-keep', subcalendarId: 'enabled-cal' },
        { id: '2', externalId: 'gcal-shared', subcalendarId: 'enabled-cal' },
        { id: '3', externalId: 'gcal-shared', subcalendarId: 'disabled-cal' },
        { id: '4', externalId: 'gcal-off', subcalendarId: 'disabled-cal' },
        { id: '5', externalId: 'gcal-dormant', subcalendarId: 'dormant-cal' },
        { id: '6', externalId: 'no-subcal' },
      ],
    });

    deleteEvents.mockResolvedValueOnce({ deleted: 1, days: ['2026-07-04'] });
    const result = await purgeDisabledSubcalendars(ACCOUNT_ID);
    expect(result).toEqual({ purged: 3, remaining: 3 });
    expect(atomicWrite.mock.calls.at(-1)[1].events.map(e => e.id)).toEqual(['1', '2', '6']);
    expect(refreshDigestsAfterErase).toHaveBeenCalledExactlyOnceWith(['2026-07-04']);
    expect(deleteEvents).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      source: 'calendar',
      subcalendarIds: ['disabled-cal', 'dormant-cal'],
      calendarEventIds: ['gcal-off', 'gcal-dormant'],
    });
    expect(deleteAutoTouchpoints).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      subcalendarIds: ['disabled-cal', 'dormant-cal'],
      calendarEventIds: ['gcal-off', 'gcal-dormant'],
    });
    const matches = eraseSources.mock.calls[0][0];
    expect(['3', '4', '5'].map(id => matches({ id: `calendar:${id}` }))).toEqual([true, true, true]);
    expect(['1', '2', '6'].map(id => matches({ id: `calendar:${id}` }))).toEqual([false, false, false]);
  });

  it('still erases Postgres copies for disabled subcalendars even when cache has zero matching events', async () => {
    getAccount.mockResolvedValue({
      id: ACCOUNT_ID,
      type: 'google-calendar',
      subcalendars: [
        { calendarId: 'enabled-cal', enabled: true, dormant: false },
        { calendarId: 'disabled-cal', enabled: false, dormant: false },
      ],
    });
    readJSONFile.mockResolvedValue({ events: [{ id: '1', externalId: 'gcal-keep', subcalendarId: 'enabled-cal' }] });

    expect(await purgeDisabledSubcalendars(ACCOUNT_ID)).toEqual({ purged: 0, remaining: 1 });
    expect(deleteEvents).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      source: 'calendar',
      subcalendarIds: ['disabled-cal'],
    });
    expect(deleteAutoTouchpoints).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      subcalendarIds: ['disabled-cal'],
    });
  });

  it('skips derived erasure when all subcalendars are enabled and none are purged', async () => {
    getAccount.mockResolvedValue({
      id: ACCOUNT_ID,
      type: 'google-calendar',
      subcalendars: [{ calendarId: 'enabled-cal', enabled: true, dormant: false }],
    });
    readJSONFile.mockResolvedValue({ events: [{ id: '1', externalId: 'gcal-keep', subcalendarId: 'enabled-cal' }] });

    expect(await purgeDisabledSubcalendars(ACCOUNT_ID)).toEqual({ purged: 0, remaining: 1 });
    expect(deleteEvents).not.toHaveBeenCalled();
    expect(deleteAutoTouchpoints).not.toHaveBeenCalled();
  });
});


describe('Outlook batch identity reconciliation (#8635)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAccount.mockResolvedValue({
      id: ACCOUNT_ID, name: 'Example Account', enabled: true, type: 'outlook-calendar',
    });
    readJSONFile.mockResolvedValue({ events: [] });
  });

  it('counts overlapping page events once and retains the last mutable fields', async () => {
    syncOutlookCalendarApi.mockResolvedValue([
      { id: 'first', externalId: 'a', title: 'Earlier' },
      { id: 'second', externalId: 'a', title: 'Latest' },
    ]);
    expect(await syncAccount(ACCOUNT_ID)).toMatchObject({ newEvents: 1, total: 1 });
    expect(atomicWrite.mock.calls.at(-1)[1].events).toEqual([
      { id: 'first', externalId: 'a', title: 'Latest' },
    ]);
  });

  it.each(['success', 'partial'])('heals old duplicates with a stable id during %s sync', async status => {
    const omitted = { id: 'omitted', externalId: 'b' };
    readJSONFile.mockResolvedValue({ events: [
      { id: 'retained', externalId: 'a', title: 'Old' },
      { id: 'duplicate', externalId: 'a', title: 'Stale' },
      omitted,
    ] });
    syncOutlookCalendarApi.mockResolvedValue({
      status, events: [{ id: 'incoming', externalId: 'a', title: 'Current' }],
    });
    expect(await syncAccount(ACCOUNT_ID)).toMatchObject({
      newEvents: 0, total: status === 'partial' ? 2 : 1,
      pruned: status === 'partial' ? 0 : 1,
    });
    expect(atomicWrite.mock.calls.at(-1)[1].events).toEqual([
      { id: 'retained', externalId: 'a', title: 'Current' },
      ...(status === 'partial' ? [omitted] : []),
    ]);
  });
});

describe('calendar:sync:started is always paired with a terminal event', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile.mockResolvedValue({ events: [] });
  });

  const emittedEvents = io => io.emit.mock.calls.map(([name]) => name);

  it('emits completed with status skipped when the Outlook token is unavailable', async () => {
    getAccount.mockResolvedValue({ id: ACCOUNT_ID, name: 'Example Account', enabled: true, type: 'outlook-calendar' });
    syncOutlookCalendarApi.mockResolvedValue(null);
    const io = recordingOperatorIo();
    expect(await syncAccount(ACCOUNT_ID, io)).toMatchObject({ status: 'skipped' });
    expect(io.emit).toHaveBeenCalledWith('calendar:sync:completed', {
      accountId: ACCOUNT_ID, newEvents: 0, pruned: 0, status: 'skipped',
    });
    expect(emittedEvents(io)).toEqual(['calendar:sync:started', 'calendar:sync:completed']);
  });

  it('emits completed with status push-only for google-calendar accounts', async () => {
    getAccount.mockResolvedValue({ id: ACCOUNT_ID, name: 'Example Account', enabled: true, type: 'google-calendar' });
    const io = recordingOperatorIo();
    expect(await syncAccount(ACCOUNT_ID, io)).toMatchObject({ status: 'push-only' });
    expect(io.emit).toHaveBeenCalledWith('calendar:sync:completed', {
      accountId: ACCOUNT_ID, newEvents: 0, pruned: 0, status: 'push-only',
    });
    expect(emittedEvents(io)).toEqual(['calendar:sync:started', 'calendar:sync:completed']);
  });
});

describe('Outlook windowed prune (#12961)', () => {
  it('prunes only in-window events missing from the batch', async () => {
    const day = 24 * 60 * 60 * 1000;
    const at = d => new Date(Date.now() + d * day).toISOString();
    getAccount.mockResolvedValue({ id: ACCOUNT_ID, name: 'Example Account', enabled: true, type: 'outlook-calendar' });
    const old = { id: 'old', externalId: 'old', startTime: at(-20), endTime: at(-20) };
    const far = { id: 'far', externalId: 'far', startTime: at(200), endTime: at(200) };
    const gone = { id: 'gone', externalId: 'gone', startTime: at(2), endTime: at(2) };
    const kept = { id: 'kept', externalId: 'kept', startTime: at(3), endTime: at(3) };
    readJSONFile.mockResolvedValue({ events: [old, far, gone, kept] });
    syncOutlookCalendarApi.mockResolvedValue({
      status: 'success', events: [kept],
      dateRange: { pastDate: new Date(Date.now() - 7 * day), futureDate: new Date(Date.now() + 90 * day) },
    });
    expect(await syncAccount(ACCOUNT_ID)).toMatchObject({ pruned: 1 });
    expect(atomicWrite.mock.calls.at(-1)[1].events.map(e => e.id).sort()).toEqual(['far', 'kept', 'old']);
  });
});

describe('getEvents places all-day events on the user\'s local day', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const actual = await vi.importActual('../lib/fileUtils.js');
    ensureDir.mockImplementation(actual.ensureDir);
    readJSONFile.mockImplementation(actual.readJSONFile);
    atomicWrite.mockImplementation(actual.atomicWrite);
    await rm(CACHE_DIR, { recursive: true, force: true });
    getAccount.mockResolvedValue({ id: ACCOUNT_ID, type: 'google-calendar' });
    listAccounts.mockResolvedValue([{ id: ACCOUNT_ID, type: 'google-calendar' }]);
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    await ensureDir(CACHE_DIR);
    await writeFile(join(CACHE_DIR, `${ACCOUNT_ID}.json`), JSON.stringify({
      events: [
        { id: 'jul3', title: 'July 3', isAllDay: true, startTime: '2026-07-03T00:00:00', endTime: '2026-07-04T00:00:00' },
        { id: 'jul4', title: 'July 4', isAllDay: true, startTime: '2026-07-04T00:00:00', endTime: '2026-07-05T00:00:00' },
        { id: 'jul5', title: 'July 5', isAllDay: true, startTime: '2026-07-05T00:00:00.000Z', endTime: '2026-07-06T00:00:00.000Z' },
        { id: 'dinner', title: 'Dinner', startTime: '2026-07-05T03:00:00Z', endTime: '2026-07-05T04:00:00Z' },
        { id: 'eve', title: 'Previous evening', startTime: '2026-07-04T02:00:00Z', endTime: '2026-07-04T03:00:00Z' },
      ],
    }));
  });

  afterEach(() => {
    getUserTimezone.mockReset();
    getUserTimezone.mockResolvedValue('UTC');
  });

  it('includes that local date\'s all-day and timed events and not the neighbors', async () => {
    const july4 = localDayWindowUtc('America/Los_Angeles', new Date('2026-07-04T20:00:00Z'));
    const agenda = await getEvents({
      accountId: ACCOUNT_ID, startDate: july4.startDate, endDate: july4.endDate, limit: 20,
    });
    expect(agenda.events.map(event => event.title)).toEqual(['July 4', 'Dinner']);

    // Daily review asks with zoneless wall-clock bounds, not UTC instants.
    const review = await getEvents({
      accountId: ACCOUNT_ID,
      startDate: '2026-07-04T00:00:00',
      endDate: '2026-07-04T23:59:59',
      limit: 20,
    });
    expect(review.events.map(event => event.title)).toEqual(['July 4', 'Dinner']);
  });

  it('returns nothing when a requested bound cannot be read', async () => {
    const agenda = await getEvents({
      accountId: ACCOUNT_ID,
      startDate: '2026-07-04T00:00:00',
      endDate: 'not-a-date',
      limit: 20,
    });
    expect(agenda).toEqual({ events: [], total: 0 });
  });

  it('keeps each daylight-saving transition day inside that local day', async () => {
    await writeFile(join(CACHE_DIR, `${ACCOUNT_ID}.json`), JSON.stringify({
      events: [
        { id: 'spring-late', title: 'Spring late', startTime: '2026-03-08T23:30:00', endTime: '2026-03-09T00:00:00' },
        { id: 'spring-next', title: 'Spring next', startTime: '2026-03-09T00:30:00', endTime: '2026-03-09T01:00:00' },
        { id: 'fall-late', title: 'Fall late', startTime: '2026-11-01T23:30:00', endTime: '2026-11-02T00:00:00' },
        { id: 'fall-next', title: 'Fall next', startTime: '2026-11-02T00:30:00', endTime: '2026-11-02T01:00:00' },
      ],
    }));
    const spring = await getEvents({
      accountId: ACCOUNT_ID,
      startDate: '2026-03-08T00:00:00',
      endDate: '2026-03-08T23:59:59',
      limit: 20,
    });
    expect(spring.events.map(event => event.title)).toEqual(['Spring late']);
    const fall = await getEvents({
      accountId: ACCOUNT_ID,
      startDate: '2026-11-01T00:00:00',
      endDate: '2026-11-01T23:59:59',
      limit: 20,
    });
    expect(fall.events.map(event => event.title)).toEqual(['Fall late']);
  });

  it('orders floating, all-day, tied, and missing-startTime events consistently across single-account and aggregate reads', async () => {
    const events = [
      { id: 'floating-late', title: 'Floating late', startTime: '2026-07-04T15:00:00', endTime: '2026-07-04T16:00:00' },
      { id: 'tie-a', title: 'Tie A', startTime: '2026-07-04T09:00:00', endTime: '2026-07-04T10:00:00' },
      { id: 'tie-b', title: 'Tie B', startTime: '2026-07-04T09:00:00', endTime: '2026-07-04T09:30:00' },
      { id: 'all-day', title: 'All day', isAllDay: true, startTime: '2026-07-04T00:00:00.000Z', endTime: '2026-07-05T00:00:00.000Z' },
      { id: 'end-only', title: 'End only', startTime: null, endTime: '2026-07-04T12:00:00' },
    ];
    await writeFile(join(CACHE_DIR, `${ACCOUNT_ID}.json`), JSON.stringify({ events }));

    const expectedOrder = ['end-only', 'all-day', 'tie-a', 'tie-b', 'floating-late'];
    const single = await getEvents({
      accountId: ACCOUNT_ID,
      startDate: '2026-07-04T00:00:00',
      endDate: '2026-07-04T23:59:59',
      limit: 20,
    });
    expect(single.total).toBe(5);
    expect(single.events.map(e => e.id)).toEqual(expectedOrder);

    const aggregate = await getEvents({
      startDate: '2026-07-04T00:00:00',
      endDate: '2026-07-04T23:59:59',
      limit: 20,
    });
    expect(aggregate.total).toBe(5);
    expect(aggregate.events.map(e => e.id)).toEqual(expectedOrder);
  });

  it('resolves event timestamps in O(N) calls rather than O(N log N) during sorting', async () => {
    const count = 64;
    const events = Array.from({ length: count }, (_, i) => {
      const day = String((count - i - 1) % 28 + 1).padStart(2, '0');
      const hour = String((count - i - 1) % 23).padStart(2, '0');
      return i % 3 === 0
        ? { id: `e-${i}`, title: `All day ${i}`, isAllDay: true, startTime: `2026-07-${day}T00:00:00`, endTime: `2026-07-${day}T23:59:59` }
        : { id: `e-${i}`, title: `Event ${i}`, startTime: `2026-07-${day}T${hour}:00:00`, endTime: `2026-07-${day}T${hour}:30:00` };
    });
    await writeFile(join(CACHE_DIR, `${ACCOUNT_ID}.json`), JSON.stringify({ events }));

    resolveCalendarInstant.mockClear();
    const unbounded = await getEvents({ accountId: ACCOUNT_ID, limit: count });
    expect(unbounded.total).toBe(count);
    // Exactly one resolveCalendarInstant call per event when no date filter is applied.
    expect(resolveCalendarInstant).toHaveBeenCalledTimes(count);

    resolveCalendarInstant.mockClear();
    const bounded = await getEvents({
      accountId: ACCOUNT_ID,
      startDate: '2026-07-01T00:00:00',
      endDate: '2026-07-31T23:59:59',
      limit: count,
    });
    expect(bounded.total).toBe(count);
    // At most 2 calls per event (startTime + endTime) — never O(N log N) comparator calls.
    expect(resolveCalendarInstant.mock.calls.length).toBeLessThanOrEqual(count * 2);
  });
});

describe('logCalendarTouchpoints waits for an all-day event\'s local end', () => {
  afterEach(() => {
    vi.useRealTimers();
    getUserTimezone.mockReset();
    getUserTimezone.mockResolvedValue('UTC');
  });

  it('does not log a July 4 all-day event while it is still July 4 locally', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-05T01:00:00Z'));
    await logCalendarTouchpoints(ACCOUNT_ID, [{
      externalId: 'jul4',
      title: 'July 4',
      isAllDay: true,
      startTime: '2026-07-04T00:00:00',
      endTime: '2026-07-05T00:00:00',
      attendees: [{ email: 'ada@work.com' }],
    }]);
    expect(autoLogTouchpoints).not.toHaveBeenCalled();
  });

  it('dates an all-day touchpoint on the local calendar day', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-05T08:00:00Z'));
    autoLogTouchpoints.mockClear();
    autoLogTouchpoints.mockResolvedValue({ created: 1, matched: 1 });
    await logCalendarTouchpoints(ACCOUNT_ID, [{
      externalId: 'jul4',
      title: 'July 4',
      isAllDay: true,
      startTime: '2026-07-04T00:00:00.000Z',
      endTime: '2026-07-05T00:00:00.000Z',
      attendees: [{ email: 'ada@work.com' }],
    }]);
    expect(autoLogTouchpoints).toHaveBeenCalledTimes(1);
    const [candidates] = autoLogTouchpoints.mock.calls[0];
    expect(toUserDayKey(candidates[0].happenedAt, 'America/Los_Angeles')).toBe('2026-07-04');
  });
});

// Real file I/O is essential: cloning a mock's ENOENT fallback hides the bug.
afterAll(cleanupTempDataRoots);

describe('calendar cache default isolation', () => {
  const OTHER_ID = '22222222-2222-2222-2222-222222222222';

  beforeEach(async () => {
    vi.clearAllMocks();
    const actual = await vi.importActual('../lib/fileUtils.js');
    ensureDir.mockImplementation(actual.ensureDir);
    readJSONFile.mockImplementation(actual.readJSONFile);
    atomicWrite.mockImplementation(actual.atomicWrite);
    await rm(CACHE_DIR, { recursive: true, force: true });
    const accounts = [ACCOUNT_ID, OTHER_ID].map(id => ({ id, type: 'google-calendar' }));
    getAccount.mockImplementation(async id => accounts.find(account => account.id === id));
    listAccounts.mockResolvedValue(accounts);
  });

  it('excludes Google calendar caches before model paging while retaining ordinary reads', async () => {
    listAccounts.mockResolvedValue([{ id: ACCOUNT_ID, type: 'google-calendar' }, { id: OTHER_ID, type: 'outlook-calendar' }]);
    await ensureDir(CACHE_DIR);
    for (const [id, title, date] of [[ACCOUNT_ID, 'private Google title', '2026-01-01'], [OTHER_ID, 'Outlook title', '2026-01-02']]) {
      await writeFile(join(CACHE_DIR, `${id}.json`), JSON.stringify({ events: [{ id, title, startTime: `${date}T12:00:00Z` }] }));
    }
    expect(await getEvents({ limit: 1 })).toMatchObject({ events: [{ title: 'private Google title' }], total: 2 });
    expect(await getEvents({ limit: 1, forModel: true })).toMatchObject({ events: [{ title: 'Outlook title' }], total: 1, googleAccountsExcluded: true });
    expect(await getEvents({ accountId: ACCOUNT_ID, forModel: true })).toMatchObject({ events: [], googleAccountsExcluded: true });
  });

  it('keeps first Google pushes and aggregate events in their own account caches', async () => {
    const rawEvent = id => ({
      id, summary: id,
      start: { dateTime: '2099-01-01T10:00:00Z' },
      end: { dateTime: '2099-01-01T11:00:00Z' }
    });
    await pushSyncEvents(ACCOUNT_ID, 'calendar-a', 'Example A', [rawEvent('event-a')]);
    const first = await loadCache(ACCOUNT_ID);
    const absent = await loadCache(OTHER_ID);
    const anotherAbsent = await loadCache(OTHER_ID);
    expect(absent).toEqual({ syncCursor: null, events: [] });
    expect(absent).not.toBe(first);
    expect(absent.events).not.toBe(first.events);
    expect(absent).not.toBe(anotherAbsent);
    expect(absent.events).not.toBe(anotherAbsent.events);

    await pushSyncEvents(OTHER_ID, 'calendar-b', 'Example B', [rawEvent('event-b')]);
    const persisted = JSON.parse(await readFile(join(CACHE_DIR, `${OTHER_ID}.json`), 'utf8'));
    expect(persisted.events.map(event => event.apiId)).toEqual(['event-b']);
    const aggregate = await getEvents();
    expect(aggregate.total).toBe(2);
    expect(aggregate.events.map(event => [event.apiId, event.accountId])).toEqual(
      expect.arrayContaining([['event-a', ACCOUNT_ID], ['event-b', OTHER_ID]])
    );
  });

  it('isolates invalid-shape fallbacks and preserves valid stored caches', async () => {
    await ensureDir(CACHE_DIR);
    await writeFile(join(CACHE_DIR, `${ACCOUNT_ID}.json`), JSON.stringify({ events: null }));
    await writeFile(join(CACHE_DIR, `${OTHER_ID}.json`), JSON.stringify({ events: {} }));
    const first = await loadCache(ACCOUNT_ID);
    const second = await loadCache(OTHER_ID);
    expect(first).not.toBe(second);
    expect(first.events).not.toBe(second.events);
    first.events.push({ id: 'unsaved' });
    first.syncCursor = 'unsaved-cursor';
    expect(second).toEqual({ syncCursor: null, events: [] });
    expect(await loadCache(ACCOUNT_ID)).toEqual({ syncCursor: null, events: [] });

    const valid = { syncCursor: 'example-cursor', events: [{ id: 'stored-event' }], extra: true };
    const serialized = JSON.stringify(valid);
    await writeFile(join(CACHE_DIR, `${ACCOUNT_ID}.json`), serialized);
    expect(await loadCache(ACCOUNT_ID)).toEqual(valid);
    expect(await readFile(join(CACHE_DIR, `${ACCOUNT_ID}.json`), 'utf8')).toBe(serialized);
  });
});
