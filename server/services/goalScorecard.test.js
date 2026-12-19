import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Allocate the temp dir lazily on first PATHS read. `vi.mock` is hoisted above
// this file's static imports, so a `const` initialized here would still be in
// its TDZ when goalScorecard.js resolves its file paths at module load. `var` +
// a function declaration both hoist without a TDZ, so the factory can call it.
var tempRoot;
function getTempRoot() {
  if (!tempRoot) tempRoot = mkdtempSync(join(tmpdir(), 'goal-scorecard-test-'));
  return tempRoot;
}

// The pure helpers below touch no disk, but the strict-read block at the end of
// this file exercises the real file-backed loaders — so re-root every data/-
// rooted PATHS member (insights/, digital-twin/) into a temp tree.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => getTempRoot() }));

// computeWeeklyScorecard reads the timeline and the user's timezone; both are
// stubbed so the test controls which events fall in which local week.
const stub = vi.hoisted(() => ({ timezone: 'UTC', events: [] }));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: async () => stub.timezone }));
vi.mock('./humanActivity.js', async (importOriginal) => ({
  ...(await importOriginal()),
  forEachEventPage: async (_range, onPage) => { await onPage(stub.events); },
}));

const journalSpy = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./brain/brainJournal.js', () => ({ upsertAutoSection: journalSpy }));

const llmStub = vi.hoisted(() => ({
  provider: { id: 'p-test', enabled: true, defaultModel: 'test-model' },
  runPrompt: vi.fn(async () => ({ text: 'Default narrative.' })),
}));
vi.mock('./provider/providers.js', () => ({
  getProviderById: async () => llmStub.provider,
  getActiveProvider: async () => llmStub.provider,
}));
vi.mock('./promptRunner.js', () => ({
  runPromptThroughProvider: (...args) => llmStub.runPrompt(...args),
}));
vi.mock('./promptRunner/localBudget.js', () => ({
  assertRequestFitsContext: async () => {},
}));

import { todayInTimezone } from '../lib/timezone.js';
import {
  computeWeeklyScorecard,
  refreshScorecardNarrative,
  shiftIsoDate,
  isoWeekStart,
  weekRangeUtc,
  goalKeywords,
  buildMappingRules,
  eventGoalMatches,
  eventSeconds,
  bucketEventsByWeek,
  weekTotals,
  computeScorecard,
  formatScorecardDigestLine,
  NOMINAL_SECONDS,
  getSettings,
  updateSettings,
  getRuleOverrides,
  saveRuleOverrides,
  getEffectiveRules,
  getScorecard,
  withLiveRestore,
} from './goalScorecard.js';

afterAll(() => { if (tempRoot) rmSync(tempRoot, { recursive: true, force: true }); });

const UTC = 'UTC';

const ev = (over = {}) => ({
  kind: over.kind ?? 'message.sent',
  title: over.title ?? null,
  summary: over.summary ?? null,
  durationS: over.durationS ?? null,
  participants: over.participants ?? [],
  metadata: over.metadata ?? {},
  happenedAt: over.happenedAt ?? '2026-07-06T12:00:00.000Z',
  ...over,
});

describe('shiftIsoDate', () => {
  it('shifts forward and back across month/year boundaries', () => {
    expect(shiftIsoDate('2026-07-06', 7)).toBe('2026-07-13');
    expect(shiftIsoDate('2026-07-06', -7)).toBe('2026-06-29');
    expect(shiftIsoDate('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftIsoDate('2026-03-01', -1)).toBe('2026-02-28');
  });
});

describe('isoWeekStart (week bucketing)', () => {
  it('maps every day of a week to its Monday (default)', () => {
    // 2026-07-06 is a Monday. Mon..Sun all resolve to 2026-07-06.
    for (let i = 0; i < 7; i += 1) {
      expect(isoWeekStart(shiftIsoDate('2026-07-06', i))).toBe('2026-07-06');
    }
    // The next day (Mon 2026-07-13) starts a new bucket.
    expect(isoWeekStart('2026-07-13')).toBe('2026-07-13');
    expect(isoWeekStart('0099-01-04')).toBe('0098-12-29');
  });

  it('honors a Sunday week start (weekStartsOn=7)', () => {
    // 2026-07-05 is a Sunday. With Sunday-start, Sun..Sat resolve to 2026-07-05.
    expect(isoWeekStart('2026-07-05', 7)).toBe('2026-07-05');
    expect(isoWeekStart('2026-07-06', 7)).toBe('2026-07-05'); // Monday still in that week
    expect(isoWeekStart('2026-07-11', 7)).toBe('2026-07-05'); // Saturday
    expect(isoWeekStart('2026-07-12', 7)).toBe('2026-07-12'); // next Sunday
  });

  it('returns null for a non-ISO date', () => {
    expect(isoWeekStart('not-a-date')).toBeNull();
    expect(isoWeekStart(null)).toBeNull();
  });
});

describe('weekRangeUtc', () => {
  it('spans exactly 7 days in UTC', () => {
    const range = weekRangeUtc('2026-07-06', UTC);
    expect(range.start.toISOString()).toBe('2026-07-06T00:00:00.000Z');
    expect(range.end.toISOString()).toBe('2026-07-13T00:00:00.000Z');
    expect((range.end - range.start) / (24 * 3600 * 1000)).toBe(7);
  });
});

describe('goalKeywords', () => {
  it('drops stopwords and short tokens, keeps meaningful title words', () => {
    expect(goalKeywords({ title: 'Buy Estate Property' })).toEqual(
      expect.arrayContaining(['estate', 'property']),
    );
    // "Buy" is a stopword; nothing shorter than 4 chars survives.
    expect(goalKeywords({ title: 'Buy Estate Property' })).not.toContain('buy');
  });

  it('includes tags and category verbatim (lowercased)', () => {
    const kw = goalKeywords({ title: 'Musical Fluency', tags: ['Piano', 'practice'], category: 'creative' });
    expect(kw).toEqual(expect.arrayContaining(['musical', 'fluency', 'piano', 'practice', 'creative']));
  });

  it('de-duplicates overlap between title/tags/category', () => {
    const kw = goalKeywords({ title: 'Creative Legacy', tags: ['legacy'], category: 'creative' });
    expect(kw.filter((k) => k === 'legacy')).toHaveLength(1);
    expect(kw.filter((k) => k === 'creative')).toHaveLength(1);
  });
});

describe('buildMappingRules', () => {
  const goals = [
    { id: 'g1', title: 'Musical Fluency', category: 'creative', status: 'active' },
    { id: 'g2', title: 'Buy Humanoid Robot', category: 'financial', status: 'active', linkedCalendars: [{ subcalendarId: 'cal-x', matchPattern: null }] },
    { id: 'g3', title: 'Archived goal', category: 'health', status: 'archived' },
  ];

  it('builds one rule per active goal, skipping non-active', () => {
    const rules = buildMappingRules(goals);
    expect(rules.map((r) => r.id)).toEqual(['g1', 'g2']);
  });

  it('carries linkedCalendars ({subcalendarId, matchPattern}) into subcalendars', () => {
    const rules = buildMappingRules(goals);
    expect(rules.find((r) => r.id === 'g2').subcalendars).toEqual([{ subcalendarId: 'cal-x', matchPattern: null }]);
  });

  it('folds linkedActivities activityName values into keywords (not personIds)', () => {
    const rules = buildMappingRules([
      { id: 'gp', title: 'Piano', category: 'creative', status: 'active', linkedActivities: [{ activityName: 'Scales Drill', requiredFrequency: 3 }] },
    ]);
    expect(rules[0].keywords).toContain('scales drill');
    expect(rules[0].personIds).toEqual([]);
  });

  it('merges override keywords and can disable a goal', () => {
    const rules = buildMappingRules(goals, {
      g1: { keywords: ['guitar', 'GUITAR'] },
      g2: { enabled: false },
    });
    expect(rules.map((r) => r.id)).toEqual(['g1']);
    expect(rules[0].keywords).toContain('guitar');
    // de-duped case-insensitively
    expect(rules[0].keywords.filter((k) => k === 'guitar')).toHaveLength(1);
  });

  it('override personIds add participants; override subcalendarIds replace linked calendars', () => {
    const rules = buildMappingRules(goals, { g2: { personIds: ['p9'], subcalendarIds: ['cal-y'] } });
    const r = rules.find((x) => x.id === 'g2');
    expect(r.personIds).toEqual(['p9']);
    expect(r.subcalendars).toEqual([{ subcalendarId: 'cal-y', matchPattern: null }]);
  });
});

describe('eventGoalMatches', () => {
  const rules = buildMappingRules([
    { id: 'music', title: 'Musical Fluency', category: 'creative', status: 'active' },
    { id: 'robot', title: 'Buy Humanoid Robot', category: 'financial', status: 'active', linkedCalendars: [{ subcalendarId: 'cal-robot', matchPattern: null }] },
  ], { robot: { personIds: ['p-bob'] } });

  it('matches by keyword in title/summary/participant name', () => {
    expect(eventGoalMatches(ev({ title: 'piano and musical practice' }), rules)).toEqual(['music']);
    expect(eventGoalMatches(ev({ summary: 'ordered a humanoid arm' }), rules)).toEqual(['robot']);
    expect(eventGoalMatches(ev({ participants: [{ name: 'Robot Lab' }] }), rules)).toEqual(['robot']);
  });

  it('matches by override-linked personId', () => {
    expect(eventGoalMatches(ev({ participants: [{ personId: 'p-bob' }] }), rules)).toEqual(['robot']);
  });

  it('matches by linked calendar subcalendarId', () => {
    expect(eventGoalMatches(ev({ kind: 'calendar.event', metadata: { subcalendarId: 'cal-robot' } }), rules)).toEqual(['robot']);
  });

  it('honors a calendar matchPattern (title must contain it)', () => {
    const patternRules = buildMappingRules([
      { id: 'gym', title: 'Fitness', category: 'health', status: 'active', linkedCalendars: [{ subcalendarId: 'cal-health', matchPattern: 'workout' }] },
    ]);
    expect(eventGoalMatches(ev({ kind: 'calendar.event', title: 'morning workout', metadata: { subcalendarId: 'cal-health' } }), patternRules)).toEqual(['gym']);
    // Same calendar, title without the pattern → no match.
    expect(eventGoalMatches(ev({ kind: 'calendar.event', title: 'dentist appt', metadata: { subcalendarId: 'cal-health' } }), patternRules)).toEqual([]);
  });

  it('returns empty for an unaligned event', () => {
    expect(eventGoalMatches(ev({ title: 'random chatter' }), rules)).toEqual([]);
  });

  it('matches single-token keywords on whole words, not substrings', () => {
    // A short tag "art" must NOT match "start"/"artisan" via substring.
    const artRules = buildMappingRules([
      { id: 'art', title: 'Studio', category: 'creative', status: 'active', tags: ['art'] },
    ]);
    expect(eventGoalMatches(ev({ title: 'start the artisan run' }), artRules)).toEqual([]);
    expect(eventGoalMatches(ev({ title: 'made some art today' }), artRules)).toEqual(['art']);
  });

  it('still substring-matches multi-word phrase keywords', () => {
    const phraseRules = buildMappingRules([
      { id: 'pull', title: 'Fitness', category: 'health', status: 'active', tags: ['pull ups'] },
    ]);
    expect(eventGoalMatches(ev({ title: 'did pull ups at the gym' }), phraseRules)).toEqual(['pull']);
  });

  it('can match multiple goals at once (de-duplicated)', () => {
    const out = eventGoalMatches(ev({ title: 'musical robot jam', summary: 'humanoid' }), rules);
    expect(out.sort()).toEqual(['music', 'robot']);
  });
});

describe('eventSeconds', () => {
  it('uses the real duration when present', () => {
    expect(eventSeconds(ev({ kind: 'calendar.event', durationS: 3600 }))).toBe(3600);
  });

  it('falls back to the per-kind nominal when duration is absent/zero', () => {
    expect(eventSeconds(ev({ kind: 'message.sent' }))).toBe(NOMINAL_SECONDS['message.sent']);
    expect(eventSeconds(ev({ kind: 'calendar.event', durationS: 0 }))).toBe(NOMINAL_SECONDS['calendar.event']);
    expect(eventSeconds(ev({ kind: 'unknown.kind' }))).toBe(NOMINAL_SECONDS.default);
  });
});

describe('bucketEventsByWeek', () => {
  it('groups events into their local weeks and drops unparseable timestamps', () => {
    const events = [
      ev({ happenedAt: '2026-07-06T10:00:00Z' }), // Mon week A
      ev({ happenedAt: '2026-07-12T23:00:00Z' }), // Sun week A
      ev({ happenedAt: '2026-07-13T01:00:00Z' }), // Mon week B
      ev({ happenedAt: 'garbage' }),
    ];
    const buckets = bucketEventsByWeek(events, UTC);
    expect(buckets.get('2026-07-06')).toHaveLength(2);
    expect(buckets.get('2026-07-13')).toHaveLength(1);
    expect([...buckets.keys()].sort()).toEqual(['2026-07-06', '2026-07-13']);
  });
});

describe('weekTotals', () => {
  const rules = buildMappingRules([{ id: 'music', title: 'Musical Fluency', category: 'creative', status: 'active' }]);

  it('splits aligned vs unaligned seconds', () => {
    const events = [
      ev({ kind: 'calendar.event', durationS: 3600, title: 'musical practice' }), // aligned 3600
      ev({ kind: 'message.sent', title: 'lunch plans' }), // unaligned 120
    ];
    const t = weekTotals(events, rules);
    expect(t.alignedSeconds).toBe(3600);
    expect(t.unalignedSeconds).toBe(NOMINAL_SECONDS['message.sent']);
    expect(t.totalSeconds).toBe(3600 + NOMINAL_SECONDS['message.sent']);
    expect(t.eventCount).toBe(2);
  });
});

describe('computeScorecard (rollup math)', () => {
  const rules = buildMappingRules([
    { id: 'music', title: 'Musical Fluency', category: 'creative', status: 'active' },
    { id: 'fitness', title: 'Ten Pull Ups', category: 'health', status: 'active' },
  ]);

  it('aggregates per-goal hours, share, and distinct contacts', () => {
    const events = [
      ev({ kind: 'calendar.event', durationS: 3600, title: 'musical rehearsal', participants: [{ personId: 'p1' }, { name: 'Ana' }] }),
      ev({ kind: 'calendar.event', durationS: 1800, title: 'more musical time', participants: [{ personId: 'p1' }] }),
      ev({ kind: 'calendar.event', durationS: 1800, title: 'pull ups session' }),
      ev({ kind: 'message.sent', title: 'unrelated' }), // unaligned
    ];
    const sc = computeScorecard({ weekStart: '2026-07-06', events, rules, timezone: UTC });

    expect(sc.totals.alignedSeconds).toBe(3600 + 1800 + 1800);
    expect(sc.totals.unalignedSeconds).toBe(NOMINAL_SECONDS['message.sent']);
    expect(sc.totals.alignedHours).toBe(2); // 7200s

    const music = sc.goals.find((g) => g.id === 'music');
    expect(music.alignedSeconds).toBe(5400);
    expect(music.alignedHours).toBe(1.5);
    expect(music.eventCount).toBe(2);
    // p1 twice + Ana once = 2 distinct contacts
    expect(music.contactCount).toBe(2);

    // Goals sorted by aligned seconds desc: music (5400) before fitness (1800).
    expect(sc.goals[0].id).toBe('music');
    // Share is fraction of aligned time (5400 / 7200 = 0.75).
    expect(music.share).toBeCloseTo(0.75, 3);
  });

  it('counts an event under every goal it maps to (overlap allowed)', () => {
    const events = [ev({ kind: 'calendar.event', durationS: 3600, title: 'musical pull ups mashup' })];
    const sc = computeScorecard({ weekStart: '2026-07-06', events, rules, timezone: UTC });
    expect(sc.goals.find((g) => g.id === 'music').alignedSeconds).toBe(3600);
    expect(sc.goals.find((g) => g.id === 'fitness').alignedSeconds).toBe(3600);
    // Aligned total counts the event once, not double.
    expect(sc.totals.alignedSeconds).toBe(3600);
  });

  it('reports trend direction from aligned share vs prior weeks', () => {
    const events = [ev({ kind: 'calendar.event', durationS: 3600, title: 'musical' })]; // 100% aligned this week
    const trend = [
      { weekStart: '2026-06-15', alignedSeconds: 10, unalignedSeconds: 90, totalSeconds: 100 }, // 10%
      { weekStart: '2026-06-22', alignedSeconds: 20, unalignedSeconds: 80, totalSeconds: 100 }, // 20%
      { weekStart: '2026-06-29', alignedSeconds: 30, unalignedSeconds: 70, totalSeconds: 100 }, // 30%
      { weekStart: '2026-07-06', alignedSeconds: 3600, unalignedSeconds: 0, totalSeconds: 3600 }, // current
    ];
    const sc = computeScorecard({ weekStart: '2026-07-06', events, rules, timezone: UTC, trend });
    expect(sc.trendDirection).toBe('up');
    expect(sc.trend).toHaveLength(4);
    expect(sc.trend[0].alignedShare).toBeCloseTo(0.1, 3);
  });

  it('is flat with no prior weeks and empty when there is no activity', () => {
    const empty = computeScorecard({ weekStart: '2026-07-06', events: [], rules, timezone: UTC });
    expect(empty.trendDirection).toBe('flat');
    expect(empty.totals.totalSeconds).toBe(0);
    expect(empty.totals.alignedShare).toBe(0);
    expect(empty.goals.every((g) => g.alignedSeconds === 0)).toBe(true);
  });

  it('reports flat (not down) for a zero-activity week even after active prior weeks', () => {
    const trend = [
      { weekStart: '2026-06-22', alignedSeconds: 50, unalignedSeconds: 50, totalSeconds: 100 }, // 50%
      { weekStart: '2026-06-29', alignedSeconds: 60, unalignedSeconds: 40, totalSeconds: 100 }, // 60%
      { weekStart: '2026-07-06', alignedSeconds: 0, unalignedSeconds: 0, totalSeconds: 0 },
    ];
    const sc = computeScorecard({ weekStart: '2026-07-06', events: [], rules, timezone: UTC, trend });
    expect(sc.trendDirection).toBe('flat');
  });
});

describe('formatScorecardDigestLine', () => {
  it('renders a one-line slice with the top goal', () => {
    const sc = {
      weekStart: '2026-07-06',
      totals: { alignedHours: 5, unalignedHours: 3, alignedShare: 0.625, totalSeconds: 28800 },
      goals: [{ title: 'Musical Fluency', alignedSeconds: 18000, alignedHours: 5 }],
    };
    const line = formatScorecardDigestLine(sc);
    expect(line).toContain('week of 2026-07-06');
    expect(line).toContain('5h aligned');
    expect(line).toContain('3h unaligned');
    expect(line).toContain('63% goal-aligned');
    expect(line).toContain('Musical Fluency');
  });

  it('returns null when there is no tracked time', () => {
    expect(formatScorecardDigestLine({ weekStart: '2026-07-06', totals: { totalSeconds: 0 }, goals: [] })).toBeNull();
    expect(formatScorecardDigestLine(null)).toBeNull();
  });
});

/**
 * Strict-read regression (#4115).
 *
 * Four file-backed loaders here fed either a displayed number or a write back
 * to the same file while they swallowed unreadable files:
 *
 *   - `getSettings` is the base of `updateSettings` (`get → merge → write`), so
 *     a corrupt settings file wrote DEFAULT_SETTINGS over the user's provider,
 *     model and week-start on the next PATCH.
 *   - `getRuleOverrides` holds hand-authored overrides that are never
 *     regenerated; an empty read presented an empty rules editor whose next
 *     save persisted the emptiness.
 *   - `loadGoals` (reached via `getEffectiveRules`) supplies the goals every
 *     hour is scored AGAINST — zero rules means every hour buckets as
 *     unaligned, and computeWeeklyScorecard persists (and splices into the
 *     Brain daily log) a confident "0% goal-aligned".
 *   - `getScorecard` reported `not_computed` — the UI's "click Compute" state —
 *     for an artifact that exists but could not be read.
 *
 * Corrupt JSON is the portable way to produce "present but unreadable": it
 * fails the parse identically on every platform and needs no privileges.
 */
describe('goalScorecard strict reads (#4115)', () => {
  const CORRUPT = '{"weekStartsOn": 1,';
  const INSIGHTS = () => join(getTempRoot(), 'insights');
  const TWIN = () => join(getTempRoot(), 'digital-twin');
  const settingsFile = () => join(INSIGHTS(), 'goal-scorecard-settings.json');
  const rulesFile = () => join(INSIGHTS(), 'goal-scorecard-rules.json');
  const scorecardFile = () => join(INSIGHTS(), 'goal-scorecard.json');
  const goalsFile = () => join(TWIN(), 'goals.json');

  beforeEach(() => {
    rmSync(getTempRoot(), { recursive: true, force: true });
    mkdirSync(INSIGHTS(), { recursive: true });
    mkdirSync(TWIN(), { recursive: true });
  });

  it('getSettings rejects instead of fabricating the shipped defaults', async () => {
    writeFileSync(settingsFile(), CORRUPT);
    await expect(getSettings()).rejects.toThrow(/Unreadable JSON file/);
  });

  it('updateSettings leaves the unreadable settings file byte-for-byte intact', async () => {
    writeFileSync(settingsFile(), CORRUPT);
    await expect(updateSettings({ weekStartsOn: 0 })).rejects.toThrow(/Unreadable JSON file/);
    expect(
      readFileSync(settingsFile(), 'utf8'),
      'writing defaults over settings we failed to read is the data loss this fixes'
    ).toBe(CORRUPT);
  });

  it('getRuleOverrides rejects instead of reporting "no overrides configured"', async () => {
    writeFileSync(rulesFile(), CORRUPT);
    await expect(getRuleOverrides()).rejects.toThrow(/Unreadable JSON file/);
  });

  it('getEffectiveRules rejects rather than scoring every hour against zero goals', async () => {
    writeFileSync(goalsFile(), CORRUPT);
    await expect(getEffectiveRules()).rejects.toThrow(/Unreadable identity file/);
  });

  it('getScorecard rejects instead of reporting the artifact was never computed', async () => {
    writeFileSync(scorecardFile(), CORRUPT);
    await expect(getScorecard()).rejects.toThrow(/Unreadable JSON file/);
  });

  it('still treats genuinely absent files as real first-run empties', async () => {
    const settings = await getSettings();
    expect(settings, 'ENOENT is the one errno that proves absence').toBeTruthy();
    expect(await getRuleOverrides()).toEqual({});
    expect(await getScorecard()).toEqual({ available: false, reason: 'not_computed' });
    expect((await getEffectiveRules()).rules).toEqual([]);
  });
});

describe('computeWeeklyScorecard week-start setting', () => {
  const INSIGHTS = () => join(getTempRoot(), 'insights');

  beforeEach(() => {
    rmSync(getTempRoot(), { recursive: true, force: true });
    mkdirSync(INSIGHTS(), { recursive: true });
    stub.timezone = 'UTC';
    stub.events = [];
  });

  it('buckets by the saved weekStartsOn: a Sunday start keeps Sunday and Monday in one week', async () => {
    stub.events = [
      ev({ happenedAt: '2026-07-05T12:00:00.000Z' }), // Sunday
      ev({ happenedAt: '2026-07-06T12:00:00.000Z' }), // Monday
    ];
    await updateSettings({ weekStartsOn: 7 });
    const sunday = await computeWeeklyScorecard({ weekStart: '2026-07-08' });
    expect(sunday.weekStart).toBe('2026-07-05');
    expect(sunday.totals.eventCount).toBe(2);

    await updateSettings({ weekStartsOn: 1 });
    const monday = await computeWeeklyScorecard({ weekStart: '2026-07-08' });
    expect(monday.weekStart).toBe('2026-07-06');
    expect(monday.totals.eventCount).toBe(1);
  });

  it('assigns events to weeks by the user local date, not the UTC date', async () => {
    stub.timezone = 'America/Los_Angeles';
    // 05:00Z on Monday is still Sunday evening in Los Angeles: previous Monday-start week.
    stub.events = [ev({ happenedAt: '2026-07-06T05:00:00.000Z' })];
    const prior = await computeWeeklyScorecard({ weekStart: '2026-06-29' });
    expect(prior.weekStart).toBe('2026-06-29');
    expect(prior.totals.eventCount).toBe(1);
    const current = await computeWeeklyScorecard({ weekStart: '2026-07-06' });
    expect(current.totals.eventCount).toBe(0);
  });

  it('stores only the current week and writes its Brain line; an earlier week is returned but not persisted', async () => {
    await updateSettings({ enabled: true, feedBrainDigest: true, weekStartsOn: 1 });
    const currentWeek = isoWeekStart(todayInTimezone('UTC'), 1);
    journalSpy.mockClear();

    const past = await computeWeeklyScorecard({ weekStart: shiftIsoDate(currentWeek, -14) });
    expect(past.weekStart).toBe(shiftIsoDate(currentWeek, -14));
    expect(past.available).toBe(true);
    expect(await getScorecard()).toEqual({ available: false, reason: 'not_computed' });
    expect(journalSpy).not.toHaveBeenCalled();

    const current = await computeWeeklyScorecard();
    expect(current.weekStart).toBe(currentWeek);
    expect((await getScorecard()).weekStart).toBe(currentWeek);
    expect(journalSpy).toHaveBeenCalledTimes(1);
  });
});

describe('goalScorecard write serialization, stale-snapshot guard and live-restore fence (#24308)', () => {
  const INSIGHTS = () => join(getTempRoot(), 'insights');
  const TWIN = () => join(getTempRoot(), 'digital-twin');
  const scorecardFile = () => join(INSIGHTS(), 'goal-scorecard.json');
  const rulesFile = () => join(INSIGHTS(), 'goal-scorecard-rules.json');
  const settingsFile = () => join(INSIGHTS(), 'goal-scorecard-settings.json');
  const goalsFile = () => join(TWIN(), 'goals.json');

  beforeEach(() => {
    rmSync(getTempRoot(), { recursive: true, force: true });
    mkdirSync(INSIGHTS(), { recursive: true });
    mkdirSync(TWIN(), { recursive: true });
    stub.timezone = 'UTC';
    stub.events = [];
    llmStub.provider = { id: 'p-test', enabled: true, defaultModel: 'test-model' };
    llmStub.runPrompt.mockReset().mockResolvedValue({ text: 'Fresh narrative.' });
  });

  it('merges narrative onto freshly recomputed metrics instead of overwriting with stale pre-LLM snapshot', async () => {
    const currentWeek = isoWeekStart(todayInTimezone('UTC'), 1);
    const inWeekTs = `${currentWeek}T12:00:00.000Z`;
    writeFileSync(goalsFile(), JSON.stringify({
      goals: [{ id: 'g1', title: 'Musical Fluency', category: 'creative', status: 'active' }],
    }));

    // Initial scorecard: 1 hour aligned.
    stub.events = [ev({ kind: 'calendar.event', durationS: 3600, title: 'musical practice', happenedAt: inWeekTs })];
    const initial = await computeWeeklyScorecard();
    expect(initial.totals.alignedSeconds).toBe(3600);

    // Pause the LLM call so computeWeeklyScorecard can run while the narrative is in flight.
    const llmStarted = Promise.withResolvers();
    const llmRelease = Promise.withResolvers();
    llmStub.runPrompt.mockImplementationOnce(async () => {
      llmStarted.resolve();
      await llmRelease.promise;
      return { text: 'You invested solid focus in Musical Fluency.' };
    });

    const narrativePromise = refreshScorecardNarrative();
    await llmStarted.promise;

    // While LLM is awaiting, recompute with 3 hours aligned.
    stub.events = [ev({ kind: 'calendar.event', durationS: 10800, title: 'musical practice', happenedAt: inWeekTs })];
    const recomputed = await computeWeeklyScorecard();
    expect(recomputed.totals.alignedSeconds).toBe(10800);

    // Release LLM: commit must merge onto the 3h scorecard, not overwrite with the stale 1h copy.
    llmRelease.resolve();
    const result = await narrativePromise;
    expect(result.available).toBe(true);
    expect(result.totals.alignedSeconds).toBe(10800);
    expect(result.generatedAt).toBe(recomputed.generatedAt);
    expect(result.narrative).toBe('You invested solid focus in Musical Fluency.');
    expect(result.narrativeModel).toBe('test-model');

    const persisted = await getScorecard();
    expect(persisted.totals.alignedSeconds).toBe(10800);
    expect(persisted.narrative).toBe('You invested solid focus in Musical Fluency.');
  });

  it('does not overwrite a newer week scorecard when the week rolls over during the LLM call', async () => {
    const oldWeek = '2026-07-06';
    const newerWeek = '2026-07-13';
    writeFileSync(scorecardFile(), JSON.stringify({
      weekStart: oldWeek,
      totals: { alignedSeconds: 3600, unalignedSeconds: 0, totalSeconds: 3600, alignedHours: 1, unalignedHours: 0, alignedShare: 1, eventCount: 1 },
      goals: [],
      trend: [],
      narrative: null,
      narrativeGeneratedAt: null,
    }));

    const llmStarted = Promise.withResolvers();
    const llmRelease = Promise.withResolvers();
    llmStub.runPrompt.mockImplementationOnce(async () => {
      llmStarted.resolve();
      await llmRelease.promise;
      return { text: 'Stale week narrative.' };
    });

    const narrativePromise = refreshScorecardNarrative();
    await llmStarted.promise;

    // Advance SCORECARD_FILE to a newer week while the LLM call is in flight.
    const newerCard = {
      weekStart: newerWeek,
      totals: { alignedSeconds: 7200, unalignedSeconds: 0, totalSeconds: 7200, alignedHours: 2, unalignedHours: 0, alignedShare: 1, eventCount: 2 },
      goals: [],
      trend: [],
      narrative: null,
      narrativeGeneratedAt: null,
    };
    writeFileSync(scorecardFile(), JSON.stringify(newerCard));

    llmRelease.resolve();
    const result = await narrativePromise;
    expect(result).toEqual({ available: false, reason: 'week_changed' });

    const onDisk = await getScorecard();
    expect(onDisk.weekStart).toBe(newerWeek);
    expect(onDisk.totals.alignedSeconds).toBe(7200);
    expect(onDisk.narrative).toBeNull();
  });

  it('skips commit without recreating the file if the scorecard is removed during the LLM call', async () => {
    writeFileSync(scorecardFile(), JSON.stringify({
      weekStart: '2026-07-06',
      totals: { alignedSeconds: 3600, unalignedSeconds: 0, totalSeconds: 3600, alignedHours: 1, unalignedHours: 0, alignedShare: 1, eventCount: 1 },
      goals: [],
      trend: [],
      narrative: null,
      narrativeGeneratedAt: null,
    }));

    const llmStarted = Promise.withResolvers();
    const llmRelease = Promise.withResolvers();
    llmStub.runPrompt.mockImplementationOnce(async () => {
      llmStarted.resolve();
      await llmRelease.promise;
      return { text: 'Orphaned narrative.' };
    });

    const narrativePromise = refreshScorecardNarrative();
    await llmStarted.promise;
    rmSync(scorecardFile());

    llmRelease.resolve();
    const result = await narrativePromise;
    expect(result).toEqual({ available: false, reason: 'not_computed' });
    expect(await getScorecard()).toEqual({ available: false, reason: 'not_computed' });
  });

  it('serializes overlapping saveRuleOverrides calls in invocation order', async () => {
    const [first, second] = await Promise.all([
      saveRuleOverrides({ g1: { keywords: ['first'] } }),
      saveRuleOverrides({ g1: { keywords: ['second'] } }),
    ]);
    expect(first).toEqual({ g1: { keywords: ['first'] } });
    expect(second).toEqual({ g1: { keywords: ['second'] } });
    expect(await getRuleOverrides()).toEqual({ g1: { keywords: ['second'] } });
  });

  it('withLiveRestore holds scorecard, rules, and settings writes until the restore settles', async () => {
    const currentWeek = isoWeekStart(todayInTimezone('UTC'), 1);
    const inWeekTs = `${currentWeek}T12:00:00.000Z`;
    writeFileSync(scorecardFile(), JSON.stringify({
      weekStart: currentWeek,
      totals: { alignedSeconds: 1800, unalignedSeconds: 0, totalSeconds: 1800, alignedHours: 0.5, unalignedHours: 0, alignedShare: 1, eventCount: 1 },
      goals: [],
      trend: [],
      narrative: null,
      narrativeGeneratedAt: null,
    }));
    writeFileSync(rulesFile(), JSON.stringify({ g1: { keywords: ['before'] } }));
    writeFileSync(settingsFile(), JSON.stringify({ enabled: false, weekStartsOn: 1 }));

    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const restoring = withLiveRestore(async () => {
      entered.resolve();
      await release.promise;
      writeFileSync(scorecardFile(), JSON.stringify({
        weekStart: currentWeek,
        totals: { alignedSeconds: 7200, unalignedSeconds: 0, totalSeconds: 7200, alignedHours: 2, unalignedHours: 0, alignedShare: 1, eventCount: 3 },
        goals: [],
        trend: [],
        narrative: null,
        narrativeGeneratedAt: null,
      }));
      writeFileSync(rulesFile(), JSON.stringify({ g1: { keywords: ['restored'] } }));
      writeFileSync(settingsFile(), JSON.stringify({ enabled: true, provider: 'restored-provider', weekStartsOn: 7 }));
    });
    await entered.promise;

    // Issue concurrent writes while the restore fence is held.
    stub.events = [ev({ kind: 'calendar.event', durationS: 3600, title: 'focus', happenedAt: inWeekTs })];
    const savingRules = saveRuleOverrides({ g1: { keywords: ['queued'] } });
    const patchingSettings = updateSettings({ feedBrainDigest: true });
    const narrativeWrite = refreshScorecardNarrative();

    await new Promise((resolve) => setImmediate(resolve));
    // None of the queued writes may have overwritten the pre-restore files while the fence is held.
    expect(JSON.parse(readFileSync(rulesFile(), 'utf8'))).toEqual({ g1: { keywords: ['before'] } });
    expect(JSON.parse(readFileSync(settingsFile(), 'utf8')).enabled).toBe(false);
    expect(JSON.parse(readFileSync(scorecardFile(), 'utf8')).narrative).toBeNull();

    release.resolve();
    const [, , updatedSettings, updatedNarrative] = await Promise.all([
      restoring,
      savingRules,
      patchingSettings,
      narrativeWrite,
    ]);

    expect(await getRuleOverrides()).toEqual({ g1: { keywords: ['queued'] } });
    // Settings PATCH merged onto the restored settings file, preserving restored provider/weekStartsOn.
    expect(updatedSettings).toMatchObject({ enabled: true, provider: 'restored-provider', weekStartsOn: 7, feedBrainDigest: true });
    // Narrative commit re-read the restored 2h scorecard instead of the pre-restore 0.5h copy.
    expect(updatedNarrative.available).toBe(true);
    expect(updatedNarrative.totals.alignedSeconds).toBe(7200);
    expect(updatedNarrative.narrative).toBe('Fresh narrative.');
  });
});
