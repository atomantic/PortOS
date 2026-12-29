import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../postRunStore.js', () => ({
  listPostSessions: vi.fn(async () => []),
  listStoredTrainingEntries: vi.fn(async () => []),
  getStoredPostSession: vi.fn(),
}));
vi.mock('../userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));

import { listPostSessions, listStoredTrainingEntries } from '../postRunStore.js';
import { getUserTimezone } from '../userTimezone.js';
import { getPostSessions, loadPostHistory } from './postSessionHistory.js';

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

describe('getPostSessions summary and date pushdown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUserTimezone.mockResolvedValue('UTC');
  });

  it('forwards from, to, and summary: true to listPostSessions, re-derives dates, and skips LLM normalization', async () => {
    const boundarySession = {
      id: 'boundary-1',
      date: '2026-07-16',
      startedAt: '2026-07-17T03:00:00.000Z',
      completedAt: '2026-07-17T03:05:00.000Z',
      durationMs: 300000,
      modules: ['llm-drills'],
      score: 82,
      tasks: [{ type: 'word-association', totalMs: 300000 }],
    };
    const outOfRange = {
      id: 'out-1',
      date: '2026-07-18',
      startedAt: '2026-07-18T12:00:00.000Z',
      completedAt: '2026-07-18T12:05:00.000Z',
      durationMs: 300000,
      modules: ['mental-math'],
      score: 90,
      tasks: [{ type: 'multiplication', totalMs: 300000 }],
    };
    listPostSessions.mockResolvedValueOnce([boundarySession, outOfRange]);

    const sessions = await getPostSessions('2026-07-17', '2026-07-17', { summary: true });

    expect(listPostSessions).toHaveBeenCalledWith({
      strict: false,
      from: '2026-07-17',
      to: '2026-07-17',
      summary: true,
    });
    expect(sessions).toEqual([{
      ...boundarySession,
      date: '2026-07-17',
    }]);
  });

  it('forwards from/to without summary when summary is omitted and normalizes LLM evaluations', async () => {
    listPostSessions.mockResolvedValueOnce([{
      id: 'full-1',
      date: '2026-07-17',
      startedAt: '2026-07-17T12:00:00.000Z',
      score: 70,
      tasks: [{
        module: 'llm-drills',
        type: 'word-association',
        score: 70,
        evaluation: { overallScore: 70, scores: [{ score: 70 }], summary: 'ok' },
      }],
    }]);

    const [session] = await getPostSessions('2026-07-17', '2026-07-17');

    expect(listPostSessions).toHaveBeenCalledWith({
      strict: false,
      from: '2026-07-17',
      to: '2026-07-17',
    });
    expect(session.tasks[0].evaluation.provenance.scorer.kind).toBe('legacy');
  });
});
