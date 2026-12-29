/** Unit tests for postRunDb UTC instant bounds, legacy fallback, and summary projection. */
import { describe, expect, it, vi } from 'vitest';
import { withDerivedDayKeys } from '../lib/post/postStreak.js';
import {
  buildPostSessionDateBounds,
  listScoredSessions,
  projectPostSessionSummary,
} from './postRunDb.js';

describe('buildPostSessionDateBounds', () => {
  it('computes -14h/+36h UTC instant bounds and ±2-day legacy bounds across calendar boundaries', () => {
    expect(buildPostSessionDateBounds('2026-07-09', '2026-07-09')).toEqual({
      startedFromIso: '2026-07-08T10:00:00.000Z',
      startedToExclusiveIso: '2026-07-10T12:00:00.000Z',
      legacyFromDay: '2026-07-07',
      legacyToDay: '2026-07-11',
    });
    expect(buildPostSessionDateBounds('2026-01-01', '2024-02-29')).toEqual({
      startedFromIso: '2025-12-31T10:00:00.000Z',
      startedToExclusiveIso: '2024-03-01T12:00:00.000Z',
      legacyFromDay: '2025-12-30',
      legacyToDay: '2024-03-02',
    });
    expect(buildPostSessionDateBounds('2024-03-01', undefined)).toEqual({
      startedFromIso: '2024-02-29T10:00:00.000Z',
      startedToExclusiveIso: null,
      legacyFromDay: '2024-02-28',
      legacyToDay: null,
    });
  });

  it('returns null bounds for invalid, non-calendar, or non-YMD date strings', () => {
    for (const bad of ['2026-02-31', '2026-07-18T12:00:00Z', 'not-a-date', '', undefined]) {
      expect(buildPostSessionDateBounds(bad, bad)).toEqual({
        startedFromIso: null,
        startedToExclusiveIso: null,
        legacyFromDay: null,
        legacyToDay: null,
      });
    }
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

function makeMockPostRunsDb(rows) {
  return {
    query: vi.fn(async (sql, params = []) => {
      const hasStartFrom = sql.includes('started_at >=');
      const hasStartTo = sql.includes('started_at <');
      let idx = 0;
      const startedFrom = hasStartFrom ? Date.parse(params[idx++]) : null;
      const startedTo = hasStartTo ? Date.parse(params[idx++]) : null;
      const legacyFrom = hasStartFrom ? params[idx++] : null;
      const legacyTo = hasStartTo ? params[idx++] : null;
      const summary = sql.includes('jsonb_strip_nulls');

      const matched = rows.filter((row) => {
        if (row.mode !== 'test') return false;
        if (startedFrom == null && startedTo == null) return true;
        const startedMs = Date.parse(row.started_at);
        const matchesInstant = (startedFrom == null || startedMs >= startedFrom)
          && (startedTo == null || startedMs < startedTo);
        const matchesLegacy = row.legacy === true
          && (legacyFrom == null || row.local_day >= legacyFrom)
          && (legacyTo == null || row.local_day <= legacyTo);
        return matchesInstant || matchesLegacy;
      });
      return {
        rows: matched.map((row) => ({
          data: summary ? projectPostSessionSummary(row.data) : row.data,
        })),
      };
    }),
  };
}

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

  it('pushes conservative UTC started_at instant bounds with legacy local_day fallback', async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    await listScoredSessions(db, { from: '2026-07-01', to: '2026-07-31' });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toBe(
      `SELECT data FROM post_runs WHERE mode = 'test' AND ((started_at >= $1::timestamptz AND started_at < $2::timestamptz) OR (legacy = TRUE AND local_day >= $3::date AND local_day <= $4::date)) ORDER BY started_at, id`,
    );
    expect(params).toEqual([
      '2026-06-30T10:00:00.000Z',
      '2026-08-01T12:00:00.000Z',
      '2026-06-29',
      '2026-08-02',
    ]);
  });

  it('supports to-only bounds with instant upper bound and legacy fallback', async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    await listScoredSessions(db, { to: '2026-07-09' });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toBe(
      `SELECT data FROM post_runs WHERE mode = 'test' AND (started_at < $1::timestamptz OR (legacy = TRUE AND local_day <= $2::date)) ORDER BY started_at, id`,
    );
    expect(params).toEqual(['2026-07-10T12:00:00.000Z', '2026-07-11']);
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
    expect(sql).toContain(
      `WHERE mode = 'test' AND (started_at >= $1::timestamptz OR (legacy = TRUE AND local_day >= $2::date))`,
    );
    expect(sql).toContain('ORDER BY started_at, id');
    expect(params).toEqual(['2026-07-09T10:00:00.000Z', '2026-07-08']);
  });

  it('retains extreme timezone shifts (Kiritimati +14 <-> Pago Pago -11), midnight-start 24h completions, and legacy rows', async () => {
    const rows = [
      {
        // Recorded in Pacific/Kiritimati (+14): 2026-07-11 00:30 local -> stored local_day 2026-07-11.
        // Read in Pacific/Pago_Pago (-11): 2026-07-09 23:30 local -> derived date 2026-07-09.
        mode: 'test',
        local_day: '2026-07-11',
        started_at: '2026-07-10T10:30:00.000Z',
        legacy: false,
        data: {
          id: 'kiritimati-to-pago',
          date: '2026-07-11',
          startedAt: '2026-07-10T10:30:00.000Z',
          completedAt: '2026-07-10T10:35:00.000Z',
          score: 88,
          tasks: [],
        },
      },
      {
        // Reverse: recorded in Pacific/Pago_Pago (-11) -> stored local_day 2026-07-09;
        // read in Pacific/Kiritimati (+14) -> derived date 2026-07-11.
        mode: 'test',
        local_day: '2026-07-09',
        started_at: '2026-07-10T10:30:00.000Z',
        legacy: false,
        data: {
          id: 'pago-to-kiritimati',
          date: '2026-07-09',
          startedAt: '2026-07-10T10:30:00.000Z',
          completedAt: '2026-07-10T10:35:00.000Z',
          score: 85,
          tasks: [],
        },
      },
      {
        // Started at 2026-07-10T01:00:00Z, completed 23.5h later in Asia/Tokyo (+9) -> stored local_day 2026-07-11;
        // read in America/Los_Angeles (-7) -> derived date 2026-07-09.
        mode: 'test',
        local_day: '2026-07-11',
        started_at: '2026-07-10T01:00:00.000Z',
        legacy: false,
        data: {
          id: 'midnight-start-24h',
          date: '2026-07-11',
          startedAt: '2026-07-10T01:00:00.000Z',
          completedAt: '2026-07-11T00:30:00.000Z',
          score: 91,
          tasks: [],
        },
      },
      {
        // Migrated legacy record with only a bare authored date and migration-time started_at.
        mode: 'test',
        local_day: '2026-07-09',
        started_at: '2026-12-01T00:00:00.000Z',
        legacy: true,
        data: {
          id: 'legacy-authored-only',
          date: '2026-07-09',
          score: 77,
          tasks: [],
        },
      },
      {
        // Non-legacy row well outside the window must be pruned by SQL.
        mode: 'test',
        local_day: '2026-12-01',
        started_at: '2026-12-01T00:00:00.000Z',
        legacy: false,
        data: {
          id: 'far-future',
          date: '2026-12-01',
          startedAt: '2026-12-01T00:00:00.000Z',
          score: 50,
          tasks: [],
        },
      },
    ];
    const db = makeMockPostRunsDb(rows);

    // Querying 2026-07-09..2026-07-09 retains Kiritimati->Pago_Pago, midnight-start 24h, and legacy row.
    const july9Candidates = await listScoredSessions(db, { from: '2026-07-09', to: '2026-07-09', summary: true });
    expect(july9Candidates.map((s) => s.id)).toContain('kiritimati-to-pago');
    expect(july9Candidates.map((s) => s.id)).toContain('midnight-start-24h');
    expect(july9Candidates.map((s) => s.id)).toContain('legacy-authored-only');
    expect(july9Candidates.map((s) => s.id)).not.toContain('far-future');

    const derivedPago = withDerivedDayKeys(july9Candidates, 'Pacific/Pago_Pago')
      .filter((s) => s.date === '2026-07-09')
      .map((s) => s.id);
    expect(derivedPago).toContain('kiritimati-to-pago');
    expect(derivedPago).toContain('legacy-authored-only');

    const derivedLa = withDerivedDayKeys(july9Candidates, 'America/Los_Angeles')
      .filter((s) => s.date === '2026-07-09')
      .map((s) => s.id);
    expect(derivedLa).toContain('midnight-start-24h');

    // Reverse extreme timezone: querying 2026-07-11..2026-07-11 retains Pago_Pago->Kiritimati.
    const july11Candidates = await listScoredSessions(db, { from: '2026-07-11', to: '2026-07-11' });
    const derivedKiritimati = withDerivedDayKeys(july11Candidates, 'Pacific/Kiritimati')
      .filter((s) => s.date === '2026-07-11')
      .map((s) => s.id);
    expect(derivedKiritimati).toContain('pago-to-kiritimati');
  });
});
