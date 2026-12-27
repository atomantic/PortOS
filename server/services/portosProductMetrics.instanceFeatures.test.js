import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  getPostSessions: vi.fn(),
  getAllTrainingEntries: vi.fn(),
  listCommissions: vi.fn(),
  getProjectsByIds: vi.fn(),
  getInstanceFeatureStatus: vi.fn(),
  getUserTimezone: vi.fn(),
  todayInTimezone: vi.fn(),
}));

vi.mock('./meatspace/postSessionHistory.js', () => ({ getPostSessions: mock.getPostSessions }));
vi.mock('./postTrainingLogStore.js', () => ({ getAllTrainingEntries: mock.getAllTrainingEntries }));
vi.mock('./creativeCommissions/store.js', () => ({ listCommissions: mock.listCommissions }));
vi.mock('./creativeDirector/local.js', () => ({ getProjectsByIds: mock.getProjectsByIds }));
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
    mock.getAllTrainingEntries.mockResolvedValue([]);
  });

  it('skips POST reads and actions when POST is disabled on this instance', async () => {
    const result = await getProductEngagement({ now: new Date('2026-08-24T12:00:00.000Z') });

    expect(result.post).toEqual({ status: 'disabled', reason: 'instance-feature-disabled' });
    expect(toProductMetricsAggregate(result).post).toBeUndefined();
    expect(result.actions).toEqual([]);
    expect(mock.getPostSessions).not.toHaveBeenCalled();
    expect(mock.getAllTrainingEntries).not.toHaveBeenCalled();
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
});
