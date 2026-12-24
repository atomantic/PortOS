import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../postRunStore.js', () => ({
  listPostSessions: vi.fn(async () => []),
  listStoredTrainingEntries: vi.fn(async () => []),
  getStoredPostSession: vi.fn(),
}));
vi.mock('../userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));

import { listPostSessions, listStoredTrainingEntries } from '../postRunStore.js';
import { loadPostHistory } from './postSessionHistory.js';

describe('loadPostHistory', () => {
  beforeEach(() => vi.clearAllMocks());

  it('loads scored runs and attempts once each for a request snapshot', async () => {
    const history = await loadPostHistory();
    expect(history).toEqual({ sessions: [], training: [] });
    expect(listPostSessions).toHaveBeenCalledTimes(1);
    expect(listPostSessions).toHaveBeenCalledWith({ strict: false });
    expect(listStoredTrainingEntries).toHaveBeenCalledTimes(1);
    expect(listStoredTrainingEntries).toHaveBeenCalledWith({ strict: false });

    listPostSessions.mockResolvedValueOnce([{ id: 'example-run-1', startedAt: '2026-12-02T12:00:00.000Z' }]);
    const nextRequest = await loadPostHistory();
    expect(nextRequest.sessions).toHaveLength(1);
    expect(listPostSessions).toHaveBeenCalledTimes(2);
    expect(listStoredTrainingEntries).toHaveBeenCalledTimes(2);
  });

  it('forwards { strict: true } to both session and training stores', async () => {
    await loadPostHistory({ strict: true });
    expect(listPostSessions).toHaveBeenCalledWith({ strict: true });
    expect(listStoredTrainingEntries).toHaveBeenCalledWith({ strict: true });
  });
});
