import { describe, it, expect } from 'vitest';
import {
  computePostStreaks,
  computeUnifiedStreak,
  filterPostEvidenceHistory,
  filterPostEvidenceRecords,
  hasPostActivityOnDay,
  isCausalPostDate,
  isLapsedPostRecord,
  recordDayKey,
  withDerivedDayKeys,
  ymdShift,
} from './postStreak.js';

const rec = (date, score) => (score == null ? { date } : { date, score });

describe('computePostStreaks (shared helper)', () => {
  it('normalizes full-ISO record dates to the day prefix', () => {
    // Memory-practice entries store a full ISO timestamp, not YYYY-MM-DD.
    const r = computePostStreaks(
      [rec('2026-06-27T13:04:00.000Z'), rec('2026-06-28T09:00:00.000Z')],
      '2026-06-28'
    );
    expect(r.currentStreak).toBe(2);
    expect(r.lastDate).toBe('2026-06-28');
  });

  it('keys legacy instants to the user-local day while preserving bare day labels', () => {
    // The pair crosses UTC midnight: it is still July 17 in Los Angeles, but July 17 and 18
    // in Tokyo. The same local boundary must drive both the streak and active-days tile.
    const legacy = [
      rec('2026-07-17T09:00:00.000Z'),
      rec('2026-07-18T02:00:00.000Z'),
    ];

    const behindUtc = computePostStreaks(legacy, '2026-07-18', 'America/Los_Angeles');
    expect(behindUtc).toMatchObject({ currentStreak: 1, longestStreak: 1, lastDate: '2026-07-17' });

    const aheadOfUtc = computePostStreaks(legacy, '2026-07-18', 'Asia/Tokyo');
    expect(aheadOfUtc).toMatchObject({ currentStreak: 2, longestStreak: 2, lastDate: '2026-07-18' });

    const bareLabels = computePostStreaks(
      [rec('2026-07-17'), rec('2026-07-18')],
      '2026-07-18',
      'America/Los_Angeles'
    );
    expect(bareLabels).toMatchObject({ currentStreak: 2, longestStreak: 2, lastDate: '2026-07-18' });
  });

  it('honors the grace window (today not done, yesterday done)', () => {
    const r = computePostStreaks([rec('2026-06-26'), rec('2026-06-27')], '2026-06-28');
    expect(r.completedToday).toBe(false);
    expect(r.currentStreak).toBe(2);
  });

  it('a gap breaks the current streak but longest survives', () => {
    const r = computePostStreaks(
      [rec('2026-06-20'), rec('2026-06-21'), rec('2026-06-22'), rec('2026-06-28')],
      '2026-06-28'
    );
    expect(r.currentStreak).toBe(1);
    expect(r.longestStreak).toBe(3);
  });

  it('excludes future-dated records from longestStreak, lastDate, currentStreak, and todayScore', () => {
    const records = [
      rec('2026-06-20', 70),
      rec('2026-06-21', 82),
      // Longer consecutive run strictly after todayStr must not leak backward.
      rec('2026-06-23', 95),
      rec('2026-06-24', 96),
      rec('2026-06-25', 97),
      rec('2026-06-26', 98),
    ];
    expect(computePostStreaks(records, '2026-06-22')).toEqual({
      completedToday: false,
      currentStreak: 2,
      longestStreak: 2,
      lastDate: '2026-06-21',
      todayScore: null,
    });
  });

  it('returns zeroed streaks and null dates when all records occur after todayStr', () => {
    const futureOnly = [rec('2026-06-29', 90), rec('2026-06-30', 95)];
    expect(computePostStreaks(futureOnly, '2026-06-28')).toEqual({
      completedToday: false,
      currentStreak: 0,
      longestStreak: 0,
      lastDate: null,
      todayScore: null,
    });
    expect(computePostStreaks(futureOnly, 'not-a-date')).toEqual({
      completedToday: false,
      currentStreak: 0,
      longestStreak: 0,
      lastDate: null,
      todayScore: null,
    });
  });
});

describe('isCausalPostDate', () => {
  it('accepts valid YYYY-MM-DD day keys on or before todayStr and rejects future or invalid values', () => {
    expect(isCausalPostDate('2026-06-27', '2026-06-28')).toBe(true);
    expect(isCausalPostDate('2026-06-28', '2026-06-28')).toBe(true);
    expect(isCausalPostDate('2026-06-29', '2026-06-28')).toBe(false);
    expect(isCausalPostDate('2026-02-30', '2026-06-28')).toBe(false);
    expect(isCausalPostDate('2026-06-28T00:00:00.000Z', '2026-06-28')).toBe(false);
    expect(isCausalPostDate(null, '2026-06-28')).toBe(false);
    expect(isCausalPostDate('', '2026-06-28')).toBe(false);
    expect(isCausalPostDate('2026-06-28', null)).toBe(false);
    expect(isCausalPostDate('2026-06-28', '2026-02-30')).toBe(false);
  });
});

describe('computeUnifiedStreak (sessions OR training-log activity)', () => {
  it('session-only days count', () => {
    const r = computeUnifiedStreak(
      [rec('2026-06-27', 80), rec('2026-06-28', 90)],
      [],
      '2026-06-28'
    );
    expect(r).toEqual({ current: 2, longest: 2, lastActiveDate: '2026-06-28', completedToday: true });
  });

  it('practice-only days count (no scored session)', () => {
    // A Morse/memory practice day with NO scored session still extends the streak.
    const r = computeUnifiedStreak(
      [],
      [{ date: '2026-06-27' }, { date: '2026-06-28' }],
      '2026-06-28'
    );
    expect(r.current).toBe(2);
    expect(r.longest).toBe(2);
    expect(r.completedToday).toBe(true);
  });

  it('mixes sessions and practice on the same and different days', () => {
    // 26th: practice only, 27th: session only, 28th: both → 3 consecutive days.
    const r = computeUnifiedStreak(
      [rec('2026-06-27', 70), rec('2026-06-28', 88)],
      [{ date: '2026-06-26' }, { date: '2026-06-28T10:00:00.000Z' }],
      '2026-06-28'
    );
    expect(r.current).toBe(3);
    expect(r.lastActiveDate).toBe('2026-06-28');
  });

  it('is DST-safe across a spring-forward boundary', () => {
    // US DST 2026 begins 2026-03-08; day arithmetic must not drop/duplicate a day.
    const days = ['2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09'];
    const r = computeUnifiedStreak(days.map(d => rec(d, 50)), [], '2026-03-09');
    expect(r.current).toBe(4);
    expect(r.longest).toBe(4);
    // ymdShift steps exactly one calendar day even across the transition.
    expect(ymdShift('2026-03-08', -1)).toBe('2026-03-07');
    expect(ymdShift('2026-03-08', 1)).toBe('2026-03-09');
  });

  it('empty activity yields a zero streak', () => {
    expect(computeUnifiedStreak([], [], '2026-06-28')).toEqual({
      current: 0, longest: 0, lastActiveDate: null, completedToday: false,
    });
  });

  it('re-derives day keys from record instants, not the stale stored `date` (#4168)', () => {
    // Written while the user lived in Los Angeles: 2026-07-17 22:00 PDT is
    // already 2026-07-18 in UTC. After the user moves the setting to UTC, the
    // frozen stored key would report a gap; the instant says otherwise.
    const sessions = [
      { date: '2026-07-16', startedAt: '2026-07-17T05:00:00.000Z', score: 80 },
      { date: '2026-07-17', startedAt: '2026-07-18T05:00:00.000Z', score: 90 },
    ];
    const training = [{ date: '2026-07-15', timestamp: '2026-07-16T05:00:00.000Z' }];

    const inUtc = computeUnifiedStreak(sessions, training, '2026-07-18', 'UTC');
    expect(inUtc).toEqual({ current: 3, longest: 3, lastActiveDate: '2026-07-18', completedToday: true });

    // Back in the original zone the same instants still key to the stored days.
    const inLa = computeUnifiedStreak(sessions, training, '2026-07-17', 'America/Los_Angeles');
    expect(inLa).toEqual({ current: 3, longest: 3, lastActiveDate: '2026-07-17', completedToday: true });
  });

  it('scores today off the re-derived day, not the stored one (#4168)', () => {
    const sessions = [{ date: '2026-07-17', startedAt: '2026-07-18T05:00:00.000Z', score: 91 }];
    expect(computePostStreaks(sessions, '2026-07-18', 'UTC')).toMatchObject({
      completedToday: true,
      todayScore: 91,
    });
  });
});

describe('recordDayKey / withDerivedDayKeys (#4168)', () => {
  it('prefers startedAt, then completedAt, then timestamp', () => {
    expect(recordDayKey({ date: '2000-01-01', startedAt: '2026-07-18T05:00:00.000Z', completedAt: '2026-07-19T05:00:00.000Z', timestamp: '2026-07-20T05:00:00.000Z' }, 'UTC')).toBe('2026-07-18');
    expect(recordDayKey({ date: '2000-01-01', completedAt: '2026-07-19T05:00:00.000Z', timestamp: '2026-07-20T05:00:00.000Z' }, 'UTC')).toBe('2026-07-19');
    expect(recordDayKey({ date: '2000-01-01', timestamp: '2026-07-20T05:00:00.000Z' }, 'UTC')).toBe('2026-07-20');
  });

  it('falls back to the stored date when no instant survives', () => {
    // Legacy records predate the timestamps — there is nothing to re-derive from,
    // so the authored day key stands rather than becoming null.
    expect(recordDayKey({ date: '2026-07-17' }, 'America/Los_Angeles')).toBe('2026-07-17');
    expect(recordDayKey({ date: '2026-07-17T22:00:00.000Z' }, 'Asia/Tokyo')).toBe('2026-07-18');
    expect(recordDayKey({ date: '2026-07-17', startedAt: 'not-a-date' }, 'UTC')).toBe('2026-07-17');
  });

  it('accepts an epoch-ms instant and rejects a non-record', () => {
    expect(recordDayKey({ timestamp: Date.UTC(2026, 6, 18, 5) }, 'UTC')).toBe('2026-07-18');
    expect(recordDayKey(null, 'UTC')).toBeNull();
    expect(recordDayKey({}, 'UTC')).toBeNull();
  });

  it('leaves the stored date alone without a timezone', () => {
    // No zone resolved ⇒ nothing to re-derive INTO. Absent must not collapse into
    // "UTC" and silently re-key a whole history.
    expect(recordDayKey({ date: '2026-07-17', startedAt: '2026-07-18T05:00:00.000Z' })).toBe('2026-07-17');
  });

  it('re-stamps a batch without mutating the inputs', () => {
    const records = [{ id: 'a', date: '2026-07-17', startedAt: '2026-07-18T05:00:00.000Z', score: 70 }];
    const derived = withDerivedDayKeys(records, 'UTC');
    expect(derived[0]).toEqual({ id: 'a', date: '2026-07-18', startedAt: '2026-07-18T05:00:00.000Z', score: 70 });
    expect(records[0].date).toBe('2026-07-17');
    expect(withDerivedDayKeys(null, 'UTC')).toEqual([]);
  });
});

describe('hasPostActivityOnDay', () => {
  it('returns true for scored sessions or training entries matching todayStr in timezone', () => {
    const eveningInLa = { date: '2026-07-18', timestamp: '2026-07-18T04:30:00.000Z' };
    expect(hasPostActivityOnDay([], [eveningInLa], '2026-07-17', 'America/Los_Angeles')).toBe(true);
    expect(hasPostActivityOnDay([], [eveningInLa], '2026-07-18', 'America/Los_Angeles')).toBe(false);
    expect(hasPostActivityOnDay([], [eveningInLa], '2026-07-18', 'UTC')).toBe(true);

    const session = { date: '2026-07-17', startedAt: '2026-07-18T05:00:00.000Z', score: 85 };
    expect(hasPostActivityOnDay([session], [], '2026-07-18', 'UTC')).toBe(true);
    expect(hasPostActivityOnDay([session], [], '2026-07-18', 'America/Los_Angeles')).toBe(false);
  });

  it('returns false on inactive days, empty inputs, or malformed records', () => {
    expect(hasPostActivityOnDay([], [], '2026-07-18', 'UTC')).toBe(false);
    expect(hasPostActivityOnDay(null, undefined, '2026-07-18', 'UTC')).toBe(false);
    expect(hasPostActivityOnDay([null, {}], [{}], '2026-07-18', 'UTC')).toBe(false);
    expect(hasPostActivityOnDay([{ date: '2026-07-18' }], [], '', 'UTC')).toBe(false);
  });

  it('ignores non-lapsed provably zero-evidence runs across streak and daily-activity helpers while preserving compact historical records', () => {
    const zeroEvidenceSession = {
      id: 'zero-on-time',
      date: '2026-07-18',
      startedAt: '2026-07-18T12:00:00.000Z',
      score: 0,
      tasks: [{
        module: 'mental-math',
        type: 'multiplication',
        score: 0,
        answeredCount: 0,
        questions: [{ prompt: '6 × 7', expected: 42, answered: null, correct: false, responseMs: 0 }],
      }],
    };
    expect(hasPostActivityOnDay([zeroEvidenceSession], [], '2026-07-18', 'UTC')).toBe(false);
    expect(computeUnifiedStreak([zeroEvidenceSession], [], '2026-07-18', 'UTC')).toEqual({
      current: 0,
      longest: 0,
      lastActiveDate: null,
      completedToday: false,
    });
    expect(computePostStreaks([zeroEvidenceSession], '2026-07-18', 'UTC')).toEqual({
      completedToday: false,
      currentStreak: 0,
      longestStreak: 0,
      lastDate: null,
      todayScore: null,
    });

    // Compact historical records (including score: 0 and tasks: []) remain active and preserve scores.
    const compactPrev = { date: '2026-07-17', score: 84, tasks: [] };
    const compactToday = { date: '2026-07-18', score: 0 };
    expect(hasPostActivityOnDay([compactToday], [], '2026-07-18', 'UTC')).toBe(true);
    expect(computeUnifiedStreak([compactPrev, compactToday], [], '2026-07-18', 'UTC')).toEqual({
      current: 2,
      longest: 2,
      lastActiveDate: '2026-07-18',
      completedToday: true,
    });
    expect(computePostStreaks([compactPrev, compactToday], '2026-07-18', 'UTC')).toEqual({
      completedToday: true,
      currentStreak: 2,
      longestStreak: 2,
      lastDate: '2026-07-18',
      todayScore: 0,
    });
  });
});

describe('filterPostEvidenceRecords / filterPostEvidenceHistory / isLapsedPostRecord', () => {
  it('excludes non-lapsed activityEvidence: false and lapsed records while keeping real and compact legacy records', () => {
    const validSession = { id: 'valid-s', date: '2026-07-18', activityEvidence: true, score: 88 };
    const zeroEvidenceSession = { id: 'empty-s', date: '2026-07-18', activityEvidence: false, score: 0 };
    const lapsedSession = { id: 'lapsed-s', date: '2026-07-18', status: 'lapsed', score: 0 };
    const legacySession = { id: 'legacy-s', date: '2026-07-17', score: 75 };

    const validTraining = { id: 'valid-t', date: '2026-07-18', activityEvidence: true, drillType: 'multiplication' };
    const zeroEvidenceTraining = { id: 'empty-t', date: '2026-07-18', activityEvidence: false, drillType: 'stroop' };
    const lapsedTraining = { id: 'lapsed-t', date: '2026-07-18', status: 'lapsed', drillType: 'stroop' };
    const legacyTraining = { id: 'legacy-t', date: '2026-07-17', drillType: 'morse-copy' };

    expect(isLapsedPostRecord(lapsedSession)).toBe(true);
    expect(isLapsedPostRecord(zeroEvidenceSession)).toBe(false);
    expect(isLapsedPostRecord(validSession)).toBe(false);

    expect(filterPostEvidenceRecords([validSession, zeroEvidenceSession, lapsedSession, legacySession])).toEqual([
      validSession,
      legacySession,
    ]);
    expect(filterPostEvidenceHistory({
      sessions: [validSession, zeroEvidenceSession, lapsedSession, legacySession],
      training: [validTraining, zeroEvidenceTraining, lapsedTraining, legacyTraining],
    })).toEqual({
      sessions: [validSession, legacySession],
      training: [validTraining, legacyTraining],
    });
  });
});
