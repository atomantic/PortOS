import { ymdShift } from '../../lib/post/postStreak.js';
import { getSettings } from '../settings.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the per-domain getters so we can drive getLoggingStats with fixed data.
const mockAlcohol = vi.fn();
const mockNicotine = vi.fn();
const mockWorkouts = vi.fn();
const mockBody = vi.fn();
const mockBloodPressure = vi.fn();

vi.mock('../settings.js', () => ({ getSettings: vi.fn() }));
vi.mock('./meatspaceAlcohol.js', () => ({ getDailyAlcohol: () => mockAlcohol() }));
vi.mock('./meatspaceNicotine.js', () => ({ getDailyNicotine: () => mockNicotine() }));
vi.mock('./meatspaceHealth.js', () => ({
  getWorkouts: () => mockWorkouts(),
  getBodyHistory: () => mockBody(),
  getBloodPressureHistory: () => mockBloodPressure(),
}));

const { getLoggingStats } = await import('./meatspaceLoggingStats.js');

const daysAgo = (offset) => ymdShift('2026-12-02', -offset);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-02T01:00:00Z'));
  getSettings.mockResolvedValue({ timezone: 'UTC' });
  mockAlcohol.mockResolvedValue([]);
  mockNicotine.mockResolvedValue([]);
  mockWorkouts.mockResolvedValue([]);
  mockBody.mockResolvedValue([]);
  mockBloodPressure.mockResolvedValue([]);
});

afterEach(() => vi.useRealTimers());

describe('getLoggingStats', () => {
  it('uses yesterday grace west of UTC before local midnight', async () => {
    getSettings.mockResolvedValue({ timezone: 'America/Los_Angeles' });
    mockWorkouts.mockResolvedValue(['2026-11-28', '2026-11-29', '2026-11-30'].map(date => ({ date })));

    const stats = await getLoggingStats();
    expect(stats.currentStreak).toBe(3);
    expect(stats.last7Days.at(-1)).toEqual({ date: '2026-12-01', label: 'Tue', domains: 0, logged: false });
  });

  it('counts the new local day east of UTC before UTC midnight', async () => {
    vi.setSystemTime(new Date('2026-12-01T22:00:00Z'));
    getSettings.mockResolvedValue({ timezone: 'Asia/Tokyo' });
    mockBody.mockResolvedValue(['2026-11-30', '2026-12-01', '2026-12-02'].map(date => ({ date })));

    const stats = await getLoggingStats();
    expect(stats.currentStreak).toBe(3);
    expect(stats.weekTotal).toBe(3);
  });

  it.each([
    ['2026-03-09T07:30:00Z', '2026-03-02', '2026-03-09'],
    ['2026-11-03T08:30:00Z', '2026-10-27', '2026-11-03'],
  ])('keeps seven consecutive calendar days across the DST transition at %s', async (instant, outsideWindow, today) => {
    vi.setSystemTime(new Date(instant));
    getSettings.mockResolvedValue({ timezone: 'America/Los_Angeles' });
    const window = Array.from({ length: 7 }, (_, i) => ymdShift(today, i - 6));
    mockWorkouts.mockResolvedValue([outsideWindow, ...window].map(date => ({ date })));

    const stats = await getLoggingStats();
    expect(stats.currentStreak).toBe(8);
    expect(stats.weekTotal).toBe(7);
    expect(stats.last7Days.map(cell => cell.date)).toEqual(window);
    expect(stats.last7Days.every(cell => cell.logged && cell.domains === 1)).toBe(true);
  });

  it('returns a zeroed summary when nothing has been logged', async () => {
    const stats = await getLoggingStats();
    expect(stats.currentStreak).toBe(0);
    expect(stats.longestStreak).toBe(0);
    expect(stats.totalLogged).toBe(0);
    expect(stats.weekTotal).toBe(0);
    expect(stats.last7Days).toHaveLength(7);
    expect(stats.last7Days.every((d) => d.logged === false && d.domains === 0)).toBe(true);
    expect(stats.domains.map((d) => d.key)).toEqual([
      'alcohol', 'nicotine', 'workouts', 'body', 'bloodPressure',
    ]);
  });

  it('counts a current streak of consecutive logged days ending today', async () => {
    mockWorkouts.mockResolvedValue([
      { date: daysAgo(0) }, { date: daysAgo(1) }, { date: daysAgo(2) },
    ]);
    const stats = await getLoggingStats();
    expect(stats.currentStreak).toBe(3);
    expect(stats.longestStreak).toBe(3);
    expect(stats.totalLogged).toBe(3);
  });

  it('applies the yesterday grace when today has no log', async () => {
    mockNicotine.mockResolvedValue([{ date: daysAgo(1) }, { date: daysAgo(2) }]);
    const stats = await getLoggingStats();
    // Today empty but yesterday+ logged → streak still counts.
    expect(stats.currentStreak).toBe(2);
  });

  it('breaks the streak on a gap and reports longest historical run', async () => {
    mockAlcohol.mockResolvedValue([
      { date: daysAgo(0) },
      // gap at daysAgo(1)
      { date: daysAgo(2) }, { date: daysAgo(3) }, { date: daysAgo(4) },
    ]);
    const stats = await getLoggingStats();
    expect(stats.currentStreak).toBe(1);
    expect(stats.longestStreak).toBe(3);
  });

  it('aggregates per-domain this-week counts and de-dupes streak days across domains', async () => {
    // Alcohol + nicotine both logged today → one streak day, two domain counts.
    mockAlcohol.mockResolvedValue([{ date: daysAgo(0) }, { date: daysAgo(10) }]);
    mockNicotine.mockResolvedValue([{ date: daysAgo(0) }]);
    const stats = await getLoggingStats();

    const alcohol = stats.domains.find((d) => d.key === 'alcohol');
    const nicotine = stats.domains.find((d) => d.key === 'nicotine');
    expect(alcohol.total).toBe(2);
    expect(alcohol.thisWeek).toBe(1); // the 10-day-old entry is outside the window
    expect(nicotine.thisWeek).toBe(1);
    expect(stats.weekTotal).toBe(2);

    // Today's sparkline cell reflects both domains, but the streak counts one day.
    const today = stats.last7Days.at(-1);
    expect(today.logged).toBe(true);
    expect(today.domains).toBe(2);
    expect(stats.currentStreak).toBe(1);
  });

  describe('activeDayKeys (#4120)', () => {
    it('omits the key list unless the caller asks for it', async () => {
      // The dashboard widget polls GET /api/meatspace/logging-stats and never reads the raw
      // days; shipping an ever-growing key list to it would be pure payload bloat.
      mockWorkouts.mockResolvedValue([{ date: daysAgo(0) }]);
      expect('activeDayKeys' in (await getLoggingStats())).toBe(false);
    });

    it('returns the sorted union of stored day keys across domains', async () => {
      // Same day in two domains contributes ONE key — the union the daysActive tile needs.
      mockAlcohol.mockResolvedValue([{ date: '2026-03-14' }, { date: '2026-03-12' }]);
      mockNicotine.mockResolvedValue([{ date: '2026-03-14' }]);
      mockWorkouts.mockResolvedValue([{ date: '2026-03-13' }]);

      const stats = await getLoggingStats({ withActiveDayKeys: true });
      expect(stats.activeDayKeys).toEqual(['2026-03-12', '2026-03-13', '2026-03-14']);
      // ...while totalLogged still counts RECORDS, so the two readings stay distinct.
      expect(stats.totalLogged).toBe(4);
    });

    it('returns an empty array — not a missing key — on a fresh install', async () => {
      // Present-but-empty must stay distinguishable from "you did not ask", so a consumer can
      // tell "no activity yet" from "this shape predates the flag".
      expect((await getLoggingStats({ withActiveDayKeys: true })).activeDayKeys).toEqual([]);
    });
  });

  it('survives a domain getter that rejects', async () => {
    mockBody.mockRejectedValue(new Error('disk gone'));
    mockWorkouts.mockResolvedValue([{ date: daysAgo(0) }]);
    const stats = await getLoggingStats();
    expect(stats.currentStreak).toBe(1);
    expect(stats.domains.find((d) => d.key === 'body').total).toBe(0);
  });
});
