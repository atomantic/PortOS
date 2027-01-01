import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  getPostSessions: vi.fn(),
  getAllTrainingEntries: vi.fn(),
  loadPostHistory: vi.fn(),
  readPostFunnel: vi.fn(),
  listCommissions: vi.fn(),
  getProjectsByIds: vi.fn(),
  getInstanceFeatureStatus: vi.fn(),
  getUserTimezone: vi.fn(),
  getOutputMetrics: vi.fn(),
  getMemoryItems: vi.fn(),
  getDueMemoryItems: vi.fn(),
  getRetentionReport: vi.fn(),
  getLearnMetrics: vi.fn(),
  getMorseDifficultySummary: vi.fn(),
  getPostConfig: vi.fn(),
}));

vi.mock('../meatspace/postSessionHistory.js', () => ({
  getPostSessions: mock.getPostSessions,
  loadPostHistory: mock.loadPostHistory,
}));
vi.mock('../postTrainingLogStore.js', () => ({
  getAllTrainingEntries: mock.getAllTrainingEntries,
}));
vi.mock('../meatspace/meatspacePostFunnel.js', () => ({
  readPostFunnel: mock.readPostFunnel,
}));
vi.mock('../creativeCommissions/store.js', () => ({
  listCommissions: mock.listCommissions,
}));
vi.mock('../creativeDirector/local.js', () => ({
  getProjectsByIds: mock.getProjectsByIds,
}));
vi.mock('../instanceFeatures.js', () => ({
  getInstanceFeatureStatus: mock.getInstanceFeatureStatus,
}));
vi.mock('../userTimezone.js', () => ({
  getUserTimezone: mock.getUserTimezone,
}));
vi.mock('./outputs.js', () => ({
  getOutputMetrics: mock.getOutputMetrics,
}));
vi.mock('../meatspace/meatspacePostMemory.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getMemoryItems: mock.getMemoryItems,
  getDueMemoryItems: mock.getDueMemoryItems,
}));
vi.mock('../meatspace/meatspacePostReview.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getRetentionReport: mock.getRetentionReport,
}));
vi.mock('../meatspace/meatspacePostLearn.js', () => ({
  getLearnMetrics: mock.getLearnMetrics,
}));
vi.mock('../meatspace/meatspacePostMorse.js', () => ({
  getMorseDifficultySummary: mock.getMorseDifficultySummary,
}));
vi.mock('../meatspace/postConfig.js', () => ({
  getPostConfig: mock.getPostConfig,
}));

import { getPortosMetricsReport } from './report.js';

const NOW = new Date('2026-08-30T12:00:00.000Z');
const TODAY = '2026-08-30';

const SAMPLE_SESSION = {
  id: 'session-1',
  date: TODAY,
  startedAt: '2026-08-30T10:00:00.000Z',
  durationMs: 600000,
  score: 84,
  tasks: [{ module: 'mental-math', type: 'multiplication', score: 84, accuracy: 0.9, avgResponseMs: 1200 }],
};

const SAMPLE_LEARN = {
  windowDays: 30,
  deckCount: 1,
  totalCards: 6,
  dueCount: 2,
  states: { new: 1, due: 1, scheduled: 3, learned: 1 },
  cardsAdded: 3,
  reviews: 5,
  recallPct: 80,
  cardsCheckedAt7Days: 2,
  cardsRetainedAt7Days: 2,
  deckTitle: 'Private Learn Deck',
};

const EXPECTED_NEW_MATERIAL = {
  status: 'ok',
  windowDays: 30,
  deckCount: 1,
  totalCards: 6,
  newCards: 1,
  dueCards: 2,
  learnedCards: 1,
  cardsAdded: 3,
  reviews: 5,
  recallPct: 80,
  cardsCheckedAt7Days: 2,
  cardsRetainedAt7Days: 2,
};

const DEFAULT_POST_CONFIG = {
  mentalMath: {
    enabled: true,
    drillTypes: {
      multiplication: { enabled: true },
      powers: { enabled: true },
      'applied-numeracy': { enabled: true },
    },
  },
  cognitive: {
    enabled: true,
    drillTypes: {
      'n-back': { enabled: true },
      'digit-span': { enabled: true },
      stroop: { enabled: true },
      'schulte-table': { enabled: true },
      'mental-rotation': { enabled: true },
      'task-switching': { enabled: false },
      'go-no-go': { enabled: false },
      flanker: { enabled: false },
    },
  },
  memory: { enabled: true },
  learn: { enabled: true },
  morse: { enabled: true },
};

describe('getPortosMetricsReport — sub-store isolation and strict history sharing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    mock.getInstanceFeatureStatus.mockResolvedValue('enabled');
    mock.getUserTimezone.mockResolvedValue('UTC');
    mock.getPostSessions.mockResolvedValue([SAMPLE_SESSION]);
    mock.getAllTrainingEntries.mockResolvedValue([]);
    mock.readPostFunnel.mockResolvedValue({ status: 'ok', surfaces: {} });
    mock.listCommissions.mockResolvedValue([]);
    mock.getProjectsByIds.mockResolvedValue([]);
    mock.getOutputMetrics.mockResolvedValue({ status: 'ok' });
    mock.getMemoryItems.mockResolvedValue([
      { id: 'mem-1', title: 'Private text', mastery: { overallPct: 70 } },
    ]);
    mock.getDueMemoryItems.mockResolvedValue([{ id: 'mem-1' }]);
    mock.getRetentionReport.mockResolvedValue({
      retentionPct: 67,
      reviewsTaken: 3,
      reviewsPassed: 2,
      trackedCount: 2,
      dueCount: 0,
      skills: [],
      stages: [
        { stage: 0, intervalDays: 7, tracked: 2, due: 0, reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 },
        { stage: 1, intervalDays: 30, tracked: 0, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
        { stage: 2, intervalDays: 90, tracked: 0, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      ],
      refresh: { reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
      unattributed: { reviewsTaken: 0, reviewsPassed: 0 },
    });
    mock.getLearnMetrics.mockResolvedValue(SAMPLE_LEARN);
    mock.getMorseDifficultySummary.mockResolvedValue({ level: 7, maxLevel: 41, levelSet: true });
    mock.getPostConfig.mockResolvedValue(DEFAULT_POST_CONFIG);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads sessions and training entries only once under strict mode and never leaks history', async () => {
    const report = await getPortosMetricsReport({ now: NOW });

    expect(mock.getPostSessions).toHaveBeenCalledTimes(1);
    expect(mock.getPostSessions).toHaveBeenCalledWith(undefined, undefined, { strict: true });
    expect(mock.getAllTrainingEntries).toHaveBeenCalledTimes(1);
    expect(mock.getAllTrainingEntries).toHaveBeenCalledWith({ strict: true });
    expect(mock.loadPostHistory).not.toHaveBeenCalled();

    expect(report.post.status).toBe('ok');
    expect(report.post.learning).toMatchObject({
      status: 'ok',
      minutesLast30: 10,
      memory: { status: 'ok', items: 1, due: 1, averageMasteryPct: 70 },
      skillRetention: { status: 'ok', reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 },
      skillRetentionPct: 67,
      newMaterial: EXPECTED_NEW_MATERIAL,
      recallHorizons: {
        skills: {
          status: 'ok',
          reviewsTaken: 3,
          reviewsPassed: 2,
          retentionPct: 67,
          refresh: { reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
          unattributed: { reviewsTaken: 0, reviewsPassed: 0 },
        },
        learn: {
          status: 'ok',
          windowDays: 30,
          totalCards: 6,
          dueCount: 2,
          states: { new: 1, due: 1, scheduled: 3, learned: 1 },
        },
      },
    });
    expect(report.daily).toHaveLength(30);
    expect(report.daily.at(-1)).toEqual({ date: TODAY, postActive: true, postScore: 84, postMinutes: 10 });
    expect(report).not.toHaveProperty('postHistory');
    expect(JSON.stringify(report)).not.toContain('Private text');
    expect(JSON.stringify(report)).not.toContain('Private Learn Deck');
  });

  it('degrades only memory when getMemoryItems rejects while keeping daily, domains, minutesLast30, and newMaterial intact', async () => {
    mock.getMemoryItems.mockRejectedValue(new Error('corrupt post-memory-items.json'));

    const report = await getPortosMetricsReport({ now: NOW });

    expect(report.post.learning.status).toBe('ok');
    expect(report.post.learning.memory).toEqual({ status: 'unavailable', reason: 'memory-items-read-failed' });
    expect(report.post.learning.minutesLast30).toBe(10);
    expect(report.post.learning.domains).toEqual([
      { domain: 'mental-math', recentScore: 84, priorScore: null, change: null, recentDays: 1 },
    ]);
    expect(report.post.learning.newMaterial).toEqual(EXPECTED_NEW_MATERIAL);
    expect(report.post.learning.skillRetention).toEqual({ status: 'ok', reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 });
    expect(report.post.learning.skillRetentionPct).toBe(67);
    expect(report.daily).toHaveLength(30);
    expect(report.daily.at(-1).postActive).toBe(true);
  });

  it('reads memory items and postConfig once without calling getDueMemoryItems', async () => {
    const report = await getPortosMetricsReport({ now: NOW });

    expect(mock.getMemoryItems).toHaveBeenCalledTimes(1);
    expect(mock.getDueMemoryItems).not.toHaveBeenCalled();
    expect(mock.getPostConfig).toHaveBeenCalledTimes(1);
    expect(report.post.learning.status).toBe('ok');
    expect(report.post.learning.memory).toMatchObject({ status: 'ok', items: 1, due: 1, averageMasteryPct: 70 });
  });

  it('excludes individually disabled memory items and emits disabled when all stored memory items are disabled', async () => {
    mock.getMemoryItems.mockResolvedValue([
      {
        id: 'mem-enabled',
        title: 'Secret Enabled Text',
        mastery: {
          overallPct: 80,
          recallChecks: [{ at: '2026-08-25T12:00:00.000Z', correct: 4, total: 5 }],
        },
        schedule: { nextReview: '2026-09-05T00:00:00.000Z' },
      },
      {
        id: 'mem-disabled',
        title: 'Secret Disabled Text',
        mastery: {
          overallPct: 10,
          recallChecks: [{ at: '2026-08-26T12:00:00.000Z', correct: 0, total: 5 }],
        },
        schedule: { nextReview: '2026-08-01T00:00:00.000Z' },
      },
    ]);
    mock.getPostConfig.mockResolvedValue({
      ...DEFAULT_POST_CONFIG,
      memory: { enabled: true, items: { 'mem-disabled': { enabled: false } } },
    });

    const partial = await getPortosMetricsReport({ now: NOW });
    expect(partial.post.learning.memory).toEqual({
      status: 'ok',
      items: 1,
      due: 0,
      averageMasteryPct: 80,
      delayedRecallPct: 80,
      delayedRecallReviews: 1,
    });
    expect(partial.post.learning.recallHorizons.memory).toEqual({
      status: 'ok',
      horizons: [
        { windowDays: 30, reviews: 1, recallPct: 80 },
        { windowDays: 90, reviews: 1, recallPct: 80 },
      ],
    });
    const partialJson = JSON.stringify(partial);
    expect(partialJson).not.toContain('Secret Enabled Text');
    expect(partialJson).not.toContain('Secret Disabled Text');
    expect(partialJson).not.toContain('mem-enabled');
    expect(partialJson).not.toContain('mem-disabled');

    // Disabling all stored items reports explicit disabled status.
    mock.getPostConfig.mockResolvedValue({
      ...DEFAULT_POST_CONFIG,
      memory: {
        enabled: true,
        items: {
          'mem-enabled': { enabled: false },
          'mem-disabled': { enabled: false },
        },
      },
    });
    const allDisabled = await getPortosMetricsReport({ now: NOW });
    expect(allDisabled.post.learning.memory).toEqual({ status: 'disabled' });
    expect(allDisabled.post.learning.recallHorizons.memory).toEqual({ status: 'disabled' });
  });

  it('produces deterministic memory due counts on backdated now runs and degrades mutated items with future checks', async () => {
    vi.setSystemTime(new Date('2026-12-27T12:00:00.000Z'));
    const backdatedNow = new Date('2026-08-30T12:00:00.000Z');
    mock.getMemoryItems.mockResolvedValueOnce([
      {
        id: 'mem-1',
        title: 'Private Text',
        mastery: {
          overallPct: 75,
          recallChecks: [
            { at: '2026-08-20T12:00:00.000Z', correct: 8, total: 10 },
          ],
        },
        // Not due at 2026-08-30, even though overdue at wall-clock 2026-12-27.
        schedule: { nextReview: '2026-09-05T00:00:00.000Z' },
      },
    ]);

    const cleanReport = await getPortosMetricsReport({ now: backdatedNow });
    expect(cleanReport.post.learning.memory).toEqual({
      status: 'ok',
      items: 1,
      due: 0,
      averageMasteryPct: 75,
      delayedRecallPct: 80,
      delayedRecallReviews: 1,
    });
    expect(cleanReport.post.learning.recallHorizons.memory).toEqual({
      status: 'ok',
      horizons: [
        { windowDays: 30, reviews: 1, recallPct: 80 },
        { windowDays: 90, reviews: 1, recallPct: 80 },
      ],
    });

    // When a post-cutoff recall check exists, live mastery/due state is unreconstructable
    // while causal recall horizons still summarize only checks on or before backdatedNow.
    mock.getMemoryItems.mockResolvedValueOnce([
      {
        id: 'mem-1',
        title: 'Private Text',
        mastery: {
          overallPct: 75,
          recallChecks: [
            { at: '2026-08-20T12:00:00.000Z', correct: 8, total: 10 },
            { at: '2026-09-10T12:00:00.000Z', correct: 0, total: 10 }, // after backdatedNow
          ],
        },
        schedule: { nextReview: '2026-09-05T00:00:00.000Z' },
      },
    ]);

    const mutatedReport = await getPortosMetricsReport({ now: backdatedNow });
    expect(mutatedReport.post.learning.memory).toEqual({
      status: 'unavailable',
      reason: 'post-cutoff-mutation',
      unreconstructableCount: 1,
    });
    expect(mutatedReport.post.learning.recallHorizons.memory).toEqual({
      status: 'ok',
      horizons: [
        { windowDays: 30, reviews: 1, recallPct: 80 },
        { windowDays: 90, reviews: 1, recallPct: 80 },
      ],
    });
  });

  it('degrades only skill retention when getRetentionReport rejects without failing post.learning or clearing daily', async () => {
    mock.getRetentionReport.mockRejectedValue(new Error('corrupt post-review-schedule.json'));

    const report = await getPortosMetricsReport({ now: NOW });

    expect(report.post.learning.status).toBe('ok');
    expect(report.post.learning.skillRetention).toEqual({ status: 'unavailable', reason: 'review-schedule-read-failed' });
    expect(report.post.learning.skillRetentionPct).toBeNull();
    expect(report.post.learning.memory).toMatchObject({ status: 'ok', items: 1, due: 1, averageMasteryPct: 70 });
    expect(report.post.learning.minutesLast30).toBe(10);
    expect(report.post.learning.domains).toHaveLength(1);
    expect(report.post.learning.newMaterial).toEqual(EXPECTED_NEW_MATERIAL);
    expect(report.daily).toHaveLength(30);
    expect(report.daily.at(-1).postActive).toBe(true);
  });

  it('marks default-disabled cognitive drills as disabled while enabled level-0 drills stay ok', async () => {
    const report = await getPortosMetricsReport({ now: NOW });

    expect(report.dailyStatus).toEqual({ status: 'ok' });
    expect(report.post.learning.difficulty.cognitive['task-switching']).toMatchObject({ status: 'disabled', level: 0 });
    expect(report.post.learning.difficulty.cognitive['go-no-go']).toMatchObject({ status: 'disabled', level: 0 });
    expect(report.post.learning.difficulty.cognitive.flanker).toMatchObject({ status: 'disabled', level: 0 });
    expect(report.post.learning.difficulty.cognitive['n-back']).toMatchObject({ status: 'ok', level: 0 });
    expect(report.post.learning.difficulty.morse).toEqual({ status: 'ok', level: 7, maxLevel: 41, levelSet: true });
  });

  it('degrades only difficulty.morse when getMorseDifficultySummary rejects without failing other metrics', async () => {
    mock.getMorseDifficultySummary.mockRejectedValue(new Error('corrupt post-morse-progress.json'));

    const report = await getPortosMetricsReport({ now: NOW });

    expect(report.post.learning.status).toBe('ok');
    expect(report.post.learning.difficulty.morse).toEqual({
      status: 'unavailable',
      reason: 'morse-progress-read-failed',
      level: null,
      maxLevel: null,
      levelSet: null,
    });
    expect(report.post.learning.difficulty.multiplication).toMatchObject({ status: 'ok', level: 0 });
    expect(report.post.learning.memory).toMatchObject({ status: 'ok', items: 1 });
    expect(report.daily).toHaveLength(30);
  });

  it('respects Practice Plan topic switches and per-drill progressive switches even with retained history', async () => {
    mock.getPostConfig.mockResolvedValue({
      ...DEFAULT_POST_CONFIG,
      topics: {
        cognitive: { enabled: false },
        memory: { enabled: false },
        learn: { enabled: false },
      },
      mentalMath: {
        enabled: true,
        drillTypes: {
          ...DEFAULT_POST_CONFIG.mentalMath.drillTypes,
          multiplication: { enabled: true, progressive: false },
        },
      },
    });

    const report = await getPortosMetricsReport({ now: NOW });

    expect(report.post.learning.difficulty.multiplication).toMatchObject({ status: 'disabled', level: 0 });
    expect(report.post.learning.difficulty.powers).toMatchObject({ status: 'ok', level: 0 });
    expect(report.post.learning.difficulty.cognitive['n-back']).toMatchObject({ status: 'disabled', level: 0 });
    expect(report.post.learning.memory).toEqual({ status: 'disabled' });
    expect(report.post.learning.newMaterial).toEqual({ status: 'disabled' });
    expect(report.post.learning.recallHorizons.memory).toEqual({ status: 'disabled' });
    expect(report.post.learning.recallHorizons.learn).toEqual({ status: 'disabled' });
  });

  it('treats an unreadable post-config.json as an explicit degraded read without fabricating enabled states', async () => {
    mock.getPostConfig.mockRejectedValue(new Error('corrupt post-config.json'));

    const report = await getPortosMetricsReport({ now: NOW });

    expect(mock.getPostConfig).toHaveBeenCalledTimes(1);
    expect(mock.readPostFunnel).toHaveBeenCalledWith(TODAY, {
      activeDates: [TODAY],
      postConfig: { status: 'unavailable', reason: 'post-config-read-failed' },
    });
    expect(report.post.learning.status).toBe('ok');
    expect(report.post.learning.configStatus).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.difficulty.cognitive.flanker).toMatchObject({
      status: 'unavailable',
      reason: 'post-config-read-failed',
    });
    expect(report.post.learning.memory).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.newMaterial).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.recallHorizons.memory).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.recallHorizons.learn).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.skillRetention).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.skillRetentionPct).toBeNull();
    expect(report.post.learning.recallHorizons.skills).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.dailyStatus).toEqual({ status: 'ok' });
    expect(report.daily).toHaveLength(30);
  });

  it('marks skill retention disabled when both math and cognitive modules are off and preserves partial skillRetentionPct', async () => {
    mock.getPostConfig.mockResolvedValue({
      ...DEFAULT_POST_CONFIG,
      mentalMath: { enabled: false },
      cognitive: { enabled: false },
    });

    const disabledReport = await getPortosMetricsReport({ now: NOW });
    expect(disabledReport.post.learning.skillRetention).toEqual({ status: 'disabled' });
    expect(disabledReport.post.learning.skillRetentionPct).toBeNull();
    expect(disabledReport.post.learning.recallHorizons.skills).toEqual({ status: 'disabled' });

    mock.getPostConfig.mockResolvedValue(DEFAULT_POST_CONFIG);
    mock.getRetentionReport.mockResolvedValue({
      status: 'partial',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
      retentionPct: 67,
      reviewsTaken: 3,
      reviewsPassed: 2,
      trackedCount: 2,
      dueCount: 0,
      skills: [],
      stages: [
        { stage: 0, intervalDays: 7, tracked: 2, due: 0, reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 },
      ],
      refresh: { reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      unattributed: { reviewsTaken: 0, reviewsPassed: 0 },
    });

    const partialReport = await getPortosMetricsReport({ now: NOW });
    expect(partialReport.post.learning.skillRetention).toEqual({
      status: 'partial',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
      reviewsTaken: 3,
      reviewsPassed: 2,
      retentionPct: 67,
    });
    expect(partialReport.post.learning.skillRetentionPct).toBe(67);
    expect(partialReport.post.learning.recallHorizons.skills).toMatchObject({
      status: 'partial',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
      retentionPct: 67,
    });
  });

  it('propagates backdated now and timezone into all four windowed difficulty ladders without leaking future sessions', async () => {
    mock.getUserTimezone.mockResolvedValue('America/Los_Angeles');
    // Wall clock is months in the future; backdated `now` is 2026-08-29 23:55 PDT.
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));
    const backdatedNow = new Date('2026-08-30T06:55:00.000Z');
    const mulQuestions = Array.from({ length: 12 }, () => ({ prompt: '3 x 4', answered: 12, correct: true, responseMs: 1500 }));
    const powersQuestions = Array.from({ length: 12 }, () => ({ prompt: '2^3', answered: 8, correct: true, responseMs: 1500 }));
    const doublingTask = (level, steps) => ({
      module: 'mental-math',
      type: 'doubling-chain',
      config: { level, steps },
      score: 95,
      accuracy: 0.95,
      completion: 1,
      totalCount: 6,
    });
    const schulteTask = (level) => ({
      module: 'cognitive',
      type: 'schulte-table',
      config: { level },
      score: 95,
      accuracy: 0.95,
      completion: 1,
      avgResponseMs: 1800,
      totalCount: 16,
      questions: [{ prompt: '1', answered: 1, correct: true, responseMs: 1800 }],
    });
    const l0Tasks = [
      { module: 'mental-math', type: 'multiplication', config: { level: 0 }, score: 95, questions: mulQuestions },
      { module: 'mental-math', type: 'powers', config: { level: 0 }, score: 95, questions: powersQuestions },
      doublingTask(0, 6),
      doublingTask(0, 6),
      doublingTask(0, 6),
      schulteTask(0),
      schulteTask(0),
      schulteTask(0),
    ];

    // In-window relative to 2026-08-29 PDT (would age out under Dec 20 wall clock).
    mock.getPostSessions.mockResolvedValue([
      {
        id: 'in-window',
        date: '2026-08-20',
        startedAt: '2026-08-20T18:00:00.000Z',
        durationMs: 600000,
        score: 95,
        tasks: l0Tasks,
      },
    ]);

    const inWindowReport = await getPortosMetricsReport({ now: backdatedNow });

    expect(inWindowReport.today).toBe('2026-08-29');
    expect(inWindowReport.post.learning.difficulty.multiplication).toMatchObject({ status: 'ok', level: 1, floorLevel: 0 });
    expect(inWindowReport.post.learning.difficulty.powers).toMatchObject({ status: 'ok', level: 1, floorLevel: 0 });
    expect(inWindowReport.post.learning.difficulty.mathLadders['doubling-chain']).toMatchObject({ status: 'ok', level: 1, floorLevel: 0 });
    expect(inWindowReport.post.learning.difficulty.cognitive['schulte-table']).toMatchObject({ status: 'ok', level: 1, floorLevel: 0 });

    // Future relative to 2026-08-29 PDT: must not leak into windowed mastery buckets.
    mock.getPostSessions.mockResolvedValue([
      {
        id: 'future-session',
        date: '2026-08-30',
        startedAt: '2026-08-30T18:00:00.000Z',
        durationMs: 600000,
        score: 95,
        tasks: l0Tasks,
      },
    ]);

    const futureOnlyReport = await getPortosMetricsReport({ now: backdatedNow });

    expect(futureOnlyReport.post.learning.difficulty.multiplication).toMatchObject({ status: 'ok', level: 0, floorLevel: 0 });
    expect(futureOnlyReport.post.learning.difficulty.powers).toMatchObject({ status: 'ok', level: 0, floorLevel: 0 });
    expect(futureOnlyReport.post.learning.difficulty.mathLadders['doubling-chain']).toMatchObject({ status: 'ok', level: 0, floorLevel: 0 });
    expect(futureOnlyReport.post.learning.difficulty.cognitive['schulte-table']).toMatchObject({ status: 'ok', level: 0, floorLevel: 0 });
  });

  it('aligns daily active count with activeDaysLast30 for sub-30s training days and respects now across midnight', async () => {
    mock.getUserTimezone.mockResolvedValue('America/Los_Angeles');
    // System clock is already past UTC midnight (next day in UTC, still Aug 30 in LA),
    // while explicit `now` is Aug 29 23:55 local time in LA (2026-08-30T06:55:00Z).
    vi.setSystemTime(new Date('2026-08-31T08:00:00.000Z'));
    const midnightNow = new Date('2026-08-30T06:55:00.000Z'); // 2026-08-29 23:55 PDT
    mock.getPostSessions.mockResolvedValue([]);
    mock.getAllTrainingEntries.mockResolvedValue([
      {
        id: 't1',
        date: '2026-08-29',
        timestamp: '2026-08-30T06:50:00.000Z',
        module: 'memory',
        drillType: 'memory-spaced',
        questionCount: 2,
        correctCount: 2,
        score: 100,
        totalMs: 10000,
      },
    ]);

    const report = await getPortosMetricsReport({ now: midnightNow });

    expect(report.today).toBe('2026-08-29');
    expect(report.post.today).toBe('2026-08-29');
    expect(report.daily.at(-1).date).toBe('2026-08-29');
    expect(report.daily.at(-1).postActive).toBe(true);
    expect(report.daily.filter((day) => day.postActive)).toHaveLength(report.post.activeDaysLast30);
    expect(report.post.activeDaysLast30).toBe(1);
    expect(report.post.learning.drills).toEqual([
      { drill: 'memory-spaced', recentScore: 100, priorScore: null, change: null, recentDays: 1 },
    ]);
  });

  it('forwards the exact shared effectiveNow clock to all report components across midnight when now is omitted and uses explicit live-level flag for Morse', async () => {
    mock.getUserTimezone.mockResolvedValue('America/Los_Angeles');
    // Start just before local midnight: 2026-08-29 23:59:59 PDT (2026-08-30T06:59:59Z).
    const preMidnightStart = new Date('2026-08-30T06:59:59.000Z');
    const postMidnightTick = new Date('2026-08-30T07:00:05.000Z'); // 2026-08-30 00:00:05 PDT
    vi.setSystemTime(preMidnightStart);

    // Simulate the wall clock crossing local midnight while getProductEngagement reads sessions,
    // before getPostProgress runs.
    mock.getPostSessions.mockImplementation(async () => {
      vi.setSystemTime(postMidnightTick);
      return [
        {
          id: 'pre-midnight-session',
          date: '2026-08-29',
          startedAt: '2026-08-30T06:50:00.000Z',
          durationMs: 600000,
          score: 88,
          tasks: [{ module: 'mental-math', type: 'multiplication', score: 88, accuracy: 0.9, avgResponseMs: 1200 }],
        },
        {
          id: 'post-midnight-session',
          date: '2026-08-30',
          startedAt: '2026-08-30T07:00:01.000Z',
          durationMs: 1200000,
          score: 50,
          tasks: [{ module: 'mental-math', type: 'multiplication', score: 50, accuracy: 0.5, avgResponseMs: 2500 }],
        },
      ];
    });
    mock.getAllTrainingEntries.mockResolvedValue([]);

    // Default live call (now omitted): must share preMidnightStart across engagement, outputs,
    // and getPostProgress (plus all sub-stores), while passing useLiveLevel: true for Morse.
    const liveReport = await getPortosMetricsReport();

    expect(liveReport.today).toBe('2026-08-29');
    expect(liveReport.post.today).toBe('2026-08-29');
    expect(liveReport.daily.at(-1)).toEqual({
      date: '2026-08-29',
      postActive: true,
      postScore: 88,
      postMinutes: 10,
    });
    expect(liveReport.post.learning.minutesLast30).toBe(10);
    expect(liveReport.post.activeDaysLast30).toBe(1);
    expect(liveReport.daily.filter((day) => day.postActive)).toHaveLength(1);

    const forwardedNow = mock.getOutputMetrics.mock.calls[0][0].now;
    expect(forwardedNow).toBeInstanceOf(Date);
    expect(forwardedNow.getTime()).toBe(preMidnightStart.getTime());
    expect(mock.getRetentionReport).toHaveBeenCalledWith(forwardedNow, { postConfig: DEFAULT_POST_CONFIG });
    expect(mock.getLearnMetrics).toHaveBeenCalledWith(forwardedNow);
    expect(mock.getMorseDifficultySummary).toHaveBeenCalledWith(forwardedNow, { useLiveLevel: true });

    // Explicit `now` call: forwards exact explicit `now` to all components and sets useLiveLevel: false
    // so historical Morse unlock on untracked legacy stores remains unavailable.
    vi.clearAllMocks();
    mock.getUserTimezone.mockResolvedValue('America/Los_Angeles');
    mock.getInstanceFeatureStatus.mockResolvedValue('enabled');
    mock.getPostSessions.mockResolvedValue([SAMPLE_SESSION]);
    mock.getAllTrainingEntries.mockResolvedValue([]);
    mock.readPostFunnel.mockResolvedValue({ status: 'ok', surfaces: {} });
    mock.listCommissions.mockResolvedValue([]);
    mock.getProjectsByIds.mockResolvedValue([]);
    mock.getOutputMetrics.mockResolvedValue({ status: 'ok' });
    mock.getMemoryItems.mockResolvedValue([]);
    mock.getRetentionReport.mockResolvedValue({
      retentionPct: null,
      reviewsTaken: 0,
      reviewsPassed: 0,
      trackedCount: 0,
      dueCount: 0,
      skills: [],
      stages: [],
      refresh: { reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      unattributed: { reviewsTaken: 0, reviewsPassed: 0 },
    });
    mock.getLearnMetrics.mockResolvedValue(SAMPLE_LEARN);
    mock.getPostConfig.mockResolvedValue(DEFAULT_POST_CONFIG);
    mock.getMorseDifficultySummary.mockResolvedValue({
      status: 'unavailable',
      reason: 'untracked-koch-level-history',
      level: null,
      maxLevel: 41,
      levelSet: null,
      lastPracticedLevel: 3,
    });

    const explicitCutoff = new Date('2026-08-10T12:00:00.000Z');
    const backdatedReport = await getPortosMetricsReport({ now: explicitCutoff });

    expect(mock.getOutputMetrics).toHaveBeenCalledWith({ now: explicitCutoff });
    expect(mock.getRetentionReport).toHaveBeenCalledWith(explicitCutoff, { postConfig: DEFAULT_POST_CONFIG });
    expect(mock.getLearnMetrics).toHaveBeenCalledWith(explicitCutoff);
    expect(mock.getMorseDifficultySummary).toHaveBeenCalledWith(explicitCutoff, { useLiveLevel: false });
    expect(backdatedReport.post.learning.difficulty.morse).toEqual({
      status: 'unavailable',
      reason: 'untracked-koch-level-history',
      level: null,
      maxLevel: 41,
      levelSet: null,
      lastPracticedLevel: 3,
    });
  });

  it('propagates corrupt settings as unavailable with settings-read-failed for post and dailyStatus', async () => {
    mock.getInstanceFeatureStatus.mockResolvedValue('unavailable');

    const report = await getPortosMetricsReport({ now: NOW });

    expect(report.post).toEqual({ status: 'unavailable', reason: 'settings-read-failed' });
    expect(report.dailyStatus).toEqual({ status: 'unavailable', reason: 'settings-read-failed' });
    expect(report.daily).toEqual([]);
    expect(mock.getPostSessions).not.toHaveBeenCalled();
    expect(mock.getPostConfig).not.toHaveBeenCalled();
  });

  it('does not forward unavailable postConfig to getRetentionReport and reports unavailable for skillRetention and benchmark', async () => {
    mock.getPostConfig.mockRejectedValue(new Error('corrupt post-config.json'));

    const report = await getPortosMetricsReport({ now: NOW });

    expect(mock.getRetentionReport).toHaveBeenCalledWith(NOW);
    expect(report.post.learning.benchmark).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.transfer).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.skillRetention).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.skillRetentionPct).toBeNull();
    expect(report.post.learning.recallHorizons.skills).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
  });
});
