/** Verifies submitPostSession performs a targeted single-row lookup instead of loading all sessions. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storeMocks = vi.hoisted(() => ({
  getStoredPostSession: vi.fn(),
  listPostSessions: vi.fn(),
  saveStoredPostSession: vi.fn(),
}));

vi.mock('../postRunStore.js', () => ({
  getStoredPostSession: storeMocks.getStoredPostSession,
  listPostSessions: storeMocks.listPostSessions,
  saveStoredPostSession: storeMocks.saveStoredPostSession,
}));
vi.mock('./postConfig.js', () => ({
  getPostConfig: vi.fn(async () => ({
    mentalMath: { drillTypes: { 'doubling-chain': { timeLimitSec: 120 } } },
    scoring: { weights: {} },
  })),
}));
vi.mock('../userTimezone.js', () => ({
  userLocalToday: vi.fn(async () => '2026-07-18'),
}));
vi.mock('./meatspacePostMemory.js', () => ({
  applySessionToMemoryItems: vi.fn(async () => {}),
  normalizeMemoryQuestionResults: vi.fn((q) => q),
}));
vi.mock('./meatspacePostLearn.js', () => ({
  applySessionToLearnCards: vi.fn(async () => {}),
  scoreLearnTasks: vi.fn(async (tasks) => tasks),
}));
vi.mock('./postProgress.js', () => ({
  syncReviewScheduleForSession: vi.fn(async () => {}),
}));

import { submitPostSession } from './postSessions.js';

const buildBody = (id) => ({
  ...(id ? { id } : {}),
  cadence: 'daily',
  modules: ['mental-math'],
  tasks: [{
    module: 'mental-math',
    type: 'doubling-chain',
    config: { startValue: 2, steps: 1 },
    questions: [{ prompt: '2 x 2', expected: 4, answered: 4, responseMs: 500 }],
    totalMs: 500,
  }],
  tags: {},
});

describe('submitPostSession targeted lookup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeMocks.getStoredPostSession.mockResolvedValue(null);
    storeMocks.saveStoredPostSession.mockImplementation(async (session) => ({ session, isNew: true }));
  });

  it('calls getStoredPostSession(id) and never listPostSessions when an id is provided', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const existing = {
      id,
      date: '2026-07-17',
      startedAt: '2026-07-17T23:55:00.000Z',
    };
    storeMocks.getStoredPostSession.mockResolvedValueOnce(existing);
    storeMocks.saveStoredPostSession.mockImplementationOnce(async (session) => ({ session, isNew: false }));

    const saved = await submitPostSession(buildBody(id));

    expect(storeMocks.getStoredPostSession).toHaveBeenCalledTimes(1);
    expect(storeMocks.getStoredPostSession).toHaveBeenCalledWith(id);
    expect(storeMocks.listPostSessions).not.toHaveBeenCalled();
    expect(saved.date).toBe('2026-07-17');
    expect(saved.startedAt).toBe('2026-07-17T23:55:00.000Z');
  });

  it('skips getStoredPostSession and listPostSessions when id is omitted', async () => {
    const saved = await submitPostSession(buildBody());

    expect(storeMocks.getStoredPostSession).not.toHaveBeenCalled();
    expect(storeMocks.listPostSessions).not.toHaveBeenCalled();
    expect(storeMocks.saveStoredPostSession).toHaveBeenCalledTimes(1);
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/i);
  });
});
