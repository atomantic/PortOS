import { describe, it, expect, vi, afterAll, beforeEach, afterEach } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

// Birth dates are personal data, so every fixture below is computed relative to
// "now" instead of being transcribed from anywhere — which also keeps the
// assertions stable as the calendar moves.
const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;
const birthDateYearsAgo = years => new Date(Date.now() - years * YEAR_MS).toISOString().slice(0, 10);

const h = vi.hoisted(() => ({ goalsData: null, longevityData: null }));

// The birth date falls back to the MeatSpace profile on disk, so an empty data folder keeps the install's own out.
vi.mock('../../lib/fileUtils.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-longevity-'),
}));
vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-longevity-'),
}));

vi.mock('./store.js', () => ({
  queueDerivedIdentityWrite: (_file, work) => work(),
  editGoals: vi.fn(async fn => fn(h.goalsData)),
  mutateGoals: vi.fn(async fn => {
    h.goalsData = await fn(h.goalsData);
    return h.goalsData;
  }),
  SSA_BASELINE_LIFE_EXPECTANCY: 78.5,
  GOALS_FILE: 'goals.json',
  LONGEVITY_FILE: 'longevity.json',
  DEFAULT_GOALS: { goals: [], birthDate: null, lifeExpectancy: null, timeHorizons: null },
  DEFAULT_LONGEVITY: { lifeExpectancy: { adjusted: null }, derivedAt: null },
  loadJSON: vi.fn(async file => (file === 'goals.json' ? h.goalsData : h.longevityData)),
  saveJSON: vi.fn(async (file, data) => {
    if (file === 'goals.json') h.goalsData = data;
    else h.longevityData = data;
  })
}));

vi.mock('../genome.js', () => ({ getGenomeSummary: vi.fn(async () => ({ savedMarkers: {} })) }));
vi.mock('../meatspace/meatspaceCalendar.js', () => ({ getActivities: vi.fn(async () => []) }));

const { computeTimeHorizons } = await import('./markers.js');
const { applyFreshTimeHorizons, readLongevity, getLongevity, deriveLongevity, isStatedLongevity } = await import('./longevity.js');
const { createGoal, updateGoal, getGoals, getGoalsTree, computeGoalUrgency } = await import('./goals.js');
const { saveJSON } = await import('./store.js');
const { getActivities } = await import('../meatspace/meatspaceCalendar.js');

// A stored snapshot whose horizons were computed a year before "now": at age 44
// against an 80-year adjusted expectancy the derive stamped 36 years remaining.
// A year on, the truth is 35 — the drift this module exists to correct.
const staleSnapshotAYearOld = () => ({
  lifeExpectancy: { baseline: 78.5, adjusted: 80 },
  timeHorizons: { ageYears: 44, yearsRemaining: 36, healthyYearsRemaining: 30.6, percentLifeComplete: 55 },
  derivedAt: new Date(Date.now() - YEAR_MS).toISOString()
});

// Fully-normalized so getGoals' lazy migration has nothing to backfill (and so
// never writes) — this suite asserts the read path stays a read path.
const normalizedGoal = overrides => ({
  id: 'goal-1',
  title: 'Example Goal',
  description: '',
  horizon: '10-year',
  category: 'mastery',
  goalType: 'standard',
  status: 'active',
  parentId: null,
  tags: [],
  linkedActivities: [],
  linkedCalendars: [],
  featureAreas: [],
  targetDate: null,
  timeBlockConfig: null,
  scheduledEvents: [],
  checkIns: [],
  milestones: [],
  progress: 0,
  progressHistory: [],
  todos: [],
  urgency: null,
  ...overrides
});

afterAll(cleanupTempDataRoots);

beforeEach(() => {
  h.goalsData = { goals: [], birthDate: null, lifeExpectancy: null, timeHorizons: null };
  h.longevityData = { lifeExpectancy: { adjusted: null }, derivedAt: null };
  saveJSON.mockClear();
});

describe('computeTimeHorizons', () => {
  it('derives horizons from a birth date against an adjusted life expectancy', () => {
    const horizons = computeTimeHorizons(birthDateYearsAgo(45), 80);

    expect(horizons.ageYears).toBeCloseTo(45, 1);
    expect(horizons.yearsRemaining).toBeCloseTo(35, 1);
    expect(horizons.healthyYearsRemaining).toBeCloseTo(29.8, 1);
    expect(horizons.percentLifeComplete).toBeCloseTo(56.3, 1);
  });

  it('returns null — not a zeroed shape — when the birth date is missing', () => {
    // "We cannot compute horizons" must stay distinguishable from "no time left".
    expect(computeTimeHorizons(null, 80)).toBeNull();
    expect(computeTimeHorizons(undefined, 80)).toBeNull();
    expect(computeTimeHorizons('', 80)).toBeNull();
  });

  it('returns null when no life expectancy has been derived yet', () => {
    expect(computeTimeHorizons(birthDateYearsAgo(45), null)).toBeNull();
    expect(computeTimeHorizons(birthDateYearsAgo(45), undefined)).toBeNull();
  });

  it('returns null for an unparseable birth date rather than NaN horizons', () => {
    expect(computeTimeHorizons('not-a-date', 80)).toBeNull();
  });

  it('returns null for a NaN life expectancy (typeof NaN is "number")', () => {
    // Without a finiteness check this slips through and computes
    // yearsRemaining 0 / percentLifeComplete 100 — the exact false "no time
    // left" reading the null contract exists to prevent.
    expect(computeTimeHorizons(birthDateYearsAgo(45), NaN)).toBeNull();
    expect(computeTimeHorizons(birthDateYearsAgo(45), Infinity)).toBeNull();
  });

  it('clamps a birth date already past the life expectancy', () => {
    const horizons = computeTimeHorizons(birthDateYearsAgo(95), 80);

    expect(horizons.yearsRemaining).toBe(0);
    expect(horizons.healthyYearsRemaining).toBe(0);
    expect(horizons.percentLifeComplete).toBe(100);
  });
});

describe('applyFreshTimeHorizons', () => {
  it('replaces a year-old snapshot with horizons measured from today', () => {
    const stored = staleSnapshotAYearOld();

    const fresh = applyFreshTimeHorizons(stored, birthDateYearsAgo(45));

    expect(fresh.timeHorizons.yearsRemaining).toBeCloseTo(35, 1);
    expect(fresh.timeHorizons.yearsRemaining).toBeLessThan(stored.timeHorizons.yearsRemaining);
    expect(fresh.timeHorizons.ageYears).toBeCloseTo(45, 1);
    // Non-mutating: the caller's snapshot is untouched.
    expect(stored.timeHorizons.yearsRemaining).toBe(36);
  });

  it('leaves everything else on the snapshot alone', () => {
    const stored = staleSnapshotAYearOld();

    const fresh = applyFreshTimeHorizons(stored, birthDateYearsAgo(45));

    expect(fresh.derivedAt).toBe(stored.derivedAt);
    expect(fresh.lifeExpectancy).toEqual(stored.lifeExpectancy);
  });

  it('keeps the stored snapshot when there is no birth date to re-derive from', () => {
    const stored = staleSnapshotAYearOld();

    // Degrades to the last known value rather than blanking it — absent inputs
    // mean "cannot recompute", not "there are no horizons".
    expect(applyFreshTimeHorizons(stored, null)).toBe(stored);
    expect(applyFreshTimeHorizons(stored, undefined).timeHorizons.yearsRemaining).toBe(36);
  });

  it('keeps the stored snapshot when no life expectancy has been derived', () => {
    const stored = { lifeExpectancy: { adjusted: null }, timeHorizons: null, derivedAt: null };

    expect(applyFreshTimeHorizons(stored, birthDateYearsAgo(45))).toBe(stored);
  });
});

describe('deriveLongevity', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports marker count without logging the adjusted life expectancy', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { lifeExpectancy } = await deriveLongevity(birthDateYearsAgo(45));
    expect(lifeExpectancy.adjusted).toBeGreaterThan(0);
    expect(log).toHaveBeenCalledWith('🧬 Longevity derived: 0 markers');
    expect(log.mock.calls.flat().join('\n')).not.toContain(String(lifeExpectancy.adjusted));
  });
});

describe('readLongevity / getLongevity', () => {
  it('re-derives horizons against the stored birth date on read', async () => {
    h.longevityData = staleSnapshotAYearOld();
    h.goalsData = { ...h.goalsData, birthDate: birthDateYearsAgo(45) };

    const longevity = await readLongevity();

    expect(longevity.timeHorizons.yearsRemaining).toBeCloseTo(35, 1);
    expect(saveJSON).not.toHaveBeenCalled();
  });

  it('getLongevity hands back a fresh snapshot without re-running the derive', async () => {
    h.longevityData = staleSnapshotAYearOld();
    h.goalsData = { ...h.goalsData, birthDate: birthDateYearsAgo(45) };

    const longevity = await getLongevity();

    expect(longevity.derivedAt).toBe(h.longevityData.derivedAt);
    expect(longevity.timeHorizons.yearsRemaining).toBeCloseTo(35, 1);
    expect(saveJSON).not.toHaveBeenCalled();
  });
});

describe('goal urgency ranks on the re-derived horizons', () => {
  // Age 70 against an 80-year expectancy → 10 years remaining, 8.5 healthy. A
  // 10-year goal therefore scores rawUrgency 0.5 + 0.2 health pressure = 0.7,
  // while the stale snapshot's 40 remaining years would score a flat 0.
  const staleGenerousSnapshot = () => ({
    lifeExpectancy: { baseline: 78.5, adjusted: 80 },
    timeHorizons: { ageYears: 40, yearsRemaining: 40, healthyYearsRemaining: 34, percentLifeComplete: 50 },
    derivedAt: new Date(Date.now() - 30 * YEAR_MS).toISOString()
  });

  beforeEach(() => {
    h.longevityData = staleGenerousSnapshot();
    h.goalsData = {
      goals: [normalizedGoal({ urgency: 0 })],
      birthDate: birthDateYearsAgo(70),
      lifeExpectancy: null,
      timeHorizons: null
    };
  });

  it('getGoalsTree enriches urgency from today\'s horizons, not the snapshot', async () => {
    const tree = await getGoalsTree();

    const staleUrgency = computeGoalUrgency({ horizon: '10-year' }, staleGenerousSnapshot().timeHorizons);
    expect(staleUrgency).toBe(0);

    expect(tree.flat[0].urgency).toBeCloseTo(0.7, 2);
    expect(tree.timeHorizons.yearsRemaining).toBeCloseTo(10, 1);
  });

  it('getGoalsTree orders goals by the re-derived urgency', async () => {
    h.goalsData.goals = [
      normalizedGoal({ id: 'goal-short', horizon: '1-year' }),
      normalizedGoal({ id: 'goal-long', horizon: 'lifetime' })
    ];

    const tree = await getGoalsTree();
    const byId = Object.fromEntries(tree.flat.map(g => [g.id, g.urgency]));

    // With only ~10 years left a lifetime goal is far more urgent than a 1-year one.
    expect(byId['goal-long']).toBeGreaterThan(byId['goal-short']);
  });

  it('getGoals refreshes the persisted urgency in memory without writing', async () => {
    // telegram and the goal pages read goals through here, so the
    // refresh has to land before the record leaves this function.
    const data = await getGoals();

    expect(data.goals[0].urgency).toBeCloseTo(0.7, 2);
    expect(saveJSON).not.toHaveBeenCalled();
  });

  it('gives a finished goal no urgency, also one stored earlier, and works it out again on reopen (#26788)', async () => {
    const today = new Date().toISOString().slice(0, 10);
    h.goalsData.goals = [
      normalizedGoal({ id: 'done', status: 'completed', targetDate: today, urgency: 1 }),
      normalizedGoal({ id: 'resting', status: 'paused', urgency: 1 }),
      normalizedGoal({ id: 'open', targetDate: today, urgency: 0 }),
      normalizedGoal({ id: 'no-status', status: undefined, urgency: 0 })
    ];
    const urgencies = goals => goals.map(goal => goal.urgency);
    const expected = [null, null, 1, expect.closeTo(0.7, 2)];
    expect(urgencies((await getGoalsTree()).flat)).toEqual(expected);
    expect(urgencies((await getGoals()).goals)).toEqual(expected);

    expect((await updateGoal('open', { status: 'completed' })).urgency).toBeNull();
    expect((await updateGoal('open', { status: 'active' })).urgency).toBe(1);
  });

  it('projects a completion date for an active goal only', async () => {
    const day = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const progressHistory = [{ date: day(60), value: 10 }, { date: day(30), value: 50 }];
    h.goalsData.goals = ['active', 'completed', 'abandoned'].map((status) => normalizedGoal({ id: status, status, progress: 50, progressHistory }));
    const { flat } = await getGoalsTree();
    expect(flat.map(({ velocity }) => velocity && Boolean(velocity.projectedCompletion))).toEqual([true, null, null]);
  });

  it('counts the Activity Budget up to a target date that comes before the end of the horizon (#26787)', async () => {
    getActivities.mockResolvedValueOnce([{ name: 'Example walk', cadence: 'week', frequency: 3 }]);
    const inDays = days => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    const dates = { near: inDays(30), overdue: inDays(-30), far: inDays(9000), none: null, unreadable: 'soon' };
    h.goalsData.goals = Object.entries(dates).map(([id, targetDate]) => (
      normalizedGoal({ id, targetDate, horizon: '5-year', linkedActivities: [{ activityName: 'Example walk' }] })
    ));
    const { flat } = await getGoalsTree();
    expect(Object.fromEntries(flat.map(({ id, feasibility }) => [id, [feasibility.weeksAvailable, feasibility.links[0].totalOverHorizon]])))
      .toEqual({ near: [4, 12], overdue: [0, 0], far: [260, 780], none: [260, 780], unreadable: [260, 780] });
  });

  it('getGoals refreshes the record\'s own timeHorizons copy too', async () => {
    // goals.json carries its own horizons (stamped by setBirthDate, merged across
    // peers by dataSync) — a fresh urgency next to a stale copy would federate the
    // stale one onward.
    h.goalsData.timeHorizons = staleGenerousSnapshot().timeHorizons;

    const data = await getGoals();

    expect(data.timeHorizons.yearsRemaining).toBeCloseTo(10, 1);
    expect(data.timeHorizons.yearsRemaining).not.toBe(40);
  });

  it('createGoal scores a new goal on the re-derived horizons', async () => {
    h.goalsData.goals = [];

    const goal = await createGoal({ title: 'Example Goal', horizon: '10-year' });

    expect(goal.urgency).toBeCloseTo(0.7, 2);
  });

  it('falls back to the stored horizons when there is no birth date', async () => {
    // Nothing to re-derive from, so this degrades to exactly the pre-fix
    // behavior — the snapshot's own horizons — rather than fabricating any.
    h.goalsData.birthDate = null;

    const tree = await getGoalsTree();

    expect(tree.timeHorizons).toEqual(staleGenerousSnapshot().timeHorizons);
    expect(tree.flat[0].urgency).toBe(0);
  });

  it('leaves urgency untouched when neither a birth date nor stored horizons exist', async () => {
    h.goalsData.birthDate = null;
    h.goalsData.goals = [normalizedGoal({ urgency: 0.42 })];
    h.longevityData = { lifeExpectancy: { adjusted: null }, timeHorizons: null, derivedAt: null };

    const data = await getGoals();

    // No horizons anywhere is "unknown", not "zero urgency".
    expect(data.goals[0].urgency).toBe(0.42);
  });
});

describe('isStatedLongevity (#26659)', () => {
  const derivedAt = '2026-01-01T00:00:00.000Z';
  it('is false for the default derivation, which has a derivedAt time but no data about the user', () => {
    expect(isStatedLongevity({ derivedAt, confidence: 0, timeHorizons: null, lifeExpectancy: { baseline: 78.5, adjusted: 78.5 } })).toBe(false);
    expect(isStatedLongevity(null)).toBe(false);
  });
  it('is true with a birth date (time horizons)', () => {
    expect(isStatedLongevity({ derivedAt, confidence: 0, timeHorizons: { yearsRemaining: 40 } })).toBe(true);
  });
  it('is true with a genome marker (confidence above 0)', () => {
    expect(isStatedLongevity({ derivedAt, confidence: 0.1, timeHorizons: null })).toBe(true);
  });
});
