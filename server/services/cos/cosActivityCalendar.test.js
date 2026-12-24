/**
 * The activity calendar is the one surface that turns raw agent history into
 * the dashboard heatmap and the Eidoverse activity district, so its contract is
 * the grid shape and the counting rules — not the arithmetic of any one helper.
 *
 * Store boundaries are stubbed. Completion timestamps and archive bucket keys
 * are UTC, while the grid follows the configured timezone.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { dashboardEvents, scheduleDashboardExpiry } from '../dashboardEvents.js';
import { getActivityCalendar } from './cosActivityCalendar.js';

const mock = vi.hoisted(() => ({
  index: new Map(), // agentId → YYYY-MM-DD bucket
  order: new Map(), // agentId → completion projection
  agents: {},       // state.agents
  timezone: 'UTC',
}));

vi.mock('./cosAgentIndex.js', () => ({
  loadAgentIndex: vi.fn(async () => mock.index),
}));

vi.mock('./cosState.js', () => ({
  AGENTS_DIR: '/tmp/cos-activity-calendar-test',
  loadState: vi.fn(async () => ({ agents: mock.agents })),
}));

vi.mock('./cosAgentCompletionIndex.js', () => ({
  loadCompletionOrderIndex: vi.fn(async () => mock.order),
}));

vi.mock('../settings.js', () => ({
  getSettings: vi.fn(async () => ({ timezone: mock.timezone })),
}));

// YYYY-MM-DD for N days before today, in UTC — the day key every CoS
// agent-history store uses.
const daysAgo = (n) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};

const completedAgent = (id, date) => ({ id, status: 'completed', completedAt: `${date}T12:00:00.000Z` });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T18:00:00Z'));
  mock.index = new Map();
  mock.order = new Map();
  mock.agents = {};
  mock.timezone = 'UTC';
});

afterEach(() => {
  scheduleDashboardExpiry('cos:day:changed', null);
  vi.useRealTimers();
});

describe('getActivityCalendar', () => {
  it('returns Sunday-aligned whole weeks with today marked and later days flagged future', async () => {
    const { weeks } = await getActivityCalendar(4);

    expect(weeks).toHaveLength(4);
    expect(weeks.every(week => week.length === 7)).toBe(true);
    expect(weeks[0][0].dayOfWeek).toBe(0);
    expect(weeks.flat().find(day => day.isToday).date).toBe(new Date().toISOString().slice(0, 10));
    expect(weeks.flat().filter(day => day.isToday)).toHaveLength(1);

    const todayIdx = weeks.flat().findIndex(day => day.isToday);
    const after = weeks.flat().slice(todayIdx + 1);
    expect(after.every(day => day.isFuture === true)).toBe(true);
    expect(weeks.flat().slice(0, todayIdx + 1).some(day => day.isFuture)).toBe(false);
  });

  it('counts archived runs from the index and live completed runs from state', async () => {
    const yesterday = daysAgo(1);
    mock.index.set('agent-archived-a', yesterday);
    mock.index.set('agent-archived-b', yesterday);
    mock.agents = { 'agent-live': completedAgent('agent-live', daysAgo(0)) };

    const { weeks, summary, maxTasks } = await getActivityCalendar(4);
    const byDate = Object.fromEntries(weeks.flat().map(day => [day.date, day.tasks]));

    expect(byDate[yesterday]).toBe(2);
    expect(byDate[daysAgo(0)]).toBe(1);
    expect(summary).toMatchObject({ activeDays: 2, totalTasks: 3, avgTasksPerActiveDay: 1.5 });
    expect(maxTasks).toBe(2);
  });

  it('counts a record caught mid-archive once, not twice', async () => {
    // archiveStaleAgents indexes the record before evicting it from state, so
    // a read landing between those two writes sees the same run in both stores.
    const yesterday = daysAgo(1);
    mock.index.set('agent-both', yesterday);
    mock.agents = { 'agent-both': completedAgent('agent-both', yesterday) };

    const { summary } = await getActivityCalendar(4);

    expect(summary.totalTasks).toBe(1);
  });

  it('ignores live runs that are still in flight', async () => {
    mock.agents = {
      'agent-running': { id: 'agent-running', status: 'running', completedAt: null },
      'agent-paused': { id: 'agent-paused', status: 'paused', completedAt: null },
    };

    const { summary } = await getActivityCalendar(4);

    expect(summary).toMatchObject({ activeDays: 0, totalTasks: 0, avgTasksPerActiveDay: 0 });
  });

  it('counts a live handoff, because the archive it shares a grid with cannot recognize one', async () => {
    // The index stores only id -> date, so applying isAgentHandoff to live
    // records alone would drop a provider swap from today's cell while counting
    // it in every older one. Volume is counted uniformly instead.
    const today = daysAgo(0);
    mock.agents = {
      'agent-real': completedAgent('agent-real', today),
      'agent-swap': { ...completedAgent('agent-swap', today), result: { success: false, resumed: true } },
    };

    const { summary } = await getActivityCalendar(4);

    expect(summary.totalTasks).toBe(2);
  });

  it('counts a failed run — the grid is volume, not outcome', async () => {
    mock.agents = {
      'agent-failed': { ...completedAgent('agent-failed', daysAgo(0)), result: { success: false } },
    };

    const { summary } = await getActivityCalendar(4);

    expect(summary.totalTasks).toBe(1);
  });

  it('drops history older than the requested window', async () => {
    mock.index.set('agent-old', daysAgo(200));
    mock.index.set('agent-recent', daysAgo(2));

    const { summary } = await getActivityCalendar(4);

    expect(summary.totalTasks).toBe(1);
  });

  it('skips out-of-window archived timestamps before timezone formatting while preserving cross-midnight UTC buckets', async () => {
    mock.timezone = 'Pacific/Kiritimati'; // UTC+14
    vi.setSystemTime(new Date('2026-12-06T00:30:00Z')); // 2026-12-06 14:30 local (Sunday)

    // Baseline: one in-window entry whose UTC bucket (2026-12-05) precedes the local Sunday (2026-12-06).
    mock.index.set('in-window-cross-midnight', '2026-12-05');
    mock.order.set('in-window-cross-midnight', { completedAt: '2026-12-05T10:00:00.000Z' }); // 2026-12-06 00:00 local

    const formatSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    let baselineCalls;
    try {
      const baseline = await getActivityCalendar(1);
      expect(baseline.weeks[0][0]).toMatchObject({ date: '2026-12-06', tasks: 1, isToday: true });
      baselineCalls = formatSpy.mock.calls.length;

      // Add historical entries strictly before local midnight 2026-12-06T00:00+14 (2026-12-05T10:00:00Z),
      // including one 1ms before the boundary whose UTC date is still 2026-12-05 and many older entries.
      mock.index.set('just-before-boundary', '2026-12-06');
      mock.order.set('just-before-boundary', { completedAt: '2026-12-05T09:59:59.999Z' });
      for (let i = 0; i < 50; i++) {
        const id = `historical-${i}`;
        mock.index.set(id, '2025-01-15');
        mock.order.set(id, { completedAt: '2025-01-15T12:00:00.000Z' });
      }

      formatSpy.mockClear();
      const withHistory = await getActivityCalendar(1);
      expect(withHistory.weeks[0][0]).toMatchObject({ date: '2026-12-06', tasks: 1, isToday: true });
      expect(withHistory.summary.totalTasks).toBe(1);
      expect(formatSpy.mock.calls.length).toBe(baselineCalls);
    } finally {
      formatSpy.mockRestore();
    }
  });

  it.each([
    {
      timezone: 'America/Los_Angeles', now: '2026-12-02T00:30:00Z', day: '2026-12-01',
      archive: '2026-12-01T18:00:00Z', live: '2026-12-01T23:45:00Z', before: '2026-12-01T07:59:59.999Z'
    },
    {
      timezone: 'Asia/Tokyo', now: '2026-12-01T23:30:00Z', day: '2026-12-02',
      archive: '2026-12-01T22:30:00Z', live: '2026-12-01T23:00:00Z', before: '2026-12-01T10:00:00Z'
    },
    {
      // The projected run belongs on the first Sunday even though its UTC
      // bucket is outside the requested grid.
      timezone: 'Asia/Tokyo', now: '2026-12-06T02:00:00Z', day: '2026-12-06',
      archive: '2026-12-05T16:00:00Z', live: '2026-12-06T01:00:00Z', before: '2026-12-05T14:59:59.999Z'
    },
  ])('groups completions in $timezone at $now', async ({ timezone, now, day, archive, live, before }) => {
    mock.timezone = timezone;
    vi.setSystemTime(new Date(now));
    mock.agents = { live: { id: 'live', status: 'completed', completedAt: live } };
    for (const [id, completedAt] of [['archive', archive], ['before', before]]) {
      mock.index.set(id, completedAt.slice(0, 10));
      mock.order.set(id, { completedAt });
    }

    const { weeks } = await getActivityCalendar(1);
    expect(weeks[0].find(cell => cell.isToday)).toMatchObject({ date: day, tasks: 2, isFuture: false });
  });

  it('uses bucket dates for missing and null projections without reading agent metadata', async () => {
    mock.timezone = 'America/Los_Angeles';
    mock.index.set('missing', '2026-12-01');
    mock.index.set('undated', '2026-12-01');
    mock.order.set('undated', { completedAt: null });

    // The archive module mock exposes only the index, so calling any per-day
    // backfill or metadata reader would fail the service call.
    const { weeks } = await getActivityCalendar(1);
    expect(weeks[0].find(cell => cell.isToday)).toMatchObject({ date: '2026-12-01', tasks: 2 });
  });

  it.each([
    ['2026-03-08', '2026-03-08T08:00:00Z', '2026-03-09T07:00:00Z'],
    ['2026-11-01', '2026-11-01T07:00:00Z', '2026-11-02T08:00:00Z'],
  ])('counts both ends of the local DST day %s exactly once', async (day, start, end) => {
    mock.timezone = 'America/Los_Angeles';
    vi.setSystemTime(new Date(end));
    const last = new Date(Date.parse(end) - 1).toISOString();
    for (const [id, completedAt] of [['first', start], ['last', last], ['next', end]]) {
      mock.index.set(id, completedAt.slice(0, 10));
      mock.order.set(id, { completedAt });
    }

    const { weeks, summary } = await getActivityCalendar(1);
    expect(weeks[0][0]).toMatchObject({ date: day, tasks: 2, isToday: false });
    expect(weeks[0][1]).toMatchObject({ tasks: 1, isToday: true });
    expect(summary.totalTasks).toBe(3);
  });

  it('reports an empty install as zeroes rather than omitting the grid', async () => {
    const { weeks, maxTasks, summary } = await getActivityCalendar(2);

    expect(weeks.length).toBeGreaterThan(0);
    expect(weeks.flat().every(day => day.tasks === 0)).toBe(true);
    // maxTasks floors at 1 so the client's `tasks / maxTasks` intensity ratio
    // never divides by zero on a fresh install.
    expect(maxTasks).toBe(1);
    expect(summary).toMatchObject({ activeDays: 0, totalTasks: 0 });
  });
});


it('switches weeks at local Sunday midnight and invalidates concurrent reads once', async () => {
  mock.timezone = 'America/Los_Angeles';
  vi.setSystemTime(new Date('2026-12-06T04:00:00Z'));
  mock.index.set('evening', '2026-12-06');
  mock.order.set('evening', { completedAt: '2026-12-06T03:30:00Z' });
  const changed = vi.fn();
  dashboardEvents.on('cos:day:changed', changed);
  try {
    const [before] = await Promise.all([getActivityCalendar(2), getActivityCalendar(2)]);
    expect(before.weeks.at(-1)[0].date).toBe('2026-11-29');
    expect(before.weeks.at(-1)[6]).toMatchObject({ date: '2026-12-05', tasks: 1, isToday: true });
    await vi.advanceTimersByTimeAsync(4 * 3600000 - 1);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(changed).toHaveBeenCalledTimes(1);
    const after = await getActivityCalendar(2);
    expect(after.weeks.at(-1)[0]).toMatchObject({ date: '2026-12-06', tasks: 0, isToday: true });
    expect(after.weeks.at(-2)[6]).toMatchObject({ date: '2026-12-05', tasks: 1, isToday: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {
    dashboardEvents.off('cos:day:changed', changed);
  }
});

describe('day-bucket pruning in countRunsByDate', () => {
  it.each([
    {
      // UTC+14: local Sunday 2026-12-06 starts at 2026-12-05T10:00:00Z, so bucket 2026-12-05 is included via 1-day buffer
      timezone: 'Pacific/Kiritimati',
      now: '2026-12-06T00:30:00Z',
      inWindowBucket: '2026-12-05',
      inWindowAt: '2026-12-05T10:00:00.000Z',
      expectedDay: '2026-12-06',
    },
    {
      // UTC-8: local Sunday 2026-12-06 starts at 2026-12-06T08:00:00Z
      timezone: 'America/Los_Angeles',
      now: '2026-12-06T18:00:00Z',
      inWindowBucket: '2026-12-06',
      inWindowAt: '2026-12-06T08:00:00.000Z',
      expectedDay: '2026-12-06',
    },
  ])('skips buckets older than sinceStr - 1 day in $timezone without losing boundary runs', async ({
    timezone, now, inWindowBucket, inWindowAt, expectedDay,
  }) => {
    const { createAgentIndexMap } = await vi.importActual('./cosAgentIndex.js');
    mock.timezone = timezone;
    vi.setSystemTime(new Date(now));

    const idx = createAgentIndexMap([
      ['agent-in-window', inWindowBucket],
      ['agent-two-days-old', '2026-12-04'],
      ['agent-last-year', '2025-01-15'],
    ]);
    mock.index = idx;
    mock.order.set('agent-in-window', { completedAt: inWindowAt });
    mock.order.set('agent-two-days-old', { completedAt: '2026-12-04T12:00:00.000Z' });
    mock.order.set('agent-last-year', { completedAt: '2025-01-15T12:00:00.000Z' });

    const bucketSpy = vi.spyOn(idx, 'getDayBucket');
    const fullIterSpy = vi.spyOn(idx, Symbol.iterator);

    const { weeks, summary } = await getActivityCalendar(1);
    expect(weeks[0].find(cell => cell.date === expectedDay)).toMatchObject({ date: expectedDay, tasks: 1 });
    expect(summary.totalTasks).toBe(1);
    expect(fullIterSpy).not.toHaveBeenCalled();
    const touchedDays = bucketSpy.mock.calls.map(([day]) => day);
    expect(touchedDays).toContain(inWindowBucket);
    expect(touchedDays).not.toContain('2026-12-04');
    expect(touchedDays).not.toContain('2025-01-15');
  });
});

