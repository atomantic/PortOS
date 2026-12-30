import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../lib/fileUtils.js', () => ({
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  PATHS: { meatspace: '/tmp/test-meatspace' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  readJSONFile: vi.fn(),
  unreadableStoreError: (file) => Object.assign(new Error(`Unreadable JSON file: ${file}`), { code: 'UNREADABLE_STORE' }),
}));

// appendMorseRound / getMorseProgress derive the local day via userLocalToday →
// getSettings (issue #2681). Default-pin to UTC so the day-key is the UTC day
// regardless of the runner's system timezone (matching the UTC-today assertions
// below); the timezone-change tests below set settingsState.current themselves.
const settingsState = vi.hoisted(() => ({ current: { timezone: 'UTC' } }));
vi.mock('../settings.js', () => ({
  getSettings: () => Promise.resolve(settingsState.current),
}));

import { readJSONFile, atomicWrite } from '../../lib/fileUtils.js';
import {
  appendMorseRound,
  getMorseDifficultySummary,
  getMorseProgress,
  setKochLevel,
  DEFAULT_KOCH_LEVEL,
  MAX_KOCH_LEVEL,
} from './meatspacePostMorse.js';

const EMPTY = () => ({ kochLevel: null, settings: null, rounds: [] });
const today = () => new Date().toISOString().split('T')[0];

beforeEach(() => {
  vi.clearAllMocks();
  readJSONFile.mockResolvedValue(EMPTY());
});

describe('appendMorseRound', () => {
  it('recomputes accuracy from items and stamps id/date/mode', async () => {
    const round = await appendMorseRound({
      mode: 'copy',
      kochLevel: 5,
      wpm: 18,
      farnsworthWpm: 12,
      items: [
        { sent: 'K', guessed: 'K', correct: true, responseMs: 300 },
        { sent: 'M', guessed: 'R', correct: false, responseMs: 500 },
      ],
    });

    expect(round.accuracy).toBe(50); // 1/2
    expect(round.mode).toBe('copy');
    expect(round.kochLevel).toBe(5);
    expect(round.id).toBeTruthy();
    expect(round.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(atomicWrite).toHaveBeenCalledOnce();
    const saved = atomicWrite.mock.calls[0][1];
    expect(saved.rounds).toHaveLength(1);
  });

  it('normalizes a null/absent guess to an empty-string miss', async () => {
    const round = await appendMorseRound({
      mode: 'send',
      items: [{ sent: 'S', guessed: null, correct: false }],
    });
    expect(round.items[0].guessed).toBe('');
    expect(round.accuracy).toBe(0);
  });

  it('counts an empty-sent insertion against round accuracy', async () => {
    // K→KM flattens to [{K,K},{'',M}] — the insertion drops accuracy to 50%.
    const round = await appendMorseRound({
      mode: 'copy',
      items: [
        { sent: 'K', guessed: 'K', correct: true },
        { sent: '', guessed: 'M', correct: false },
      ],
    });
    expect(round.accuracy).toBe(50);
  });

  it('keeps bounded adaptive sampler metadata with the round', async () => {
    const round = await appendMorseRound({
      mode: 'copy',
      samplerVersion: 'adaptive-v1',
      materialMode: 'words',
      targetedChars: ['m', 'M', 'R'],
      items: [{ sent: 'M', guessed: 'R', correct: false }],
    });
    expect(round).toMatchObject({ samplerVersion: 'adaptive-v1', materialMode: 'words', targetedChars: ['M', 'R'] });
  });

  it('appends to existing rounds', async () => {
    readJSONFile.mockResolvedValue({ kochLevel: 3, settings: null, rounds: [{ id: 'old' }] });
    await appendMorseRound({ mode: 'copy', items: [{ sent: 'K', guessed: 'K', correct: true }] });
    const saved = atomicWrite.mock.calls[0][1];
    expect(saved.rounds).toHaveLength(2);
    expect(saved.rounds[0].id).toBe('old');
  });
});

describe('serialized writes (no lost update between round POST and level PUT)', () => {
  it('a concurrent round append and level change both persist', async () => {
    // Back the mocked file with a real in-memory store so a lost read-modify-
    // write would actually drop one of the two mutations.
    let store = { kochLevel: null, settings: null, rounds: [] };
    readJSONFile.mockImplementation(async () => JSON.parse(JSON.stringify(store)));
    atomicWrite.mockImplementation(async (_path, data) => { store = JSON.parse(JSON.stringify(data)); });

    // These are exactly the two writes the client fires at once when a round
    // advances the Koch level. Serialized, both must land.
    await Promise.all([
      appendMorseRound({ mode: 'copy', items: [{ sent: 'K', guessed: 'K', correct: true }] }),
      setKochLevel({ kochLevel: 7 }),
    ]);

    expect(store.rounds).toHaveLength(1); // the finished round survived
    expect(store.kochLevel).toBe(7);      // the level advance survived
  });
});

describe('setKochLevel', () => {
  it('sets the level explicitly (advance/reset)', async () => {
    const res = await setKochLevel({ kochLevel: 7 });
    expect(res.kochLevel).toBe(7);
    expect(res.kochLevelSet).toBe(true);
    expect(res.adopted).toBe(false);
    expect(atomicWrite.mock.calls[0][1].kochLevel).toBe(7);
  });

  it('clamps out-of-range levels', async () => {
    expect((await setKochLevel({ kochLevel: 999 })).kochLevel).toBe(MAX_KOCH_LEVEL);
    vi.clearAllMocks();
    readJSONFile.mockResolvedValue(EMPTY());
    expect((await setKochLevel({ kochLevel: 0 })).kochLevel).toBe(1);
  });

  it('adopts a level only when the server has none (adopt-once)', async () => {
    // Server unset → adopt applies.
    const first = await setKochLevel({ kochLevel: 9, adopt: true });
    expect(first.kochLevel).toBe(9);
    expect(first.adopted).toBe(true);
  });

  it('does NOT overwrite an existing server level on adopt', async () => {
    readJSONFile.mockResolvedValue({ kochLevel: 12, settings: null, rounds: [] });
    const res = await setKochLevel({ kochLevel: 4, adopt: true });
    expect(res.kochLevel).toBe(12); // kept the server's authoritative level
    expect(res.adopted).toBe(false);
  });

  it('merges settings when provided', async () => {
    const res = await setKochLevel({ kochLevel: 5, settings: { wpm: 20, toneHz: 650 } });
    expect(res.settings).toMatchObject({ wpm: 20, toneHz: 650 });
  });
});

describe('getMorseProgress', () => {
  it('reports the resolved default level and unset sentinel on a fresh install', async () => {
    const p = await getMorseProgress(30);
    expect(p.kochLevel).toBe(DEFAULT_KOCH_LEVEL);
    expect(p.kochLevelSet).toBe(false);
    expect(p.totalRounds).toBe(0);
    expect(p.confusionPairs).toEqual([]);
    expect(p.charAccuracy).toEqual([]);
  });

  it('reports kochLevelSet:true once a level is stored', async () => {
    readJSONFile.mockResolvedValue({ kochLevel: 8, settings: null, rounds: [] });
    const p = await getMorseProgress(30);
    expect(p.kochLevel).toBe(8);
    expect(p.kochLevelSet).toBe(true);
  });

  it('aggregates a confusion matrix and worst-first per-character accuracy', async () => {
    readJSONFile.mockResolvedValue({
      kochLevel: 5,
      settings: null,
      rounds: [
        {
          id: 'r1', date: today(), mode: 'copy',
          items: [
            { sent: 'K', guessed: 'K', correct: true },
            { sent: 'M', guessed: 'R', correct: false },
            { sent: 'M', guessed: 'R', correct: false },
            { sent: 'E', guessed: '', correct: false }, // a miss → '∅' bucket
          ],
        },
      ],
    });
    const p = await getMorseProgress(30);

    expect(p.confusionMatrix.M).toEqual({ R: 2 });
    expect(p.confusionMatrix.K).toEqual({ K: 1 });
    expect(p.confusionMatrix.E).toEqual({ '∅': 1 });

    // Worst-first: M (0%, 2 attempts) and E (0%, 1) before K (100%).
    expect(p.charAccuracy[0].char).toBe('M');
    expect(p.charAccuracy[0].accuracy).toBe(0);
    expect(p.charAccuracy[p.charAccuracy.length - 1].char).toBe('K');

    // Confusion pairs (sent !== guessed), worst-first by count.
    expect(p.confusionPairs[0]).toEqual({ sent: 'M', guessed: 'R', count: 2 });
  });

  it('compares targeted and coverage accuracy without changing legacy rounds', async () => {
    readJSONFile.mockResolvedValue({
      kochLevel: 5,
      settings: null,
      rounds: [{
        id: 'r1', date: today(), mode: 'copy', targetedChars: ['M'],
        items: [{ sent: 'M', guessed: 'R', correct: false }, { sent: 'K', guessed: 'K', correct: true }],
      }],
    });
    const p = await getMorseProgress(30);
    expect(p.practiceAccuracy.targeted).toEqual({ correct: 0, attempts: 1, accuracy: 0 });
    expect(p.practiceAccuracy.coverage).toEqual({ correct: 1, attempts: 1, accuracy: 100 });
  });

  it('excludes empty-sent insertions from the confusion matrix and mastery', async () => {
    readJSONFile.mockResolvedValue({
      kochLevel: 5,
      settings: null,
      rounds: [
        {
          id: 'r1', date: today(), mode: 'copy',
          items: [
            { sent: 'K', guessed: 'K', correct: true },
            { sent: '', guessed: 'M', correct: false }, // insertion — no sent
          ],
        },
      ],
    });
    const p = await getMorseProgress(30);
    // The insertion contributes no confusion cell and no character in mastery.
    expect(p.confusionMatrix['']).toBeUndefined();
    expect(p.charAccuracy.map((c) => c.char)).toEqual(['K']);
    expect(p.confusionPairs).toEqual([]);
  });

  it('builds a per-mode trend series with effective WPM', async () => {
    readJSONFile.mockResolvedValue({
      kochLevel: 5,
      settings: null,
      rounds: [
        { id: 'r1', date: today(), mode: 'copy', wpm: 18, farnsworthWpm: 12, accuracy: 80, items: [{ sent: 'K', guessed: 'K', correct: true }] },
        { id: 'r2', date: today(), mode: 'copy', wpm: 18, farnsworthWpm: 12, accuracy: 90, items: [{ sent: 'K', guessed: 'K', correct: true }] },
      ],
    });
    const p = await getMorseProgress(30);
    expect(p.series.copy).toHaveLength(2);
    expect(p.series.copy[0].effectiveWpm).toBe(12);
    expect(p.series.copy[1].accuracy).toBe(90);
  });

  it('filters rounds outside the day window', async () => {
    readJSONFile.mockResolvedValue({
      kochLevel: 5,
      settings: null,
      rounds: [
        { id: 'old', date: '2020-01-01', mode: 'copy', items: [{ sent: 'K', guessed: 'K', correct: true }] },
        { id: 'new', date: today(), mode: 'copy', items: [{ sent: 'M', guessed: 'M', correct: true }] },
      ],
    });
    const p = await getMorseProgress(7);
    expect(p.totalRounds).toBe(1);
    expect(p.confusionMatrix.M).toBeTruthy();
    expect(p.confusionMatrix.K).toBeUndefined();
  });

  it('re-derives round day keys from `timestamp` after a timezone change (issue #4168)', async () => {
    // Rounds appended while the user was in Los Angeles: `date` is the LA day,
    // `timestamp` is the true instant (late local evening = next UTC day). Only
    // the setting moves here — the stored rounds are byte-identical.
    const laRounds = [
      { id: 'r1', date: '2026-07-16', timestamp: '2026-07-17T05:30:00.000Z', mode: 'copy', wpm: 18, accuracy: 80, items: [{ sent: 'K', guessed: 'K', correct: true }] },
      { id: 'r2', date: '2026-07-17', timestamp: '2026-07-18T05:30:00.000Z', mode: 'copy', wpm: 18, accuracy: 90, items: [{ sent: 'M', guessed: 'M', correct: true }] },
    ];
    settingsState.current = { timezone: 'UTC' };
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T12:00:00Z'));
    try {
      readJSONFile.mockResolvedValue({ kochLevel: 5, settings: null, rounds: laRounds });
      // A 1-day UTC window cuts at 2026-07-17: both re-derived days survive, where
      // the frozen LA keys would have dropped the older round.
      const p = await getMorseProgress(1);
      expect(p.totalRounds).toBe(2);
      expect(p.series.copy.map((s) => s.date)).toEqual(['2026-07-17', '2026-07-18']);
      // The stored rounds are untouched — derivation is a read-time view.
      expect(laRounds.map((r) => r.date)).toEqual(['2026-07-16', '2026-07-17']);
    } finally {
      vi.useRealTimers();
      settingsState.current = { timezone: 'UTC' };
    }
  });
});

describe('corrupt progress file is never reset to an empty store', () => {
  it('rejects a scalar root instead of overwriting the progress file', async () => {
    readJSONFile.mockResolvedValue(42);
    await expect(setKochLevel({ kochLevel: 5 })).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('rejects a non-array rounds field instead of dropping the stored rounds', async () => {
    readJSONFile.mockResolvedValue({ kochLevel: 4, settings: null, rounds: { corrupt: true } });
    await expect(appendMorseRound({ mode: 'copy', items: [] })).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    expect(atomicWrite).not.toHaveBeenCalled();
  });
});

describe('getMorseDifficultySummary', () => {
  it('returns the default Koch level and levelSet:false on a fresh install without extra fields', async () => {
    const summary = await getMorseDifficultySummary();
    expect(summary).toEqual({
      level: DEFAULT_KOCH_LEVEL,
      maxLevel: MAX_KOCH_LEVEL,
      levelSet: false,
    });
    expect(readJSONFile).toHaveBeenCalledWith(
      expect.stringContaining('post-morse-progress.json'),
      { kochLevel: null, settings: null, rounds: [] },
      { allowArray: false, strict: true },
    );
  });

  it('returns the stored Koch level with levelSet:true and omits rounds/settings', async () => {
    readJSONFile.mockResolvedValue({
      kochLevel: 14,
      settings: { wpm: 20, farnsworthWpm: 15, toneHz: 650 },
      rounds: [{ id: 'r1', items: [{ sent: 'K', guessed: 'M', correct: false }] }],
    });
    const summary = await getMorseDifficultySummary();
    expect(summary).toEqual({ level: 14, maxLevel: MAX_KOCH_LEVEL, levelSet: true });
  });

  it('clamps out-of-range stored Koch levels', async () => {
    readJSONFile.mockResolvedValue({ kochLevel: 99, settings: null, rounds: [] });
    expect(await getMorseDifficultySummary()).toEqual({ level: MAX_KOCH_LEVEL, maxLevel: MAX_KOCH_LEVEL, levelSet: true });
  });

  it('throws on corrupt JSON or invalid root shape', async () => {
    readJSONFile.mockRejectedValueOnce(new SyntaxError('Unexpected token'));
    await expect(getMorseDifficultySummary()).rejects.toThrow('Unexpected token');

    readJSONFile.mockResolvedValueOnce(42);
    await expect(getMorseDifficultySummary()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
  });

  it('resolves causal Koch level from the latest round on or before now when later rounds exist', async () => {
    readJSONFile.mockResolvedValue({
      kochLevel: 6,
      settings: null,
      rounds: [
        { id: 'r1', timestamp: '2026-08-01T10:00:00.000Z', kochLevel: 3, items: [] },
        { id: 'r2', timestamp: '2026-08-08T10:00:00.000Z', kochLevel: 4, items: [] },
        { id: 'r3', timestamp: '2026-08-15T10:00:00.000Z', kochLevel: 5, items: [] },
      ],
    });

    // Before all recorded rounds -> DEFAULT_KOCH_LEVEL and levelSet: false.
    expect(await getMorseDifficultySummary(new Date('2026-07-31T23:59:59.000Z'))).toEqual({
      level: DEFAULT_KOCH_LEVEL,
      maxLevel: MAX_KOCH_LEVEL,
      levelSet: false,
    });

    // On or between rounds with later rounds present -> latest causal round's kochLevel.
    expect(await getMorseDifficultySummary(new Date('2026-08-01T10:00:00.000Z'))).toEqual({
      level: 3,
      maxLevel: MAX_KOCH_LEVEL,
      levelSet: true,
    });
    expect(await getMorseDifficultySummary(new Date('2026-08-10T12:00:00.000Z'))).toEqual({
      level: 4,
      maxLevel: MAX_KOCH_LEVEL,
      levelSet: true,
    });

    // When now is at or after all recorded rounds (no later rounds exist) -> preserves live data.kochLevel.
    expect(await getMorseDifficultySummary(new Date('2026-08-15T10:00:00.000Z'))).toEqual({
      level: 6,
      maxLevel: MAX_KOCH_LEVEL,
      levelSet: true,
    });
    expect(await getMorseDifficultySummary(new Date('2026-08-20T12:00:00.000Z'))).toEqual({
      level: 6,
      maxLevel: MAX_KOCH_LEVEL,
      levelSet: true,
    });
  });

  it('preserves live data.kochLevel when now is provided and no rounds exist yet', async () => {
    readJSONFile.mockResolvedValue({ kochLevel: 8, settings: null, rounds: [] });
    expect(await getMorseDifficultySummary(new Date('2026-08-10T12:00:00.000Z'))).toEqual({
      level: 8,
      maxLevel: MAX_KOCH_LEVEL,
      levelSet: true,
    });
  });

  it('reports unavailable when round history is capped at MAX_ROUNDS and now predates all retained rounds', async () => {
    const startMs = Date.parse('2026-08-01T00:00:00.000Z');
    const rounds = Array.from({ length: 2000 }, (_, i) => ({
      id: `r-${i}`,
      timestamp: new Date(startMs + i * 60_000).toISOString(),
      kochLevel: 5,
      items: [],
    }));
    readJSONFile.mockResolvedValue({ kochLevel: 6, settings: null, rounds });
    expect(await getMorseDifficultySummary(new Date('2026-07-01T00:00:00.000Z'))).toEqual({
      status: 'unavailable',
      reason: 'truncated-round-history',
      level: null,
      maxLevel: MAX_KOCH_LEVEL,
      levelSet: null,
    });
  });
});
