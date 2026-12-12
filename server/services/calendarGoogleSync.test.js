import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./calendarAccounts.js', () => ({ getAccount: vi.fn() }));

const persistedCache = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('./calendarSync.js', () => ({
  loadCache: vi.fn(),
  mutateCache: vi.fn(async (id, mutate, sync) => {
    const cache = await loadCache(id);
    const result = await mutate(cache, await getAccount(id));
    await persistedCache(id, cache);
    return result;
  }),
}));

import { pushSyncEvents } from './calendarGoogleSync.js';
import { getAccount } from './calendarAccounts.js';
import { loadCache, mutateCache } from './calendarSync.js';

const ACCOUNT_ID = '22222222-2222-2222-2222-222222222222';
const CAL_ID = 'work@example.com';

const account = () => ({
  id: ACCOUNT_ID,
  name: 'Example Account',
  type: 'google-calendar',
  subcalendars: [{ calendarId: CAL_ID, name: 'Work', enabled: true, dormant: false }],
});

const rawEvent = (id, summary) => ({
  id,
  summary,
  start: { dateTime: '2026-03-02T10:00:00Z' },
  end: { dateTime: '2026-03-02T11:00:00Z' },
});

const savedCache = () => persistedCache.mock.calls.at(-1)[1];

describe('meetingUrl projection (#6289)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAccount.mockResolvedValue(account());
    loadCache.mockResolvedValue({ events: [] });
  });

  const resync = (raw) => pushSyncEvents(ACCOUNT_ID, CAL_ID, 'Work', [raw]);

  const syncOne = async (raw) => {
    await resync(raw);
    return savedCache().events.at(-1);
  };

  it('prefers a structured video entry point over the legacy hangoutLink', async () => {
    const event = await syncOne({
      ...rawEvent('upstream-video', 'Design review'),
      hangoutLink: 'https://meet.example.com/legacy-abc',
      conferenceData: {
        entryPoints: [
          { entryPointType: 'phone', uri: 'tel:+15550100,,987654#' },
          { entryPointType: 'video', uri: 'https://meet.example.com/video-xyz' },
          { entryPointType: 'more', uri: 'https://meet.example.com/more-xyz' },
        ],
      },
    });

    expect(event.meetingUrl).toBe('https://meet.example.com/video-xyz');
  });

  it('matches the video entry type leniently rather than falling back to a DIFFERENT meeting', async () => {
    // An exact-match test would skip a ` video ` entry and silently serve the
    // legacy link instead — the wrong meeting, not merely a missing one. It also
    // keeps the ingress paths agreeing, since the push route trims its strings.
    const event = await syncOne({
      ...rawEvent('upstream-padded-type', 'Padded entry type'),
      hangoutLink: 'https://meet.example.com/legacy-abc',
      conferenceData: { entryPoints: [{ entryPointType: ' Video ', uri: 'https://meet.example.com/video-xyz' }] },
    });

    expect(event.meetingUrl).toBe('https://meet.example.com/video-xyz');
  });

  it('falls back to hangoutLink when no usable video entry point exists', async () => {
    const event = await syncOne({
      ...rawEvent('upstream-legacy', 'Legacy sync'),
      hangoutLink: 'https://meet.example.com/legacy-abc',
      conferenceData: { entryPoints: [{ entryPointType: 'phone', uri: 'tel:+15550100' }] },
    });

    expect(event.meetingUrl).toBe('https://meet.example.com/legacy-abc');
  });

  it('caches only the chosen URL — never passwords, PINs or the raw conference object', async () => {
    const event = await syncOne({
      ...rawEvent('upstream-secrets', 'Sensitive'),
      conferenceData: {
        conferenceId: 'abc-defg-hij',
        entryPoints: [
          { entryPointType: 'video', uri: 'https://meet.example.com/video-xyz', password: 'hunter2' },
          { entryPointType: 'phone', uri: 'tel:+15550100', pin: '987654' },
        ],
      },
    });

    expect(event.meetingUrl).toBe('https://meet.example.com/video-xyz');
    expect(event.conferenceData).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain('hunter2');
    expect(JSON.stringify(event)).not.toContain('987654');
  });

  it('caches a normalized URL the client-side render check will accept', async () => {
    // `isSafeHref` (new URL) accepts scheme-relative forms that the drawer's
    // `^https?://` re-check rejects, so storing the raw string would cache a
    // link and then hide it. Normalizing on write keeps the two sides agreeing.
    const event = await syncOne({
      ...rawEvent('upstream-relative', 'Odd but resolvable'),
      hangoutLink: 'https:meet.example.com/room-abc',
    });

    expect(event.meetingUrl).toBe('https://meet.example.com/room-abc');
    expect(/^https?:\/\//i.test(event.meetingUrl)).toBe(true);
  });

  it('rejects a non-http(s) candidate rather than caching a script URL', async () => {
    const event = await syncOne({
      ...rawEvent('upstream-xss', 'Hostile'),
      conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'javascript:alert(1)' }] },
    });

    expect(event.meetingUrl).toBeNull();
  });

  it('rejects an over-long candidate rather than caching an unbounded string', async () => {
    const event = await syncOne({
      ...rawEvent('upstream-long', 'Too long'),
      hangoutLink: `https://meet.example.com/${'a'.repeat(1300)}`,
    });

    expect(event.meetingUrl).toBeNull();
  });

  it('never treats htmlLink or a URL in the description as a join link', async () => {
    const event = await syncOne({
      ...rawEvent('upstream-html', 'No conference'),
      htmlLink: 'https://calendar.example.com/event?eid=abc',
      description: 'Dial in at https://meet.example.com/from-description',
      location: 'https://meet.example.com/from-location',
    });

    expect(event.meetingUrl).toBeNull();
  });

  // Seed the cache the honest way: run one sync and keep what it wrote, so the
  // externalId derivation stays production's business rather than the test's.
  const seedCached = async (raw) => {
    await syncOne(raw);
    const seeded = savedCache().events.at(-1);
    vi.clearAllMocks();
    getAccount.mockResolvedValue(account());
    loadCache.mockResolvedValue({ events: [seeded] });
    return seeded;
  };

  const withOldRoom = () => ({
    ...rawEvent('upstream-move', 'Weekly sync'),
    conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://meet.example.com/old-room' }] },
  });

  it('replaces an existing link, keeping the cached event id stable', async () => {
    const seeded = await seedCached(withOldRoom());

    const result = await resync({
      ...rawEvent('upstream-move', 'Weekly sync'),
      conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://meet.example.com/new-room' }] },
    });

    expect(result.updated).toBe(1);
    const events = savedCache().events;
    expect(events).toHaveLength(1);
    expect(events[0].id).toBe(seeded.id);
    expect(events[0].meetingUrl).toBe('https://meet.example.com/new-room');
  });

  it('clears the link when the producer says the meeting no longer has one', async () => {
    await seedCached(withOldRoom());

    const result = await resync({ ...rawEvent('upstream-move', 'Weekly sync'), hangoutLink: null, conferenceData: null });

    expect(result.updated).toBe(1);
    expect(savedCache().events[0].meetingUrl).toBeNull();
  });

  it('PRESERVES the link when a legacy PUSH client omits both conference fields', async () => {
    // The HTTP push route is the one ingress whose omission is genuinely
    // ambiguous — an older client simply doesn't know the fields exist — so it
    // reaches pushSyncEvents unstamped and must not read as "link removed".
    const seeded = await seedCached(withOldRoom());
    loadCache.mockResolvedValue({ events: [seeded] });

    const result = await pushSyncEvents(
      ACCOUNT_ID, CAL_ID, 'Work', [rawEvent('upstream-move', 'Weekly sync')], null,
    );

    expect(result.updated).toBe(1);
    expect(savedCache().events[0].meetingUrl).toBe('https://meet.example.com/old-room');
  });

  it('writes an explicit null key on a newly cached event that named no link', async () => {
    // The selector returns `undefined` here (this producer described no
    // conferencing at all); the insert path pins it to null so a fresh record
    // never carries the sentinel into the cache.
    const event = await syncOne(rawEvent('upstream-plain', 'No conference'));
    expect('meetingUrl' in event).toBe(true);
    expect(event.meetingUrl).toBeNull();
  });
});

describe('Google batch identity reconciliation (#8635)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAccount.mockResolvedValue(account());
    loadCache.mockResolvedValue({ events: [] });
  });

  it('adds one row for duplicate deliveries and retains the last mutable fields', async () => {
    const result = await pushSyncEvents(ACCOUNT_ID, CAL_ID, 'Work', [
      rawEvent('a', 'Earlier'), rawEvent('a', 'Latest'),
    ]);
    expect(result).toMatchObject({ newEvents: 1, total: 1 });
    expect(savedCache().events).toEqual([expect.objectContaining({ title: 'Latest' })]);
  });

  it('heals old duplicates with a stable id while preserving other calendars and partial omissions', async () => {
    await pushSyncEvents(ACCOUNT_ID, CAL_ID, 'Work', [rawEvent('a', 'Earlier')]);
    const retained = savedCache().events[0];
    const otherCalendar = { ...retained, id: 'other-calendar', subcalendarId: 'other@example.com' };
    const omitted = { ...retained, id: 'omitted', externalId: 'omitted' };
    loadCache.mockResolvedValue({ events: [
      retained, { ...retained, id: 'old-duplicate' }, otherCalendar, omitted,
    ] });
    const result = await pushSyncEvents(ACCOUNT_ID, CAL_ID, 'Work', [
      rawEvent('a', 'Current'),
    ], null, { prune: false });
    expect(result).toMatchObject({ newEvents: 0, total: 3, pruned: 0 });
    expect(savedCache().events).toEqual([
      expect.objectContaining({ id: retained.id, title: 'Current' }), otherCalendar, omitted,
    ]);
  });
});


describe('Google participant snapshot reconciliation (#8838)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAccount.mockResolvedValue(account());
    loadCache.mockResolvedValue({ events: [] });
  });

  it('retains declined identity on legacy updates and clears it on explicit snapshots', async () => {
    await pushSyncEvents(ACCOUNT_ID, CAL_ID, 'Work', [{
      ...rawEvent('identity', 'Meeting'),
      organizer: { email: 'alice@example.com', displayName: 'Example Organizer' },
      attendees: [{ email: 'alice@example.com', self: true, responseStatus: 'declined' }],
    }]);
    const retained = savedCache().events[0];
    expect(retained.myStatus).toBe('declined');
    expect(mutateCache.mock.lastCall[2].events[0]).toMatchObject({
      organizer: { name: 'Example Organizer', email: 'alice@example.com' },
      attendees: [{ email: 'alice@example.com', status: 'declined' }], myStatus: 'declined',
    });
    loadCache.mockResolvedValue({ events: [retained] });
    await pushSyncEvents(ACCOUNT_ID, CAL_ID, 'Work', [rawEvent('identity', 'Updated')]);
    expect(savedCache().events[0]).toMatchObject({ organizer: retained.organizer, attendees: retained.attendees, myStatus: 'declined' });
    await pushSyncEvents(ACCOUNT_ID, CAL_ID, 'Work', [{ ...rawEvent('identity', 'Cleared'), organizer: null, attendees: [] }]);
    expect(savedCache().events[0]).toMatchObject({ organizer: null, attendees: [] });
    expect(savedCache().events[0].myStatus).toBeUndefined();
  });

  it('with a dateRange, prunes only in-window deletions and retains events outside the window', async () => {
    const day = 86400000;
    const now = Date.now();
    const iso = (offset) => new Date(now + offset * day).toISOString();
    const mk = (id, off) => ({ id, externalId: id, title: id, subcalendarId: CAL_ID, startTime: iso(off), endTime: iso(off) });
    const dateRange = { pastDate: new Date(now - 7 * day), futureDate: new Date(now + 30 * day) };
    await pushSyncEvents(ACCOUNT_ID, CAL_ID, 'Work', [rawEvent('kept-in-window', 'Kept')]);
    const kept = { ...savedCache().events[0], id: 'kept-in-window', startTime: iso(5), endTime: iso(5) };
    loadCache.mockResolvedValue({ events: [mk('old', -60), mk('far', 90), { ...mk('ends-at-start', 0), endTime: dateRange.pastDate.toISOString(), startTime: iso(-8) }, { ...mk('starts-at-end', 0), startTime: dateRange.futureDate.toISOString(), endTime: iso(31) }, mk('deleted-in-window', 3), kept] });
    const result = await pushSyncEvents(ACCOUNT_ID, CAL_ID, 'Work', [rawEvent('kept-in-window', 'Kept')], null, { dateRange });
    expect(result.pruned).toBe(1);
    expect(savedCache().events.map(e => e.id).sort()).toEqual(['ends-at-start', 'far', 'kept-in-window', 'old', 'starts-at-end']);
  });
});
