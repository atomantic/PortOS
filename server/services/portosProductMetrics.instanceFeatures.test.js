import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  getPostSessions: vi.fn(),
  getPostConfig: vi.fn(),
  getAllTrainingEntries: vi.fn(),
  readPostFunnel: vi.fn(),
  listCommissions: vi.fn(),
  getProjectsByIds: vi.fn(),
  listCommissionSketchOutputs: vi.fn(),
  getInstanceFeatureStatus: vi.fn(),
  getUserTimezone: vi.fn(),
  todayInTimezone: vi.fn(),
}));

vi.mock('./meatspace/postSessionHistory.js', () => ({ getPostSessions: mock.getPostSessions }));
vi.mock('./meatspace/postConfig.js', () => ({ getPostConfig: mock.getPostConfig }));
vi.mock('./meatspace/meatspacePostFunnel.js', () => ({ readPostFunnel: mock.readPostFunnel }));
vi.mock('./postTrainingLogStore.js', () => ({ getAllTrainingEntries: mock.getAllTrainingEntries }));
vi.mock('./creativeCommissions/store.js', () => ({ listCommissions: mock.listCommissions }));
vi.mock('./creativeDirector/local.js', () => ({ getProjectsByIds: mock.getProjectsByIds }));
vi.mock('./creativeSketches/store.js', () => ({ listCommissionSketchOutputs: mock.listCommissionSketchOutputs }));
vi.mock('./instanceFeatures.js', () => ({ getInstanceFeatureStatus: mock.getInstanceFeatureStatus }));
vi.mock('../lib/timezone.js', () => ({
  todayInTimezone: mock.todayInTimezone,
}));
vi.mock('./userTimezone.js', () => ({
  getUserTimezone: mock.getUserTimezone,
}));

import { getProductEngagement, toProductMetricsAggregate } from './portosProductMetrics.js';

describe('getProductEngagement — instance feature participation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getInstanceFeatureStatus.mockResolvedValue('disabled');
    mock.getUserTimezone.mockResolvedValue('UTC');
    mock.todayInTimezone.mockReturnValue('2026-08-24');
    mock.listCommissions.mockResolvedValue([]);
    mock.getProjectsByIds.mockResolvedValue([]);
    mock.getPostSessions.mockResolvedValue([]);
    mock.getPostConfig.mockResolvedValue({});
    mock.getAllTrainingEntries.mockResolvedValue([]);
    mock.readPostFunnel.mockResolvedValue({ status: 'ok', last7Days: { shown: 0, started: 0, completed: 0 } });
  });

  it('skips POST reads and actions when POST is disabled on this instance', async () => {
    const result = await getProductEngagement({ now: new Date('2026-08-24T12:00:00.000Z') });

    expect(result.post).toEqual({ status: 'disabled', reason: 'instance-feature-disabled' });
    expect(toProductMetricsAggregate(result).post).toBeUndefined();
    expect(result.actions).toEqual([]);
    expect(mock.getPostSessions).not.toHaveBeenCalled();
    expect(mock.getAllTrainingEntries).not.toHaveBeenCalled();
  });

  it('reports commissions unavailable, not zero, when the ideas cannot be read', async () => {
    mock.listCommissions.mockResolvedValue([{ id: 'c1', runs: [{ id: 'r1', sketchIds: ['a'], ranAt: '2026-08-23T02:00:00.000Z' }] }]);
    mock.listCommissionSketchOutputs.mockRejectedValue(new Error('db down'));

    const result = await getProductEngagement({ now: new Date('2026-08-24T12:00:00.000Z') });

    expect(result.creativeCommissions).toEqual({ status: 'unavailable', reason: 'creative-read-failed' });
  });

  it('emits settings-read-failed instead of disabled when settings.json is corrupt', async () => {
    mock.getInstanceFeatureStatus.mockResolvedValue('unavailable');

    const result = await getProductEngagement({ now: new Date('2026-08-24T12:00:00.000Z') });

    expect(result.post).toEqual({ status: 'unavailable', reason: 'settings-read-failed' });
    expect(toProductMetricsAggregate(result).post).toEqual({ status: 'unavailable', reason: 'settings-read-failed' });
    expect(result.actions).toEqual([]);
    expect(mock.getPostSessions).not.toHaveBeenCalled();
    expect(mock.getAllTrainingEntries).not.toHaveBeenCalled();
  });

  it('emits timezone-read-failed instead of post-read-failed when getUserTimezone rejects', async () => {
    mock.getInstanceFeatureStatus.mockResolvedValue('enabled');
    mock.getUserTimezone.mockRejectedValue(new Error('settings unreadable'));

    const result = await getProductEngagement({ now: new Date('2026-08-24T12:00:00.000Z') });

    expect(result.post).toEqual({ status: 'unavailable', reason: 'timezone-read-failed' });
    expect(result.timezone).toBeNull();
    expect(result.today).toBeNull();
    expect(mock.getPostSessions).not.toHaveBeenCalled();
    expect(mock.getAllTrainingEntries).not.toHaveBeenCalled();
  });

  it('emits missing-local-day when timezone resolves but today cannot be derived', async () => {
    mock.getInstanceFeatureStatus.mockResolvedValue('enabled');
    mock.todayInTimezone.mockReturnValue(null);

    const result = await getProductEngagement({ now: new Date('2026-08-24T12:00:00.000Z') });

    expect(result.post).toEqual({ status: 'unavailable', reason: 'missing-local-day' });
    expect(mock.getPostSessions).not.toHaveBeenCalled();
    expect(mock.getAllTrainingEntries).not.toHaveBeenCalled();
  });

  it('emits post-read-failed when strict session store read rejects', async () => {
    mock.getInstanceFeatureStatus.mockResolvedValue('enabled');
    mock.getPostSessions.mockRejectedValue(new Error('corrupt sessions'));

    const result = await getProductEngagement({ now: new Date('2026-08-24T12:00:00.000Z') });

    expect(result.post).toEqual({ status: 'unavailable', reason: 'post-read-failed' });
    expect(mock.getPostSessions).toHaveBeenCalledWith(undefined, undefined, { strict: true });
    expect(mock.getAllTrainingEntries).toHaveBeenCalledWith({ strict: true });
  });

  it('keeps disabled distinct from timezone-read-failed when POST is disabled', async () => {
    mock.getInstanceFeatureStatus.mockResolvedValue('disabled');
    mock.getUserTimezone.mockRejectedValue(new Error('settings unreadable'));

    const result = await getProductEngagement({ now: new Date('2026-08-24T12:00:00.000Z') });

    expect(result.post).toEqual({ status: 'disabled', reason: 'instance-feature-disabled' });
  });

  it('excludes lapsed sessions and training from engagement and funnel activeDates while preserving raw postHistory', async () => {
    mock.getInstanceFeatureStatus.mockResolvedValue('enabled');
    mock.todayInTimezone.mockImplementation((_tz, date) => (date instanceof Date ? date.toISOString().slice(0, 10) : '2026-08-24'));
    const sessions = [
      { id: 'done-yesterday', date: '2026-08-23', startedAt: '2026-08-23T12:00:00.000Z', score: 88 },
      { id: 'lapsed-partial', date: '2026-08-24', startedAt: '2026-08-24T08:00:00.000Z', status: 'lapsed', score: 35 },
      {
        id: 'lapsed-zero-manual',
        date: '2026-08-24',
        startedAt: '2026-08-24T09:00:00.000Z',
        status: 'lapsed',
        score: 0,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 0, answeredCount: 0, questions: [] }],
      },
    ];
    const training = [
      { id: 'lapsed-training', date: '2026-08-24', timestamp: '2026-08-24T10:00:00.000Z', status: 'lapsed' },
    ];
    mock.getPostSessions.mockResolvedValue(sessions);
    mock.getAllTrainingEntries.mockResolvedValue(training);

    const result = await getProductEngagement({
      now: new Date('2026-08-24T12:00:00.000Z'),
      includePostHistory: true,
    });

    expect(mock.readPostFunnel).toHaveBeenCalledWith('2026-08-24', { activeDates: ['2026-08-23'], postConfig: {} });
    expect(result.post).toMatchObject({
      status: 'ok',
      completedToday: false,
      lastActiveDate: '2026-08-23',
      currentStreak: 1,
      activeDaysLast7: 1,
      scoredSessionsLast7: 1,
      trainingEntriesLast7: 0,
    });
    expect(result.actions.map((action) => action.id)).toContain('daily-post');
    // Raw history stays intact for inspection callers.
    expect(result.postHistory.sessions).toHaveLength(3);
    expect(result.postHistory.training).toHaveLength(1);
  });

  it('excludes future-dated records from engagement and funnel activeDates on backdated snapshots', async () => {
    mock.getInstanceFeatureStatus.mockResolvedValue('enabled');
    mock.todayInTimezone.mockImplementation((_tz, date) => (date instanceof Date ? date.toISOString().slice(0, 10) : '2026-08-24'));
    mock.getPostSessions.mockResolvedValue([
      { id: 'past-session', date: '2026-08-22', startedAt: '2026-08-22T12:00:00.000Z', score: 80 },
      { id: 'future-session', date: '2026-08-26', startedAt: '2026-08-26T12:00:00.000Z', score: 95 },
    ]);
    mock.getAllTrainingEntries.mockResolvedValue([
      { id: 'future-training', date: '2026-08-27', timestamp: '2026-08-27T10:00:00.000Z' },
    ]);

    const result = await getProductEngagement({
      now: new Date('2026-08-24T12:00:00.000Z'),
      includePostHistory: true,
    });

    expect(mock.readPostFunnel).toHaveBeenCalledWith('2026-08-24', { activeDates: ['2026-08-22'], postConfig: {} });
    expect(result.post).toMatchObject({
      status: 'ok',
      firstActiveDate: '2026-08-22',
      lastActiveDate: '2026-08-22',
      daysSinceActivity: 2,
      longestStreak: 1,
    });
    expect(result.postHistory.sessions).toHaveLength(2);
    expect(result.postHistory.training).toHaveLength(1);
  });

  it('fails closed on benchmarkDue without breaking POST metrics when getPostConfig rejects', async () => {
    mock.getInstanceFeatureStatus.mockResolvedValue('enabled');
    mock.getPostConfig.mockRejectedValue(new Error('config unreadable'));

    const result = await getProductEngagement({ now: new Date('2026-08-24T12:00:00.000Z') });

    expect(result.post).toMatchObject({
      status: 'ok',
      completedToday: false,
      benchmarkDue: false,
    });
    expect(result.actions[0]).toMatchObject({
      id: 'daily-post',
      benchmarkDue: false,
    });
    expect(result).not.toHaveProperty('postConfig');

    const withConfig = await getProductEngagement({
      now: new Date('2026-08-24T12:00:00.000Z'),
      includePostConfig: true,
    });
    expect(withConfig.postConfig).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(withConfig.post.benchmarkDue).toBe(false);
    expect(mock.readPostFunnel).toHaveBeenLastCalledWith('2026-08-24', {
      activeDates: [],
      postConfig: { status: 'unavailable', reason: 'post-config-read-failed' },
    });
  });
});
