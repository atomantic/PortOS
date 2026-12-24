/**
 * Direct tests for the weekly digest assembly (issue #3448).
 *
 * The module previously existed in the suite only as a `vi.mock()` target in
 * `routes/cosLearningRoutes.test.js`, so none of the aggregation, the
 * week-over-week math, or the insight copy was ever executed. Here the real
 * module runs against a temp digests dir (the only file-I/O boundary) with the
 * agent history source (`cosAgentLifecycle.js` / `cosAgentIndex.js`) stubbed.
 *
 * Fixture timestamps are built from LOCAL date components so every expectation
 * holds regardless of the runner's timezone: the user's timezone is the runner's
 * unless a case sets another one.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { projectArchivedAgent } from '../lib/cos/cosAgentCompletionOrder.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'weekly-digest-test-'));
const DIGESTS_DIR = join(TEST_DATA_ROOT, 'cos', 'digests');

// weeklyDigest.js anchors its store at PATHS.digests — re-rooted into the temp
// tree along with every other data/-rooted PATHS member by makePathsProxy.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));

const mock = vi.hoisted(() => ({
  agents: [],        // getAgents() — the live state index
  agentsByDate: {},  // getAgentsByDate(date)
  timezone: null,    // getUserTimezone(); null is the runner's own
}));

vi.mock('./userTimezone.js', () => ({
  getUserTimezone: vi.fn(async () => mock.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone),
}));

vi.mock('./cos/cosAgentLifecycle.js', () => ({
  getAgents: vi.fn(async () => mock.agents),
}));

vi.mock('./cos/cosAgentIndex.js', () => ({
  getAgentDates: vi.fn(async () => Object.keys(mock.agentsByDate).map(date => ({ date }))),
  getAgentsByDate: vi.fn(async (date) => mock.agentsByDate[date] || []),
  selectArchivedCompletions: vi.fn(async () => Object.entries(mock.agentsByDate)
    .flatMap(([day, agents]) => agents.map(a => ({ id: a.id, day, projection: projectArchivedAgent(a) })))),
}));

vi.mock('./cos/cosEvents.js', () => ({
  cosEvents: new EventEmitter(),
  emitLog: vi.fn(),
}));

const digestService = await import('./weeklyDigest.js');
const { cosEvents } = await import('./cos/cosEvents.js');

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

// Wednesday 2026-03-18 12:00 local → ISO week 2026-W12, week start Mon 2026-03-16.
const NOW = new Date(2026, 2, 18, 12, 0, 0);
const THIS_WEEK = '2026-W12';
const LAST_WEEK = '2026-W11';

const at = (day, hour = 10, month = 3, year = 2026) => new Date(year, month - 1, day, hour, 0, 0).toISOString();

/** Completed-agent fixture. `taskType` lands in metadata.analysisType. */
const agent = (id, {
  day = 18,
  hour = 10,
  month = 3,
  year = 2026,
  success = true,
  duration = 60000,
  taskType = null,
  description = null,
  error = null,
  status = 'completed',
  completedAt,
} = {}) => ({
  id,
  taskId: `task-${id}`,
  status,
  startedAt: at(day, hour - 1, month, year),
  completedAt: completedAt === undefined ? at(day, hour, month, year) : completedAt,
  result: { success, duration, ...(error ? { error } : {}) },
  metadata: { ...(taskType ? { analysisType: taskType } : {}), ...(description ? { taskDescription: description } : {}) },
});

/** Register agents on the date index, which buckets by UTC completion date. */
const onDates = (agents) => {
  mock.agentsByDate = {};
  for (const a of agents) (mock.agentsByDate[new Date(a.completedAt).toISOString().slice(0, 10)] ||= []).push(a);
};

const writeDigest = (weekId, digest) => {
  mkdirSync(DIGESTS_DIR, { recursive: true });
  writeFileSync(join(DIGESTS_DIR, `${weekId}.json`), JSON.stringify({ weekId, ...digest }));
};

const readDigest = (weekId) => JSON.parse(readFileSync(join(DIGESTS_DIR, `${weekId}.json`), 'utf-8'));

/** Minimal stored-digest shape the week-over-week comparison reads, written after W11 ended. */
const storedDigest = (weekId, { totalTasks, successRate, totalWorkTimeMs, generatedAt = at(16) }) => ({
  weekId,
  weekStart: at(9),
  weekEnd: at(15),
  generatedAt,
  summary: { totalTasks, succeededTasks: totalTasks, failedTasks: 0, successRate, totalWorkTimeMs, totalWorkTime: '1m' },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  mock.agents = [];
  mock.agentsByDate = {};
  mock.timezone = null;
  rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
  mkdirSync(DIGESTS_DIR, { recursive: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  // The mocked bus is shared across cases — drop listeners here so a failing
  // assertion can't strand one and have a later case observe it.
  cosEvents.removeAllListeners();
});

describe('generateWeeklyDigest — summary assembly', () => {
  it('aggregates only the target week and reports exact totals', async () => {
    const weekAgents = [
      agent('a1', { day: 16, duration: 3600000, taskType: 'review' }),
      agent('a2', { day: 17, duration: 1800000, taskType: 'review' }),
      agent('a3', { day: 17, success: false, duration: 600000, taskType: 'triage', error: 'timeout' }),
      agent('a4', { day: 18, success: false, duration: 0, taskType: 'triage', error: 'timeout' }),
    ];
    const outOfWeek = agent('old', { day: 10, duration: 999 });
    const neverFinished = agent('open', { status: 'running', completedAt: null });
    onDates([...weekAgents, outOfWeek, neverFinished]);

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.weekId).toBe(THIS_WEEK);
    expect(digest.summary).toEqual({
      totalTasks: 4,
      succeededTasks: 2,
      failedTasks: 2,
      successRate: 50,
      totalWorkTimeMs: 6000000,
      totalWorkTime: '1h 40m',
    });
    expect(digest.weekStart).toBe('2026-03-16');
    expect(digest.weekEnd).toBe('2026-03-22');
    expect(digest.generatedAt).toBe(NOW.toISOString());
  });

  it('leaves a relaunched run out of every week stat, including the error patterns', async () => {
    // A run retired by Resume/Relaunch carries `success: false` with the resume
    // summary in `result.error`, so before the handoff exclusion it dented the
    // success rate AND — because recurring issues are grouped by `result.error` —
    // a week with three provider swaps reported its top recurring issue as
    // "Relaunched by user on codex".
    const swap = (id, day) => ({
      ...agent(id, { day, success: false, duration: 600000, taskType: 'review' }),
      result: { success: false, duration: 600000, resumed: true, resumedTaskId: `task-${id}`, error: 'Relaunched by user on codex' },
    });
    onDates([
      agent('ok', { day: 16, duration: 3600000, taskType: 'review' }),
      swap('s1', 17), swap('s2', 17), swap('s3', 18),
    ]);

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.summary).toMatchObject({ totalTasks: 1, succeededTasks: 1, failedTasks: 0, successRate: 100 });
    // `issues` is the digest's recurring-issue list, grouped by `result.error`.
    expect(digest.issues).toEqual([]);
    expect(digest.accomplishments.map(a => a.id)).toEqual(['ok']);
  });

  it('ranks task types by volume with per-type success rates', async () => {
    onDates([
      agent('a1', { day: 16, taskType: 'review' }),
      agent('a2', { day: 16, taskType: 'review' }),
      agent('a3', { day: 17, taskType: 'review', success: false, error: 'lint' }),
      agent('a4', { day: 17, taskType: 'triage' }),
      // No metadata at all → the 'user-task' default bucket.
      agent('a5', { day: 18 }),
    ]);

    const { byTaskType } = await digestService.generateWeeklyDigest();

    expect(byTaskType).toEqual([
      { type: 'review', completed: 3, succeeded: 2, failed: 1, totalDurationMs: 180000, successRate: 67 },
      { type: 'triage', completed: 1, succeeded: 1, failed: 0, totalDurationMs: 60000, successRate: 100 },
      { type: 'user-task', completed: 1, succeeded: 1, failed: 0, totalDurationMs: 60000, successRate: 100 },
    ]);
  });

  it('lists successful tasks as accomplishments, longest first, capped at ten', async () => {
    onDates([
      ...Array.from({ length: 12 }, (_, i) => agent(`ok-${i}`, { day: 16, duration: (i + 1) * 1000, description: `did thing ${i}` })),
      agent('bad', { day: 16, success: false, duration: 99999999, error: 'boom' }),
    ]);

    const { accomplishments } = await digestService.generateWeeklyDigest();

    expect(accomplishments).toHaveLength(10);
    expect(accomplishments[0]).toMatchObject({ id: 'ok-11', taskId: 'task-ok-11', duration: 12000, description: 'did thing 11', taskType: 'task' });
    expect(accomplishments.at(-1).duration).toBe(3000);
    expect(accomplishments.some(a => a.id === 'bad')).toBe(false);
  });

  it('truncates a long accomplishment description to 100 characters', async () => {
    const longDescription = 'x'.repeat(140);
    onDates([agent('a1', { day: 16, description: longDescription })]);

    const { accomplishments } = await digestService.generateWeeklyDigest();

    expect(accomplishments[0].description).toHaveLength(100);
    expect(accomplishments[0].description).toBe(`${'x'.repeat(97)}...`);
  });

  it('groups failures into ranked error patterns, top five only', async () => {
    onDates([
      agent('e1', { day: 16, success: false, error: 'timeout', description: 'y'.repeat(80) }),
      agent('e2', { day: 16, success: false, error: 'timeout' }),
      agent('e3', { day: 17, success: false, error: 'lint' }),
      agent('e4', { day: 17, success: false }),
    ]);

    const { issues } = await digestService.generateWeeklyDigest();

    expect(issues).toHaveLength(3);
    expect(issues[0]).toMatchObject({ error: 'timeout', count: 2 });
    // Issue-level descriptions truncate at 50 chars, and a missing one falls
    // back to the task id.
    expect(issues[0].tasks[0]).toEqual({ id: 'task-e1', description: `${'y'.repeat(47)}...` });
    expect(issues[0].tasks[1]).toEqual({ id: 'task-e2', description: 'task-e2' });
    expect(issues.map(i => i.error)).toEqual(['timeout', 'lint', 'unknown']);
  });

  it('keeps only the five most frequent error patterns', async () => {
    // Six distinct errors with descending counts (6…1 occurrences).
    const failures = [];
    for (let rank = 6; rank >= 1; rank--) {
      for (let n = 0; n < rank; n++) {
        failures.push(agent(`e${rank}-${n}`, { day: 16, success: false, error: `error-${rank}` }));
      }
    }
    onDates(failures);

    const { issues } = await digestService.generateWeeklyDigest();

    expect(issues.map(i => i.error)).toEqual(['error-6', 'error-5', 'error-4', 'error-3', 'error-2']);
    expect(issues.map(i => i.count)).toEqual([6, 5, 4, 3, 2]);
  });

  it('counts an agent present in both the date index and live state exactly once', async () => {
    const shared = agent('dupe', { day: 17 });
    onDates([shared]);
    mock.agents = [shared, agent('state-only', { day: 18 })];

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.summary.totalTasks).toBe(2);
    expect(digest.accomplishments.map(a => a.id).sort()).toEqual(['dupe', 'state-only']);
  });

  it('files an ISO week straddling the new year as one digest, distinct from the earlier January (#3465)', async () => {
    // Mon 2025-12-29 and Thu 2026-01-01 are the SAME ISO week. Before #3465 the
    // week id paired the ISO week NUMBER with the CALENDAR year, so that week
    // was filed twice ('2025-W01' and '2026-W01') — and '2025-W01' was ALSO the
    // id of the *January 2025* week, so the two clobbered each other on disk.
    vi.setSystemTime(new Date(2025, 11, 29, 12, 0, 0));
    onDates([
      agent('dec', { year: 2025, month: 12, day: 29 }),
      agent('jan', { year: 2026, month: 1, day: 1 }),
    ]);

    const december = await digestService.generateWeeklyDigest();

    expect(december.weekId).toBe('2026-W01');
    expect(december.summary.totalTasks).toBe(2);
    expect(december.accomplishments.map(a => a.id).sort()).toEqual(['dec', 'jan']);

    // Same ISO week, three days later — the SAME digest, not a second one.
    vi.setSystemTime(new Date(2026, 0, 1, 12, 0, 0));
    const january = await digestService.generateWeeklyDigest();

    expect(january.weekId).toBe('2026-W01');
    expect(january.summary.totalTasks).toBe(2);

    // Finished, it is stored under that one id.
    vi.setSystemTime(new Date(2026, 0, 5, 12, 0, 0));
    await digestService.getWeeklyDigest('2026-W01');
    expect(readdirSync(DIGESTS_DIR)).toEqual(['2026-W01.json']);

    // And the former collision: the week of 2025-01-02 is its own id, holds only
    // its own agent, and leaves the December/January digest intact.
    onDates([
      agent('dec', { year: 2025, month: 12, day: 29 }),
      agent('jan', { year: 2026, month: 1, day: 1 }),
      agent('jan2025', { year: 2025, month: 1, day: 2 }),
    ]);
    const earlyJanuary = await digestService.generateWeeklyDigest('2025-W01');

    expect(earlyJanuary.weekId).toBe('2025-W01');
    expect(earlyJanuary.summary.totalTasks).toBe(1);
    expect(earlyJanuary.accomplishments.map(a => a.id)).toEqual(['jan2025']);
    expect(readDigest('2026-W01').summary.totalTasks).toBe(2);
  });

  it('stamps weekStart/weekEnd/previousWeekId from a historical weekId, not now (#7009)', async () => {
    // Generating W15 in W19 must not inherit W19's Monday or chain week-over-week
    // to W18 (the current week's neighbor).
    vi.setSystemTime(new Date(2026, 4, 6, 12, 0, 0));
    writeDigest('2026-W14', storedDigest('2026-W14', { totalTasks: 3, successRate: 100, totalWorkTimeMs: 1000, generatedAt: at(6, 10, 4) }));
    writeDigest(LAST_WEEK, storedDigest(LAST_WEEK, { totalTasks: 9, successRate: 50, totalWorkTimeMs: 1000 }));
    onDates([
      agent('w15', { month: 4, day: 7 }),
      agent('w12', { day: 18 }),
    ]);

    const digest = await digestService.generateWeeklyDigest('2026-W15');

    expect(digest.weekId).toBe('2026-W15');
    expect(digest.weekStart).toBe('2026-04-06');
    expect(digest.weekEnd).toBe('2026-04-12');
    expect(digest.previousWeekId).toBe('2026-W14');
    expect(digest.summary.totalTasks).toBe(1);
    expect(digest.accomplishments.map(a => a.id)).toEqual(['w15']);
  });

  it('stores a finished week, and no part of the current one', async () => {
    onDates([agent('a1', { day: 16 }), agent('l1', { day: 10 })]);

    await digestService.generateWeeklyDigest();
    await digestService.getWeeklyDigest();
    expect(readdirSync(DIGESTS_DIR)).toEqual([]);

    await digestService.generateWeeklyDigest(LAST_WEEK);
    expect(readDigest(LAST_WEEK).summary.totalTasks).toBe(1);
  });
});

describe('generateWeeklyDigest — week-over-week comparison', () => {
  it('leaves every delta null when no prior digest exists', async () => {
    onDates([agent('a1', { day: 16 })]);

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.weekOverWeek).toEqual({ tasksChange: null, successRateChange: null, workTimeChange: null });
    expect(digest.previousWeekId).toBeNull();
  });

  it('computes percentage and point deltas against the prior week', async () => {
    writeDigest(LAST_WEEK, storedDigest(LAST_WEEK, { totalTasks: 2, successRate: 100, totalWorkTimeMs: 1000000 }));
    onDates([
      agent('a1', { day: 16, duration: 1000000 }),
      agent('a2', { day: 17, duration: 500000 }),
      agent('a3', { day: 17, success: false, duration: 250000, error: 'timeout' }),
      agent('a4', { day: 18, success: false, duration: 250000, error: 'timeout' }),
    ]);

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.previousWeekId).toBe(LAST_WEEK);
    expect(digest.weekOverWeek).toEqual({ tasksChange: 100, successRateChange: -50, workTimeChange: 100 });
  });

  it('treats a prior-week file with no summary as missing, not a throw', async () => {
    writeDigest(LAST_WEEK, { weekStart: at(9), weekEnd: at(15), generatedAt: at(16) });
    onDates([agent('a1', { day: 16 })]);

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.weekOverWeek).toEqual({ tasksChange: null, successRateChange: null, workTimeChange: null });
    expect(digest.previousWeekId).toBeNull();
  });

  it('treats a zero-task prior week as a 100% gain, or 0% when still idle', async () => {
    writeDigest(LAST_WEEK, storedDigest(LAST_WEEK, { totalTasks: 0, successRate: 0, totalWorkTimeMs: 0 }));
    onDates([agent('a1', { day: 16, duration: 1000 })]);

    expect((await digestService.generateWeeklyDigest()).weekOverWeek)
      .toEqual({ tasksChange: 100, successRateChange: 100, workTimeChange: 100 });

    onDates([]);
    expect((await digestService.generateWeeklyDigest()).weekOverWeek)
      .toEqual({ tasksChange: 0, successRateChange: 0, workTimeChange: 0 });
  });
});

describe('generateWeeklyDigest — insights', () => {
  it('calls a week with no completions quiet', async () => {
    const digest = await digestService.generateWeeklyDigest();

    expect(digest.insights).toEqual([{ type: 'info', title: 'Quiet Week', message: 'No tasks were completed this week.' }]);
  });

  it('celebrates twenty or more completions', async () => {
    onDates(Array.from({ length: 20 }, (_, i) => agent(`a${i}`, { day: 16, taskType: 'review' })));

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.insights).toContainEqual({
      type: 'success',
      title: 'High Productivity',
      message: 'Completed 20 tasks this week - excellent output!',
    });
  });

  it('flags rising volume and improving success against the prior week', async () => {
    writeDigest(LAST_WEEK, storedDigest(LAST_WEEK, { totalTasks: 2, successRate: 50, totalWorkTimeMs: 1000 }));
    onDates([
      agent('a1', { day: 16 }),
      agent('a2', { day: 17 }),
      agent('a3', { day: 18 }),
    ]);

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.insights).toContainEqual({
      type: 'success',
      title: 'Increased Output',
      message: 'Task completion increased by 50% compared to last week.',
    });
    expect(digest.insights).toContainEqual({
      type: 'success',
      title: 'Improved Success Rate',
      message: 'Success rate improved by 50 percentage points.',
    });
  });

  it('warns on falling volume and a declining success rate', async () => {
    writeDigest(LAST_WEEK, storedDigest(LAST_WEEK, { totalTasks: 10, successRate: 100, totalWorkTimeMs: 1000 }));
    onDates([
      agent('a1', { day: 16, success: false, error: 'timeout' }),
      agent('a2', { day: 17 }),
    ]);

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.insights).toContainEqual({
      type: 'warning',
      title: 'Decreased Output',
      message: 'Task completion decreased by 80% compared to last week.',
    });
    expect(digest.insights).toContainEqual({
      type: 'warning',
      title: 'Declining Success Rate',
      message: 'Success rate dropped by 50 percentage points.',
    });
  });

  it('names star performers, problem areas, recurring errors and the focus area', async () => {
    onDates([
      // 3 completed at 100% → star performer; the self-improve: prefix is dropped
      // and dashes become spaces in the rendered copy.
      agent('s1', { day: 16, taskType: 'self-improve:code-review' }),
      agent('s2', { day: 16, taskType: 'self-improve:code-review' }),
      agent('s3', { day: 16, taskType: 'self-improve:code-review' }),
      // 4 completed at 25% → needs attention, and its 3 failures are the top error.
      agent('p1', { day: 17, taskType: 'flaky-check' }),
      agent('p2', { day: 17, taskType: 'flaky-check', success: false, error: 'timeout' }),
      agent('p3', { day: 17, taskType: 'flaky-check', success: false, error: 'timeout' }),
      agent('p4', { day: 18, taskType: 'flaky-check', success: false, error: 'timeout' }),
    ]);

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.insights).toContainEqual({
      type: 'success',
      title: 'Star Performer',
      message: 'code review tasks achieved 100% success rate.',
    });
    expect(digest.insights).toContainEqual({
      type: 'warning',
      title: 'Needs Attention',
      message: 'flaky check tasks have only 25% success rate.',
    });
    expect(digest.insights).toContainEqual({
      type: 'action',
      title: 'Recurring Issue',
      message: '"timeout" error occurred 3 times this week.',
    });
    expect(digest.insights).toContainEqual({
      type: 'info',
      title: 'Focus Area',
      message: 'Most effort spent on flaky check tasks (4 completed).',
    });
  });

  it('omits volume-threshold insights for a small, healthy week', async () => {
    onDates([agent('a1', { day: 16, taskType: 'review' }), agent('a2', { day: 17, taskType: 'review' })]);

    const digest = await digestService.generateWeeklyDigest();

    expect(digest.insights.map(i => i.title)).toEqual(['Focus Area']);
  });
});

describe('getWeeklyDigest', () => {
  it('returns a stored digest for a past week without recomputing', async () => {
    writeDigest('2026-W05', storedDigest('2026-W05', { totalTasks: 99, successRate: 42, totalWorkTimeMs: 5000 }));
    const { getAgents } = await import('./cos/cosAgentLifecycle.js');

    const digest = await digestService.getWeeklyDigest('2026-W05');

    expect(digest.summary.totalTasks).toBe(99);
    expect(getAgents).not.toHaveBeenCalled();
  });

  it('regenerates the current week even when a stale file exists', async () => {
    writeDigest(THIS_WEEK, storedDigest(THIS_WEEK, { totalTasks: 99, successRate: 42, totalWorkTimeMs: 5000 }));
    onDates([agent('a1', { day: 16 })]);

    const digest = await digestService.getWeeklyDigest();

    expect(digest.summary.totalTasks).toBe(1);
  });
});

describe('listWeeklyDigests', () => {
  it('summarizes stored digests newest week first', async () => {
    writeDigest('2026-W10', storedDigest('2026-W10', { totalTasks: 4, successRate: 75, totalWorkTimeMs: 1000 }));
    writeDigest(LAST_WEEK, storedDigest(LAST_WEEK, { totalTasks: 7, successRate: 100, totalWorkTimeMs: 2000 }));

    const list = await digestService.listWeeklyDigests();

    expect(list.map(d => d.weekId)).toEqual([THIS_WEEK, LAST_WEEK, '2026-W10']);
    expect(list[1]).toEqual({
      weekId: LAST_WEEK,
      weekStart: '2026-03-09',
      weekEnd: '2026-03-15',
      totalTasks: 7,
      successRate: 100,
      generatedAt: at(16),
    });
  });

  it('lists the current week before anything has run in it', async () => {
    expect(await digestService.listWeeklyDigests()).toEqual([{
      weekId: THIS_WEEK, weekStart: '2026-03-16', weekEnd: '2026-03-22', totalTasks: 0, successRate: 0, generatedAt: null,
    }]);
  });

  it('lists a stored digest that has no summary without throwing (#7009)', async () => {
    writeDigest('2026-W09', { weekStart: at(23, 0, 2), weekEnd: at(1, 0, 3), generatedAt: at(1, 0, 3) });

    const list = await digestService.listWeeklyDigests();

    expect(list.at(-1)).toEqual({
      weekId: '2026-W09',
      weekStart: '2026-02-23',
      weekEnd: '2026-03-01',
      totalTasks: undefined,
      successRate: undefined,
      generatedAt: at(1, 0, 3),
    });
  });
});

describe('getCurrentWeekProgress', () => {
  it('projects the full week from the pace so far and lists recent completions', async () => {
    mock.agents = [
      agent('a1', { day: 16, duration: 600000, description: 'z'.repeat(80) }),
      agent('a2', { day: 17, duration: 600000 }),
      agent('a3', { day: 18, duration: 600000, success: false, error: 'timeout' }),
      agent('old', { day: 10, duration: 600000 }),
      { id: 'live', taskId: 'task-live', status: 'running', startedAt: new Date(NOW.getTime() - 600000).toISOString() },
    ];

    const progress = await digestService.getCurrentWeekProgress();

    expect(progress.weekId).toBe(THIS_WEEK);
    expect(progress.weekStart).toBe('2026-03-16');
    // Now is Wednesday: Wed, Thu, Fri, Sat and Sun are left.
    expect(progress.daysRemaining).toBe(5);
    expect(progress.daysPassed).toBe(2);
    expect(progress.current).toMatchObject({
      totalTasks: 3,
      succeededTasks: 2,
      failedTasks: 1,
      successRate: 67,
      totalWorkTimeMs: 1800000,
      totalWorkTime: '30m',
      runningAgents: 1,
      activeTimeMs: 600000,
      activeTime: '10m',
    });
    expect(progress.projected).toEqual({ tasks: 11, workTimeMs: 6300000, workTime: '1h 45m' });
    expect(progress.recentCompletions.map(c => c.id)).toEqual(['a3', 'a2', 'a1']);
    // Recent-completion descriptions truncate at 60 characters.
    expect(progress.recentCompletions.at(-1).description).toBe(`${'z'.repeat(57)}...`);
  });

  it('counts agents already archived out of live state, matching the week\'s digest', async () => {
    onDates([agent('archived', { day: 16 }), agent('both', { day: 17 })]);
    mock.agents = [agent('both', { day: 17 }), agent('live', { day: 18 })];

    const progress = await digestService.getCurrentWeekProgress();
    const digest = await digestService.generateWeeklyDigest();

    expect(progress.current.totalTasks).toBe(3);
    expect(progress.current.totalTasks).toBe(digest.summary.totalTasks);
  });

  it('reports an idle week without projecting phantom tasks', async () => {
    const progress = await digestService.getCurrentWeekProgress();

    expect(progress.current).toMatchObject({ totalTasks: 0, successRate: 0, runningAgents: 0, totalWorkTime: '0m' });
    expect(progress.projected).toEqual({ tasks: 0, workTimeMs: 0, workTime: '0m' });
    expect(progress.recentCompletions).toEqual([]);
  });
});

describe('a finished week is counted whole (#26026)', () => {
  const partial = totalTasks => storedDigest(LAST_WEEK, { totalTasks, successRate: 100, totalWorkTimeMs: 60000, generatedAt: at(11) });
  const lastWeek = [
    agent('l1', { day: 9 }), agent('l2', { day: 12 }), agent('l3', { day: 13 }),
    agent('l4', { day: 15, success: false, error: 'timeout' }),
  ];

  it('replaces a digest saved mid-week with one that has all of its runs, once', async () => {
    writeDigest(LAST_WEEK, partial(2));
    onDates(lastWeek);

    expect((await digestService.getWeeklyDigest(LAST_WEEK)).summary).toMatchObject({ totalTasks: 4, successRate: 75 });
    expect(readDigest(LAST_WEEK).summary.totalTasks).toBe(4);

    const { getAgents } = await import('./cos/cosAgentLifecycle.js');
    getAgents.mockClear();
    expect((await digestService.getWeeklyDigest(LAST_WEEK)).summary.totalTasks).toBe(4);
    expect(getAgents).not.toHaveBeenCalled();
  });

  it('keeps the stored digest when a rebuild finds fewer runs, because old records may be gone', async () => {
    writeDigest(LAST_WEEK, partial(9));
    onDates(lastWeek);

    expect((await digestService.getWeeklyDigest(LAST_WEEK)).summary.totalTasks).toBe(9);
    expect((await digestService.generateWeeklyDigest(LAST_WEEK)).summary.totalTasks).toBe(9);
    expect(readDigest(LAST_WEEK).summary.totalTasks).toBe(9);
  });

  it.each([
    ['saved mid-week', () => writeDigest(LAST_WEEK, partial(1))],
    ['never saved', () => {}],
  ])('compares with every run of a previous week that was %s, without generating that week', async (_label, store) => {
    store();
    onDates([...lastWeek, ...Array.from({ length: 8 }, (_, i) => agent(`t${i}`, { day: 16 }))]);

    const digest = await digestService.getWeeklyDigest();

    expect(digest.previousWeekId).toBe(LAST_WEEK);
    expect(digest.weekOverWeek).toEqual({ tasksChange: 100, successRateChange: 25, workTimeChange: 100 });
    if (existsSync(join(DIGESTS_DIR, `${LAST_WEEK}.json`))) expect(readDigest(LAST_WEEK).summary.totalTasks).toBe(1);
  });

  it('lists a past week that has runs and no digest, with the totals opening it shows', async () => {
    const swapped = agent('swap', { day: 11 });
    swapped.result = { success: false, duration: 1, resumed: true, resumedTaskId: 'task-swap' };
    onDates([...lastWeek, swapped]);

    const [, listed, ...rest] = await digestService.listWeeklyDigests();

    expect(rest).toEqual([]);
    expect(listed).toEqual({
      weekId: LAST_WEEK, weekStart: '2026-03-09', weekEnd: '2026-03-15', totalTasks: 4, successRate: 75, generatedAt: null,
    });
    expect(existsSync(join(DIGESTS_DIR, `${LAST_WEEK}.json`))).toBe(false);
    expect((await digestService.getWeeklyDigest(LAST_WEEK)).summary).toMatchObject({ totalTasks: 4, successRate: 75 });
  });

  it.each(['2026-W99', '2026-W00', '2025-W53', '2026-W13'])('has no digest for %s and writes none', async (weekId) => {
    expect(await digestService.getWeeklyDigest(weekId)).toBeNull();
    expect(await digestService.generateWeeklyDigest(weekId)).toBeNull();
    expect(existsSync(join(DIGESTS_DIR, `${weekId}.json`))).toBe(false);
  });

  it('leaves a digest once saved for a week that does not exist out of the list', async () => {
    writeDigest('2026-W99', storedDigest('2026-W99', { totalTasks: 3, successRate: 100, totalWorkTimeMs: 1 }));

    expect((await digestService.listWeeklyDigests()).map(d => d.weekId)).toEqual([THIS_WEEK]);
  });
});

describe('the week follows the user\'s timezone (#26027)', () => {
  const run = (id, completedAt) => agent(id, { completedAt });
  const runsInWeek = async (weekId, timezone, runs) => {
    mock.timezone = timezone;
    onDates(runs);
    const digest = await digestService.generateWeeklyDigest(weekId);
    return digest.accomplishments.map(a => a.id).sort();
  };

  // W11 is Mon 2026-03-09 to Sun 2026-03-15. Los Angeles moved its clocks on Sun
  // 2026-03-08, so W10 ends at 07:00Z and starts at 08:00Z.
  it.each([
    ['west of UTC', 'America/Los_Angeles', '2026-W11', '2026-03-09T07:00:00.000Z', '2026-03-16T06:59:59.000Z'],
    ['east of UTC', 'Asia/Tokyo', '2026-W11', '2026-03-08T15:00:00.000Z', '2026-03-15T14:59:59.000Z'],
    ['across a clock change', 'America/Los_Angeles', '2026-W10', '2026-03-02T08:00:00.000Z', '2026-03-09T06:59:59.000Z'],
  ])('counts Monday midnight to Sunday midnight %s', async (_label, timezone, weekId, first, last) => {
    const before = new Date(Date.parse(first) - 1000).toISOString();
    const after = new Date(Date.parse(last) + 1000).toISOString();

    expect(await runsInWeek(weekId, timezone, [
      run('before', before), run('first', first), run('last', last), run('after', after),
    ])).toEqual(['first', 'last']);
  });

  it('keeps Sunday evening in the week that is ending, in the digest and the live progress alike', async () => {
    // Sunday 20:00 in Los Angeles is already Monday in UTC.
    vi.setSystemTime(new Date('2026-03-16T03:00:00.000Z'));
    mock.timezone = 'America/Los_Angeles';
    onDates([run('sunday-evening', '2026-03-16T02:00:00.000Z')]);

    const progress = await digestService.getCurrentWeekProgress();
    const digest = await digestService.getWeeklyDigest();

    expect(progress).toMatchObject({ weekId: '2026-W11', weekStart: '2026-03-09', daysRemaining: 1, daysPassed: 6 });
    expect(progress.current.totalTasks).toBe(1);
    expect(digest).toMatchObject({ weekId: '2026-W11', weekStart: '2026-03-09', weekEnd: '2026-03-15' });
    expect(digest.summary.totalTasks).toBe(1);
  });

  it('starts the week on Monday morning east of UTC, seven days long also when the clocks go back in it', async () => {
    // Monday 2026-10-19 00:30 in Berlin, whose clocks go back the next Sunday.
    vi.setSystemTime(new Date('2026-10-18T22:30:00.000Z'));
    mock.timezone = 'Europe/Berlin';

    expect(await digestService.getCurrentWeekProgress())
      .toMatchObject({ weekId: '2026-W43', weekStart: '2026-10-19', daysRemaining: 7, daysPassed: 0 });
  });

  it('reads the dates of a digest stored with UTC instants from its week id', async () => {
    writeDigest(LAST_WEEK, {
      ...storedDigest(LAST_WEEK, { totalTasks: 7, successRate: 100, totalWorkTimeMs: 2000 }),
      weekStart: '2026-03-09T00:00:00.000Z', weekEnd: '2026-03-15T00:00:00.000Z',
    });
    const dates = { weekStart: '2026-03-09', weekEnd: '2026-03-15' };

    expect(await digestService.getWeeklyDigest(LAST_WEEK)).toMatchObject(dates);
    expect((await digestService.listWeeklyDigests()).find(d => d.weekId === LAST_WEEK)).toMatchObject(dates);
  });
});
