/** Unit tests for postRunDb SQL date pushdown, 1-day padding, and summary projection. */
import { describe, expect, it, vi } from 'vitest';
import {
  listScoredSessions,
  padPostSessionDateBound,
  projectPostSessionSummary,
} from './postRunDb.js';

describe('padPostSessionDateBound', () => {
  it('shifts valid YYYY-MM-DD dates across month, year, and leap-day boundaries', () => {
    expect(padPostSessionDateBound('2026-07-18', -1)).toBe('2026-07-17');
    expect(padPostSessionDateBound('2026-07-18', 1)).toBe('2026-07-19');
    expect(padPostSessionDateBound('2026-01-01', -1)).toBe('2025-12-31');
    expect(padPostSessionDateBound('2024-03-01', -1)).toBe('2024-02-29');
  });

  it('returns null for invalid, non-calendar, or non-YMD date strings', () => {
    expect(padPostSessionDateBound('2026-02-31', -1)).toBeNull();
    expect(padPostSessionDateBound('2026-07-18T12:00:00Z', -1)).toBeNull();
    expect(padPostSessionDateBound('not-a-date', 1)).toBeNull();
    expect(padPostSessionDateBound('', 1)).toBeNull();
    expect(padPostSessionDateBound(undefined, 1)).toBeNull();
  });
});

describe('projectPostSessionSummary', () => {
  it('projects summary fields and compact task stubs while omitting bulky blobs', () => {
    const full = {
      id: 'sess-1',
      date: '2026-07-18',
      startedAt: '2026-07-18T10:00:00.000Z',
      completedAt: '2026-07-18T10:05:00.000Z',
      durationMs: 300000,
      actualDurationMs: 310000,
      cadence: 'daily',
      modules: ['mental-math', 'llm-drills'],
      score: 84,
      tags: { mood: 'sharp' },
      plan: { mode: 'quick' },
      tasks: [
        {
          module: 'mental-math',
          type: 'multiplication',
          totalMs: 120000,
          score: 90,
          questions: [{ prompt: '7 x 8', expected: 56, answered: 56, correct: true }],
        },
        {
          module: 'llm-drills',
          type: 'word-association',
          totalMs: 0,
          score: 78,
          responses: [{ prompt: 'cloud', response: 'rain' }],
          drillData: { seed: 123 },
          evaluation: { overallScore: 78, scores: [{ score: 78, feedback: 'good' }] },
        },
      ],
    };

    const projected = projectPostSessionSummary(full);
    expect(projected).toEqual({
      id: 'sess-1',
      date: '2026-07-18',
      startedAt: '2026-07-18T10:00:00.000Z',
      completedAt: '2026-07-18T10:05:00.000Z',
      durationMs: 300000,
      modules: ['mental-math', 'llm-drills'],
      score: 84,
      tasks: [
        { type: 'multiplication', totalMs: 120000 },
        { type: 'word-association', totalMs: 0 },
      ],
    });
    expect('status' in projected).toBe(false);
    expect('tags' in projected).toBe(false);
    expect('questions' in projected.tasks[0]).toBe(false);
    expect('responses' in projected.tasks[1]).toBe(false);
    expect('drillData' in projected.tasks[1]).toBe(false);
    expect('evaluation' in projected.tasks[1]).toBe(false);
  });

  it('preserves status when present, zero scores, and empty/missing tasks', () => {
    expect(projectPostSessionSummary({
      id: 'sess-lapsed',
      date: '2026-07-18',
      startedAt: '2026-07-18T10:00:00.000Z',
      durationMs: 0,
      modules: [],
      score: 0,
      status: 'lapsed',
    })).toEqual({
      id: 'sess-lapsed',
      date: '2026-07-18',
      startedAt: '2026-07-18T10:00:00.000Z',
      durationMs: 0,
      modules: [],
      score: 0,
      status: 'lapsed',
      tasks: [],
    });
  });
});

describe('listScoredSessions SQL pushdown and projection', () => {
  it('keeps the unbounded full SELECT when no options are provided', async () => {
    const db = { query: vi.fn(async () => ({ rows: [{ data: { id: 's1' } }] })) };
    const rows = await listScoredSessions(db);
    expect(rows).toEqual([{ id: 's1' }]);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query).toHaveBeenCalledWith(
      `SELECT data FROM post_runs WHERE mode = 'test' ORDER BY started_at, id`,
    );
  });

  it('pushes 1-day-padded local_day bounds to PostgreSQL', async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    await listScoredSessions(db, { from: '2026-07-01', to: '2026-07-31' });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toBe(
      `SELECT data FROM post_runs WHERE mode = 'test' AND local_day >= $1::date AND local_day <= $2::date ORDER BY started_at, id`,
    );
    expect(params).toEqual(['2026-06-30', '2026-08-01']);
  });

  it('skips SQL date pushdown for invalid date strings instead of throwing', async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    await listScoredSessions(db, { from: '2026-02-31', to: 'garbage' });
    expect(db.query).toHaveBeenCalledWith(
      `SELECT data FROM post_runs WHERE mode = 'test' ORDER BY started_at, id`,
    );
  });

  it('projects lightweight JSONB summaries when summary=true', async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    await listScoredSessions(db, { from: '2026-07-10', summary: true });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toContain('jsonb_strip_nulls');
    expect(sql).toContain('jsonb_build_object');
    expect(sql).toContain('jsonb_array_elements');
    expect(sql).toContain(`WHERE mode = 'test' AND local_day >= $1::date`);
    expect(sql).toContain('ORDER BY started_at, id');
    expect(params).toEqual(['2026-07-09']);
  });
});
