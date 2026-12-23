import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  getPostSessions: vi.fn(),
  getAllTrainingEntries: vi.fn(),
  loadPostHistory: vi.fn(),
  readPostFunnel: vi.fn(),
  listCommissions: vi.fn(),
  getProjectsByIds: vi.fn(),
  isInstanceFeatureEnabled: vi.fn(),
  getUserTimezone: vi.fn(),
  getOutputMetrics: vi.fn(),
  getMemoryItems: vi.fn(),
  getDueMemoryItems: vi.fn(),
  getRetentionReport: vi.fn(),
  getLearnMetrics: vi.fn(),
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
  isInstanceFeatureEnabled: mock.isInstanceFeatureEnabled,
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
  cardsAdded: 3,
  reviews: 5,
  recallPct: 80,
  cardsCheckedAt7Days: 2,
  cardsRetainedAt7Days: 2,
};

describe('getPortosMetricsReport — sub-store isolation and strict history sharing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    mock.isInstanceFeatureEnabled.mockResolvedValue(true);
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
    mock.getRetentionReport.mockResolvedValue({ retentionPct: 88, trackedCount: 2, dueCount: 0, skills: [] });
    mock.getLearnMetrics.mockResolvedValue(SAMPLE_LEARN);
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
      skillRetention: { status: 'ok', retentionPct: 88 },
      skillRetentionPct: 88,
      newMaterial: { status: 'ok', ...SAMPLE_LEARN },
    });
    expect(report.daily).toHaveLength(30);
    expect(report.daily.at(-1)).toEqual({ date: TODAY, postActive: true, postScore: 84, postMinutes: 10 });
    expect(report).not.toHaveProperty('postHistory');
    expect(JSON.stringify(report)).not.toContain('Private text');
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
    expect(report.post.learning.newMaterial).toEqual({ status: 'ok', ...SAMPLE_LEARN });
    expect(report.post.learning.skillRetention).toEqual({ status: 'ok', retentionPct: 88 });
    expect(report.post.learning.skillRetentionPct).toBe(88);
    expect(report.daily).toHaveLength(30);
    expect(report.daily.at(-1).postActive).toBe(true);
  });

  it('degrades only memory when getDueMemoryItems rejects while keeping daily, domains, minutesLast30, and newMaterial intact', async () => {
    mock.getDueMemoryItems.mockRejectedValue(new Error('corrupt post-memory-items.json'));

    const report = await getPortosMetricsReport({ now: NOW });

    expect(report.post.learning.status).toBe('ok');
    expect(report.post.learning.memory).toEqual({ status: 'unavailable', reason: 'memory-items-read-failed' });
    expect(report.post.learning.minutesLast30).toBe(10);
    expect(report.post.learning.domains).toHaveLength(1);
    expect(report.post.learning.newMaterial).toEqual({ status: 'ok', ...SAMPLE_LEARN });
    expect(report.daily).toHaveLength(30);
    expect(report.daily.at(-1).postActive).toBe(true);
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
    expect(report.post.learning.newMaterial).toEqual({ status: 'ok', ...SAMPLE_LEARN });
    expect(report.daily).toHaveLength(30);
    expect(report.daily.at(-1).postActive).toBe(true);
  });
});
