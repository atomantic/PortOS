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
    expect(listStoredTrainingEntries).toHaveBeenCalledTimes(1);
  });
});
