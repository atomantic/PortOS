import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../lib/fileUtils.js', () => ({
sleep: vi.fn().mockResolvedValue(undefined),
tryReadFile: vi.fn().mockResolvedValue(null),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  // `data` is required because getTrainingStats now imports meatspacePost.js
  // (for the shared unified streak), which transitively loads the drill cache —
  // its module-load `join(PATHS.data, …)` needs a string.
  PATHS: { data: '/tmp/test-data', meatspace: '/tmp/test-meatspace' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  readJSONFile: vi.fn().mockResolvedValue({ entries: [] }),
}));

// submitTrainingEntry + getUnifiedActivityStreak + getTrainingStats (via
// meatspacePost.js) derive the local day through getUserTimezone → getSettings
// (issue #2681). Default-pin to UTC so the day boundary is the UTC day regardless
// of the runner's own system timezone; tz-specific tests set settingsState.current.
const settingsState = vi.hoisted(() => ({ current: { timezone: 'UTC' } }));
vi.mock('../settings.js', () => ({
  getSettings: () => Promise.resolve(settingsState.current),
}));

import { readJSONFile, atomicWrite } from '../../lib/fileUtils.js';
import {
  submitTrainingEntry,
  submitTrainingRun,
  getTrainingStats,
} from './meatspacePostTraining.js';
import { generateFlanker } from './meatspacePostCognitive.js';
import { createMemoryItem, generateMemoryDrill } from './meatspacePostMemory.js';
import { generateAppliedNumeracyDrill } from '../../lib/post/postAppliedNumeracy.js';
import { MATH_DRILL_TYPES, memoryItemCreateSchema, trainingRunSubmitSchema } from '../../lib/post/postValidation.js';

beforeEach(() => {
  vi.clearAllMocks();
  readJSONFile.mockResolvedValue({ entries: [] });
});

describe('submitTrainingEntry', () => {
  it('creates a training entry with correct fields', async () => {
    const entry = await submitTrainingEntry({
      module: 'mental-math',
      drillType: 'multiplication',
      questionCount: 10,
      correctCount: 7,
      totalMs: 45000,
    });

    expect(entry).toMatchObject({
      module: 'mental-math',
      drillType: 'multiplication',
      questionCount: 10,
      correctCount: 7,
      totalMs: 45000,
    });
    expect(entry.id).toBeTruthy();
    expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(entry.timestamp).toBeTruthy();
    expect(atomicWrite.mock.calls.filter(([path]) => String(path).includes('post-training-log'))).toHaveLength(1);
  });

  it('persists a per-question breakdown when supplied (issue #2114)', async () => {
    const questions = [
      { prompt: 'news___', response: 'paper', responseMs: 4200, score: 85, feedback: 'Nice.', correct: true },
      { items: ['firehouse'], responseMs: 5100, score: 40, feedback: 'Partial.', correct: false },
    ];

    const entry = await submitTrainingEntry({
      module: 'llm-drills',
      drillType: 'bridge-word',
      questionCount: 2,
      correctCount: 1,
      totalMs: 9300,
      questions,
    });

    expect(entry.questions).toEqual(questions);
    const savedData = atomicWrite.mock.calls[0][1];
    expect(savedData.entries[0].questions).toEqual(questions);
  });

  it('omits the questions field entirely when not supplied (back-compat)', async () => {
    const entry = await submitTrainingEntry({
      module: 'mental-math',
      drillType: 'multiplication',
      questionCount: 10,
      correctCount: 7,
      totalMs: 45000,
    });

    expect(entry).not.toHaveProperty('questions');
  });

  it('appends to existing entries', async () => {
    readJSONFile.mockResolvedValue({
      entries: [{ id: 'old', module: 'mental-math', drillType: 'powers' }]
    });

    await submitTrainingEntry({
      module: 'llm-drills',
      drillType: 'wit-comeback',
      questionCount: 5,
      correctCount: 3,
      totalMs: 30000,
    });

    const savedData = atomicWrite.mock.calls[0][1];
    expect(savedData.entries).toHaveLength(2);
    expect(savedData.entries[0].id).toBe('old');
    expect(savedData.entries[1].module).toBe('llm-drills');
  });

  it('uses a supplied entry id as a stable compatibility-run retry key', async () => {
    let stored = { entries: [] };
    readJSONFile.mockImplementation(async () => stored);
    atomicWrite.mockImplementation(async (path, value) => {
      if (String(path).includes('post-training-log')) stored = value;
    });
    const entry = {
      id: 'stable-entry', module: 'mental-math', drillType: 'multiplication',
      questionCount: 2, correctCount: 2, totalMs: 1000,
    };

    await submitTrainingEntry(entry);
    await submitTrainingEntry(entry);

    expect(stored.entries).toHaveLength(1);
    expect(stored.entries[0]).toMatchObject({ id: 'stable-entry', runId: 'training-entry:stable-entry' });
  });

  it('persists server-derived activityEvidence:false for empty-question zero-evidence entries and true for evidenced entries', async () => {
    let stored = { entries: [] };
    readJSONFile.mockImplementation(async () => stored);
    atomicWrite.mockImplementation(async (path, value) => {
      if (String(path).includes('post-training-log')) stored = value;
    });

    const emptyEntry = await submitTrainingEntry({
      id: 'empty-memory-entry',
      module: 'memory',
      drillType: 'memory-fill-blank',
      questionCount: 0,
      correctCount: 0,
      totalMs: 60000,
      questions: [],
    });
    expect(emptyEntry.activityEvidence).toBe(false);

    const emptyRun = await submitTrainingRun({
      id: '44444444-4444-4444-8444-444444444444',
      attempts: [{
        id: 'empty-attempt',
        module: 'memory',
        drillType: 'memory-fill-blank',
        questionCount: 0,
        correctCount: 0,
        latencyMs: 60000,
        questions: [],
      }],
    });
    expect(emptyRun.activityEvidence).toBe(false);
    expect(emptyRun.attempts[0].activityEvidence).toBe(false);

    const evidencedRun = await submitTrainingRun({
      id: '55555555-5555-4555-8555-555555555555',
      attempts: [{
        id: 'evidenced-attempt',
        module: 'mental-math',
        drillType: 'multiplication',
        questionCount: 2,
        correctCount: 1,
        latencyMs: 1200,
      }],
    });
    expect(evidencedRun.activityEvidence).toBe(true);
    expect(evidencedRun.attempts[0].activityEvidence).toBe(true);
  });

  it('persists activityEvidence:true and counts streak for compact wrong-answer standalone Morse copy/send entries', async () => {
    let stored = { entries: [] };
    readJSONFile.mockImplementation(async () => stored);
    atomicWrite.mockImplementation(async (path, value) => {
      if (String(path).includes('post-training-log')) stored = value;
    });

    const { trainingEntrySchema } = await import('../../lib/post/postValidation.js');
    const { computeUnifiedStreak, hasPostActivityOnDay } = await import('../../lib/post/postStreak.js');

    const copyPayload = trainingEntrySchema.parse({
      module: 'morse',
      drillType: 'morse-copy',
      questionCount: 1,
      correctCount: 0,
      totalMs: 1000,
    });
    const sendPayload = trainingEntrySchema.parse({
      module: 'morse',
      drillType: 'morse-send',
      questionCount: 1,
      correctCount: 0,
      totalMs: 1000,
    });

    const copyEntry = await submitTrainingEntry(copyPayload);
    const sendEntry = await submitTrainingEntry(sendPayload);

    expect(copyEntry.activityEvidence).toBe(true);
    expect(sendEntry.activityEvidence).toBe(true);
    expect(hasPostActivityOnDay([], [copyEntry], copyEntry.date, 'UTC')).toBe(true);
    expect(hasPostActivityOnDay([], [sendEntry], sendEntry.date, 'UTC')).toBe(true);
    expect(computeUnifiedStreak([], [copyEntry], copyEntry.date, 'UTC')).toEqual({
      current: 1,
      longest: 1,
      lastActiveDate: copyEntry.date,
      completedToday: true,
    });
    expect(computeUnifiedStreak([], [sendEntry], sendEntry.date, 'UTC')).toEqual({
      current: 1,
      longest: 1,
      lastActiveDate: sendEntry.date,
      completedToday: true,
    });
  });
});

describe('submitTrainingRun (#4441)', () => {
  it('writes the full run once and replaces the same stable attempt ids on retry', async () => {
    let stored = { entries: [] };
    readJSONFile.mockImplementation(async () => stored);
    atomicWrite.mockImplementation(async (path, value) => {
      if (String(path).includes('post-training-log')) stored = value;
    });
    const payload = {
      id: '11111111-1111-4111-8111-111111111111',
      attempts: [
        { id: 'a-1', module: 'mental-math', drillType: 'multiplication', questionCount: 2, correctCount: 2, latencyMs: 1000 },
        { id: 'a-2', module: 'cognitive', drillType: 'stroop', questionCount: 2, correctCount: 1, latencyMs: 1500 },
        { id: 'a-3', module: 'memory', drillType: 'memory-fill-blank', memoryItemId: 'memory-1', questionCount: 1, correctCount: 1, latencyMs: 900 },
      ],
    };

    await submitTrainingRun(payload);
    const firstTimestamps = stored.entries.map((entry) => entry.timestamp);
    await submitTrainingRun(payload);

    expect(atomicWrite.mock.calls.filter(([path]) => String(path).includes('post-training-log'))).toHaveLength(2);
    expect(stored.entries).toHaveLength(3);
    expect(stored.entries.map((entry) => entry.id)).toEqual(['a-1', 'a-2', 'a-3']);
    expect(stored.entries.map((entry) => entry.runId)).toEqual([payload.id, payload.id, payload.id]);
    expect(stored.entries[2].memoryItemId).toBe('memory-1');
    expect(stored.entries.map((entry) => entry.timestamp)).toEqual(firstTimestamps);
  });

  it('server-rescores deterministic executive attempts and stores unified task metrics', async () => {
    let stored = { entries: [] };
    readJSONFile.mockImplementation(async () => stored);
    atomicWrite.mockImplementation(async (path, value) => {
      if (String(path).includes('post-training-log')) stored = value;
    });
    const drillData = generateFlanker({ seed: 'training-flanker', count: 6, congruentPct: 50 });
    const questions = drillData.trials.map((trial, index) => ({
      index,
      answered: trial.target,
      correct: false,
      responseMs: trial.congruent ? 300 : 650,
    }));

    const saved = await submitTrainingRun({
      id: '22222222-2222-4222-8222-222222222222',
      attempts: [{
        id: 'executive-attempt',
        module: 'cognitive',
        drillType: 'flanker',
        difficulty: drillData.config,
        drillData,
        questions,
        questionCount: questions.length,
        correctCount: 0,
        latencyMs: 2400,
        score: 0,
        completion: 0,
        scorerProvenance: 'client-deterministic',
      }],
    });

    expect(saved.attempts[0]).toMatchObject({
      id: 'executive-attempt',
      score: 94,
      correctCount: 6,
      accuracy: 1,
      completion: 1,
      congruencyCostMs: 350,
      congruentAccuracy: 1,
      incongruentAccuracy: 1,
      scorerProvenance: 'server-deterministic',
    });
    expect(stored.entries[0].latencyDistributionMs).toHaveLength(6);
    expect(stored.entries[0].questions.every(question => question.correct)).toBe(true);
  });

  it('preserves legacy cognitive results when no generated answer key is present', async () => {
    const saved = await submitTrainingRun({
      id: '33333333-3333-4333-8333-333333333333',
      attempts: [{
        id: 'legacy-stroop',
        module: 'cognitive',
        drillType: 'stroop',
        questionCount: 2,
        correctCount: 1,
        latencyMs: 1500,
        score: 50,
        questions: [{ answered: 'red', correct: true }, { answered: 'blue', correct: false }],
      }],
    });

    expect(saved.attempts[0]).toMatchObject({
      id: 'legacy-stroop',
      correctCount: 1,
      score: 50,
      scorerProvenance: 'post-client',
    });
  });
});

describe('getTrainingStats', () => {
  it('returns empty stats for no entries', async () => {
    const stats = await getTrainingStats(30);
    expect(stats).toMatchObject({
      days: 30,
      totalEntries: 0,
      currentStreak: 0,
      byDrill: {},
    });
  });

  it('computes accuracy and practice count by drill', async () => {
    const today = new Date().toISOString().split('T')[0];
    readJSONFile.mockResolvedValue({
      entries: [
        { date: today, module: 'mental-math', drillType: 'multiplication', questionCount: 10, correctCount: 8, totalMs: 5000 },
        { date: today, module: 'mental-math', drillType: 'multiplication', questionCount: 10, correctCount: 6, totalMs: 6000 },
      ]
    });

    const stats = await getTrainingStats(30);
    expect(stats.totalEntries).toBe(2);
    expect(stats.byDrill['mental-math:multiplication']).toMatchObject({
      practiceCount: 2,
      accuracy: 70, // (8+6)/(10+10) = 70%
      totalMs: 11000,
      daysActive: 1,
    });
  });

  it('computes streak for consecutive days', async () => {
    const dates = [0, 1, 2].map(d => {
      const dt = new Date(Date.now() - d * 86400000);
      return dt.toISOString().split('T')[0];
    });

    readJSONFile.mockResolvedValue({
      entries: dates.map(date => ({
        date,
        module: 'mental-math',
        drillType: 'multiplication',
        questionCount: 5,
        correctCount: 5,
        totalMs: 3000,
      }))
    });

    const stats = await getTrainingStats(30);
    expect(stats.currentStreak).toBe(3);
  });

  it('aggregates wordplay drill entries the same generic way as any other drill (issue #2097)', async () => {
    const today = new Date().toISOString().split('T')[0];
    readJSONFile.mockResolvedValue({
      entries: [
        { date: today, module: 'llm-drills', drillType: 'compound-chain', questionCount: 5, correctCount: 4, totalMs: 60000 },
        { date: today, module: 'llm-drills', drillType: 'compound-chain', questionCount: 5, correctCount: 5, totalMs: 55000 },
      ]
    });

    const stats = await getTrainingStats(30);
    expect(stats.byDrill['llm-drills:compound-chain']).toMatchObject({
      practiceCount: 2,
      accuracy: 90, // (4+5)/(5+5) = 90%
      totalMs: 115000,
      daysActive: 1,
    });
    expect(stats.currentStreak).toBe(1);
  });

  it('filters by date range', async () => {
    const old = '2020-01-01';
    const today = new Date().toISOString().split('T')[0];
    readJSONFile.mockResolvedValue({
      entries: [
        { date: old, module: 'mental-math', drillType: 'powers', questionCount: 5, correctCount: 5, totalMs: 3000 },
        { date: today, module: 'mental-math', drillType: 'powers', questionCount: 5, correctCount: 3, totalMs: 4000 },
      ]
    });

    const stats = await getTrainingStats(7);
    expect(stats.totalEntries).toBe(1);
  });

  it('derives the window cutoff from the user local day, not the server UTC day (issue #2681)', async () => {
    // Freeze at 2026-07-16T05:00Z = 2026-07-15 22:00 PDT (UTC day July 16, LA day
    // July 15) and configure LA. A 7-day window ends at local July 15, so its
    // cutoff is 2026-07-08; an entry dated 2026-07-08 (local) is the oldest that
    // must be INCLUDED. Under the old UTC-day cutoff (today=July 16 → cutoff
    // July 09) that entry would be wrongly excluded.
    settingsState.current = { timezone: 'America/Los_Angeles' };
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-16T05:00:00.000Z'));
    try {
      readJSONFile.mockResolvedValue({
        entries: [
          { date: '2026-07-08', module: 'mental-math', drillType: 'powers', questionCount: 5, correctCount: 5, totalMs: 3000 },
          { date: '2026-07-07', module: 'mental-math', drillType: 'powers', questionCount: 5, correctCount: 4, totalMs: 3000 },
        ],
      });
      const stats = await getTrainingStats(7);
      expect(stats.totalEntries).toBe(1); // only 2026-07-08 falls inside the local window
    } finally {
      vi.useRealTimers();
      settingsState.current = { timezone: 'UTC' };
    }
  });

  it('uses the user-local day for legacy ISO entries in windows and active-day counts', async () => {
    settingsState.current = { timezone: 'Asia/Tokyo' };
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T00:30:00.000Z'));
    try {
      readJSONFile.mockResolvedValue({
        entries: [{
          date: '2026-07-16T15:30:00.000Z',
          module: 'morse',
          drillType: 'morse-copy',
          questionCount: 5,
          correctCount: 4,
          totalMs: 60000,
        }],
      });

      const stats = await getTrainingStats(1);
      expect(stats.totalEntries).toBe(1); // July 17 in Tokyo; raw UTC prefix is July 16.
      expect(stats.activeDays).toBe(1);
      expect(stats.byDrill['morse:morse-copy'].daysActive).toBe(1);
    } finally {
      vi.useRealTimers();
      settingsState.current = { timezone: 'UTC' };
    }
  });
});

describe('getTrainingStats — re-derived day keys after a timezone change (issue #4168)', () => {
  // Entries written while the user was in Los Angeles: `date` is the LA day, while
  // `timestamp` is the true instant (late local evening = next UTC day). Only the
  // SETTING changes below — the stored bytes stay exactly as they were written.
  const laEntries = [
    { id: 'e1', module: 'morse', drillType: 'morse-copy', date: '2026-07-16', timestamp: '2026-07-17T05:30:00.000Z', questionCount: 5, correctCount: 5, totalMs: 30000 },
    { id: 'e2', module: 'morse', drillType: 'morse-copy', date: '2026-07-17', timestamp: '2026-07-18T05:30:00.000Z', questionCount: 5, correctCount: 4, totalMs: 30000 },
  ];

  it('counts the streak against the CURRENT zone, not the frozen stored keys', async () => {
    settingsState.current = { timezone: 'UTC' };
    vi.useFakeTimers();
    // 07-19 UTC: today is unpracticed, so the grace window anchors on 07-18.
    // Under UTC the instants key to 07-17 + 07-18 → a live 2-day streak, where
    // the frozen LA keys (07-16 + 07-17) reach neither and report 0.
    vi.setSystemTime(new Date('2026-07-19T12:00:00Z'));
    try {
      readJSONFile.mockResolvedValue({ entries: laEntries });
      const stats = await getTrainingStats(30);
      expect(stats.currentStreak).toBe(2);
      expect(stats.activeDays).toBe(2);
      expect(stats.byDrill['morse:morse-copy'].daysActive).toBe(2);
      // The stored records are untouched — derivation is a read-time view.
      expect(laEntries.map(e => e.date)).toEqual(['2026-07-16', '2026-07-17']);
    } finally {
      vi.useRealTimers();
      settingsState.current = { timezone: 'UTC' };
    }
  });

  it('windows the same history off the re-derived days', async () => {
    settingsState.current = { timezone: 'UTC' };
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T12:00:00Z'));
    try {
      readJSONFile.mockResolvedValue({ entries: laEntries });
      // A 1-day window ends at 2026-07-17 under UTC, so both re-derived days survive;
      // the older stored key (2026-07-16) would have been clipped.
      const stats = await getTrainingStats(1);
      expect(stats.totalEntries).toBe(2);
    } finally {
      vi.useRealTimers();
      settingsState.current = { timezone: 'UTC' };
    }
  });
});

describe('submitTrainingRun — explicit lapsed status', () => {
  it('persists status: lapsed on the run and entries and excludes lapsed entries from getTrainingStats', async () => {
    let trainingStore = { entries: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-training-log.json')) return Promise.resolve(trainingStore);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, payload) => {
      if (String(path).includes('post-training-log.json')) trainingStore = payload;
      return Promise.resolve(undefined);
    });

    const saved = await submitTrainingRun({
      id: '55555555-5555-4555-8555-555555555555',
      status: 'lapsed',
      attempts: [{
        id: 'attempt-lapsed-1',
        module: 'mental-math',
        drillType: 'multiplication',
        questionCount: 2,
        correctCount: 1,
        latencyMs: 1200,
      }],
    });

    expect(saved.status).toBe('lapsed');
    expect(saved.attempts[0].status).toBe('lapsed');
    expect(trainingStore.entries[0].status).toBe('lapsed');

    const stats = await getTrainingStats(30);
    expect(stats.totalEntries).toBe(0);
    expect(stats.activeDays).toBe(0);
    expect(stats.byDrill).toEqual({});
  });
});

describe('submitTrainingRun — memory-sequence generated long-line round-trip', () => {
  it('validates and rescores a generated 201-word (>2,000-char) sequence drill', async () => {
    let memoryStore = { items: [] };
    let trainingStore = { entries: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-memory-items')) return Promise.resolve(memoryStore);
      if (p.includes('post-training-log')) return Promise.resolve(trainingStore);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-memory-items')) memoryStore = data;
      if (p.includes('post-training-log')) trainingStore = data;
      return Promise.resolve(undefined);
    });

    const longPassage = Array.from({ length: 201 }, (_, i) => `passageword${i}`).join(' ');
    expect(longPassage.length).toBeGreaterThan(2000);

    const item = await createMemoryItem(memoryItemCreateSchema.parse({
      title: 'Long Passage Training Item',
      type: 'speech',
      lines: ['Opening prompt line before the long passage', longPassage],
    }));

    const drill = await generateMemoryDrill({ mode: 'sequence', count: 1, memoryItemId: item.id });
    expect(drill).toBeTruthy();
    expect(drill.questions).toHaveLength(1);
    expect(drill.questions[0].expected).toBe(longPassage);

    const runPayload = trainingRunSubmitSchema.parse({
      id: '66666666-6666-4666-8666-666666666666',
      attempts: [{
        id: 'attempt-long-seq',
        module: 'memory',
        drillType: 'memory-sequence',
        memoryItemId: item.id,
        questionCount: 1,
        correctCount: 1,
        latencyMs: 5000,
        questions: [{
          prompt: drill.questions[0].prompt,
          expected: drill.questions[0].expected,
          answered: drill.questions[0].expected,
          chunkId: drill.questions[0].chunkId,
          responseMs: 0,
        }],
      }],
    });

    const result = await submitTrainingRun(runPayload);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({
      drillType: 'memory-sequence',
      score: 100,
      accuracy: 1,
      correctCount: 1,
    });
    expect(result.attempts[0].questions[0]).toMatchObject({
      correct: true,
      wordCredit: 1,
    });
  });

  it('rescores memory-sequence training attempts consistently for explicit true, explicit false, and missing selfPaced', async () => {
    let trainingStore = { entries: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-training-log')) return Promise.resolve(trainingStore);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-training-log')) trainingStore = data;
      return Promise.resolve(undefined);
    });

    const slowQuestions = [{
      prompt: "There's antimony, arsenic, aluminum, selenium,",
      expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
      answered: 'And hydrogen and oxygen and nitrogen and',
      responseMs: 180000,
    }];

    const runPayload = trainingRunSubmitSchema.parse({
      id: '77777777-7777-4777-8777-777777777777',
      attempts: [
        {
          id: 'attempt-seq-self-paced',
          module: 'memory',
          drillType: 'memory-sequence',
          difficulty: { count: 1, timeLimitSec: 90, selfPaced: true },
          questionCount: 1,
          correctCount: 0,
          latencyMs: 180000,
          questions: slowQuestions,
        },
        {
          id: 'attempt-seq-explicit-timed',
          module: 'memory',
          drillType: 'memory-sequence',
          difficulty: { count: 1, timeLimitSec: 90, selfPaced: false },
          questionCount: 1,
          correctCount: 0,
          latencyMs: 180000,
          questions: slowQuestions,
        },
        {
          id: 'attempt-seq-legacy-missing',
          module: 'memory',
          drillType: 'memory-sequence',
          difficulty: { count: 1, timeLimitSec: 90 },
          questionCount: 1,
          correctCount: 0,
          latencyMs: 180000,
          questions: slowQuestions,
        },
      ],
    });

    const result = await submitTrainingRun(runPayload);
    expect(result.attempts).toHaveLength(3);
    expect(result.attempts[0]).toMatchObject({ id: 'attempt-seq-self-paced', score: 88 });
    expect(result.attempts[0].difficulty.selfPaced).toBe(true);
    expect(result.attempts[1]).toMatchObject({ id: 'attempt-seq-explicit-timed', score: 70 });
    expect(result.attempts[1].difficulty.selfPaced).toBe(false);
    expect(result.attempts[2]).toMatchObject({ id: 'attempt-seq-legacy-missing', score: 70 });
    expect(result.attempts[2].difficulty.selfPaced).toBeUndefined();
  });

  it('applies gated normal practice to the review schedule on first-attempt training runs', async () => {
    let trainingStore = { entries: [] };
    let reviewStore = {
      skills: {
        'multiplication:L7': {
          skillId: 'multiplication:L7',
          kind: 'multiplication',
          label: 'Multiplication 3×3-digit',
          drillType: 'multiplication',
          level: 7,
          factors: [3, 3],
          masteredAt: '2026-07-01T00:00:00.000Z',
          lastPracticedAt: '2026-07-01T00:00:00.000Z',
          lastReviewedAt: null,
          reviewStage: 0,
          nextReviewAt: '2026-07-08T00:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 0,
          reviewsTaken: 0,
          verificationPasses: 0,
          reviewHistory: [],
        },
      },
    };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-training-log')) return Promise.resolve(trainingStore);
      if (p.includes('post-review-schedule')) return Promise.resolve(structuredClone(reviewStore));
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-training-log')) trainingStore = data;
      if (p.includes('post-review-schedule')) reviewStore = data;
      return Promise.resolve(undefined);
    });

    // Pre-due training run does not push nextReviewAt forward.
    await submitTrainingRun({
      id: '77777777-7777-4777-8777-777777777771',
      startedAt: '2026-07-05T00:00:00.000Z',
      completedAt: '2026-07-05T00:01:00.000Z',
      attempts: [{
        id: 'train-pre-due',
        module: 'mental-math',
        drillType: 'multiplication',
        difficulty: { level: 7 },
        questionCount: 5,
        correctCount: 5,
        completion: 1,
        latencyMs: 5000,
      }],
    });
    expect(reviewStore.skills['multiplication:L7'].nextReviewAt).toBe('2026-07-08T00:00:00.000Z');
    expect(reviewStore.skills['multiplication:L7'].lastPracticedAt).toBe('2026-07-05T00:01:00.000Z');
    expect(reviewStore.skills['multiplication:L7'].reviewsTaken).toBe(0);

    // Due passing training run settles the review and advances stage/verificationPasses.
    await submitTrainingRun({
      id: '77777777-7777-4777-8777-777777777772',
      startedAt: '2026-07-08T00:00:00.000Z',
      completedAt: '2026-07-08T00:01:00.000Z',
      attempts: [{
        id: 'train-due-pass',
        module: 'mental-math',
        drillType: 'multiplication',
        difficulty: { level: 7 },
        questionCount: 5,
        correctCount: 4,
        completion: 1,
        latencyMs: 5000,
      }],
    });
    expect(reviewStore.skills['multiplication:L7'].status).toBe('fresh');
    expect(reviewStore.skills['multiplication:L7'].reviewStage).toBe(1);
    expect(reviewStore.skills['multiplication:L7'].verificationPasses).toBe(1);
    expect(reviewStore.skills['multiplication:L7'].reviewsTaken).toBe(1);
  });

  it('requires exact-rung item evidence before settling a due Powers review on training runs', async () => {
    let trainingStore = { entries: [] };
    let reviewStore = {
      skills: {
        'powers:L3': {
          skillId: 'powers:L3',
          kind: 'powers',
          label: 'Powers Use 5^n = 10^n / 2^n',
          drillType: 'powers',
          level: 3,
          config: { technique: 'halve-shift' },
          masteredAt: '2026-07-01T00:00:00.000Z',
          lastPracticedAt: '2026-07-01T00:00:00.000Z',
          lastReviewedAt: null,
          reviewStage: 0,
          nextReviewAt: '2026-07-08T00:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 0,
          reviewsTaken: 0,
          verificationPasses: 0,
          reviewHistory: [],
        },
      },
    };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-training-log')) return Promise.resolve(trainingStore);
      if (p.includes('post-review-schedule')) return Promise.resolve(structuredClone(reviewStore));
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-training-log')) trainingStore = data;
      if (p.includes('post-review-schedule')) reviewStore = data;
      return Promise.resolve(undefined);
    });

    // Summary-only Powers training run with no per-question evidence leaves due powers:L3 due.
    await submitTrainingRun({
      id: '77777777-7777-4777-8777-777777777773',
      startedAt: '2026-07-08T00:00:00.000Z',
      completedAt: '2026-07-08T00:01:00.000Z',
      attempts: [{
        id: 'train-powers-no-questions',
        module: 'mental-math',
        drillType: 'powers',
        difficulty: { level: 3, technique: 'halve-shift' },
        questionCount: 5,
        correctCount: 5,
        completion: 1,
        latencyMs: 5000,
      }],
    });
    expect(reviewStore.skills['powers:L3'].status).toBe('fresh');
    expect(reviewStore.skills['powers:L3'].nextReviewAt).toBe('2026-07-08T00:00:00.000Z');
    expect(reviewStore.skills['powers:L3'].reviewsTaken).toBe(0);

    // Mixed-pool training run (4 easier right + 1 exact-L3 wrong) flags needs-refresh.
    await submitTrainingRun({
      id: '77777777-7777-4777-8777-777777777774',
      startedAt: '2026-07-08T01:00:00.000Z',
      completedAt: '2026-07-08T01:01:00.000Z',
      attempts: [{
        id: 'train-powers-mixed-wrong',
        module: 'mental-math',
        drillType: 'powers',
        difficulty: { level: 3, technique: 'halve-shift' },
        questionCount: 5,
        correctCount: 4,
        completion: 1,
        latencyMs: 5000,
        questions: [
          { prompt: '2^3', answered: 8, correct: true },
          { prompt: '2^5', answered: 32, correct: true },
          { prompt: '3^3', answered: 27, correct: true },
          { prompt: '2^12', answered: 4096, correct: true },
          { prompt: '5^6', answered: 15000, correct: false },
        ],
      }],
    });
    expect(reviewStore.skills['powers:L3'].status).toBe('needs-refresh');
    expect(reviewStore.skills['powers:L3'].reviewsTaken).toBe(1);
    expect(reviewStore.skills['powers:L3'].reviewsPassed).toBe(0);
  });

  it('passes a due Train-mode review with 7/8 answered out of 10 and fails a 5/5 low-completion run', async () => {
    let trainingStore = { entries: [] };
    let reviewStore = {
      skills: {
        'multiplication:L7': {
          skillId: 'multiplication:L7',
          kind: 'multiplication',
          label: 'Multiplication 3×3-digit',
          drillType: 'multiplication',
          level: 7,
          factors: [3, 3],
          masteredAt: '2026-06-01T00:00:00.000Z',
          lastPracticedAt: '2026-06-08T00:00:00.000Z',
          lastReviewedAt: '2026-06-08T00:00:00.000Z',
          reviewStage: 1,
          nextReviewAt: '2026-07-08T00:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 1,
          reviewsTaken: 1,
          verificationPasses: 1,
          reviewHistory: [{ date: '2026-06-08T00:00:00.000Z', passed: true }],
        },
        'multiplication:L6': {
          skillId: 'multiplication:L6',
          kind: 'multiplication',
          label: 'Multiplication 2×3-digit',
          drillType: 'multiplication',
          level: 6,
          factors: [2, 3],
          masteredAt: '2026-06-01T00:00:00.000Z',
          lastPracticedAt: '2026-06-08T00:00:00.000Z',
          lastReviewedAt: '2026-06-08T00:00:00.000Z',
          reviewStage: 1,
          nextReviewAt: '2026-07-08T00:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 1,
          reviewsTaken: 1,
          verificationPasses: 1,
          reviewHistory: [{ date: '2026-06-08T00:00:00.000Z', passed: true }],
        },
      },
    };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-training-log')) return Promise.resolve(trainingStore);
      if (p.includes('post-review-schedule')) return Promise.resolve(structuredClone(reviewStore));
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-training-log')) trainingStore = data;
      if (p.includes('post-review-schedule')) reviewStore = data;
      return Promise.resolve(undefined);
    });

    // 7 correct out of 8 answered + 2 unanswered (10 total), with accuracy omitted:
    // answered accuracy = 7/8 = 0.875 (>= 0.80), completion = 8/10 = 0.80 (>= 0.75) → PASS.
    const partialPassingQuestions = [
      ...Array.from({ length: 7 }, () => ({ prompt: '12 x 12', answered: 144, correct: true, responseMs: 2000 })),
      { prompt: '12 x 13', answered: 150, correct: false, responseMs: 2400 },
      { prompt: '12 x 14', answered: null, correct: false, responseMs: 0 },
      { prompt: '12 x 15', answered: null, correct: false, responseMs: 0 },
    ];
    await submitTrainingRun({
      id: '77777777-7777-4777-8777-777777777775',
      startedAt: '2026-07-08T00:00:00.000Z',
      completedAt: '2026-07-08T00:01:00.000Z',
      attempts: [{
        id: 'train-due-partial-pass',
        module: 'mental-math',
        drillType: 'multiplication',
        difficulty: { level: 7, review: true, reviewSkillId: 'multiplication:L7' },
        questionCount: 10,
        correctCount: 7,
        completion: 0.8,
        latencyMs: 16400,
        questions: partialPassingQuestions,
      }],
    });
    expect(reviewStore.skills['multiplication:L7'].status).toBe('fresh');
    expect(reviewStore.skills['multiplication:L7'].reviewStage).toBe(2);
    expect(reviewStore.skills['multiplication:L7'].verificationPasses).toBe(2);
    expect(reviewStore.skills['multiplication:L7'].reviewsPassed).toBe(2);

    // 5 correct out of 5 answered + 5 unanswered (10 total):
    // answered accuracy = 5/5 = 1.0 (>= 0.80), completion = 5/10 = 0.50 (< 0.75) → FAIL.
    const lowCompletionQuestions = [
      ...Array.from({ length: 5 }, () => ({ prompt: '12 x 12', answered: 144, correct: true, responseMs: 1800 })),
      ...Array.from({ length: 5 }, () => ({ prompt: '12 x 14', answered: null, correct: false, responseMs: 0 })),
    ];
    await submitTrainingRun({
      id: '77777777-7777-4777-8777-777777777776',
      startedAt: '2026-07-08T01:00:00.000Z',
      completedAt: '2026-07-08T01:01:00.000Z',
      attempts: [{
        id: 'train-due-low-completion',
        module: 'mental-math',
        drillType: 'multiplication',
        difficulty: { level: 6, review: true, reviewSkillId: 'multiplication:L6' },
        questionCount: 10,
        correctCount: 5,
        latencyMs: 9000,
        questions: lowCompletionQuestions,
      }],
    });
    expect(reviewStore.skills['multiplication:L6'].status).toBe('needs-refresh');
    expect(reviewStore.skills['multiplication:L6'].reviewStage).toBe(0);
    expect(reviewStore.skills['multiplication:L6'].verificationPasses).toBe(0);
  });

  it('does not qualify retention when declared questionCount exceeds retained answered questions[] (5 of 10)', async () => {
    let trainingStore = { entries: [] };
    let reviewStore = {
      skills: {
        'multiplication:L5': {
          skillId: 'multiplication:L5',
          kind: 'multiplication',
          label: 'Multiplication 2×2-digit',
          drillType: 'multiplication',
          level: 5,
          factors: [2, 2],
          masteredAt: '2026-06-01T00:00:00.000Z',
          lastPracticedAt: '2026-06-08T00:00:00.000Z',
          lastReviewedAt: '2026-06-08T00:00:00.000Z',
          reviewStage: 1,
          nextReviewAt: '2026-07-08T00:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 1,
          reviewsTaken: 1,
          verificationPasses: 1,
          reviewHistory: [{ date: '2026-06-08T00:00:00.000Z', passed: true }],
        },
      },
    };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-training-log')) return Promise.resolve(trainingStore);
      if (p.includes('post-review-schedule')) return Promise.resolve(structuredClone(reviewStore));
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-training-log')) trainingStore = data;
      if (p.includes('post-review-schedule')) reviewStore = data;
      return Promise.resolve(undefined);
    });

    // Only 5 answered questions retained out of 10 declared planned, completion & accuracy omitted:
    // completion must be 5/10 = 0.50 (< 0.75), NOT 5/5 = 1.0 → FAIL review.
    const saved = await submitTrainingRun({
      id: '77777777-7777-4777-8777-777777777777',
      startedAt: '2026-07-08T02:00:00.000Z',
      completedAt: '2026-07-08T02:01:00.000Z',
      attempts: [{
        id: 'train-due-retained-mismatch',
        module: 'mental-math',
        drillType: 'multiplication',
        difficulty: { level: 5, review: true, reviewSkillId: 'multiplication:L5' },
        questionCount: 10,
        correctCount: 5,
        latencyMs: 9000,
        questions: Array.from({ length: 5 }, () => ({
          prompt: '12 x 12',
          answered: 144,
          correct: true,
          responseMs: 1800,
        })),
      }],
    });

    expect(saved.attempts[0].completion).toBe(0.5);
    expect(reviewStore.skills['multiplication:L5'].status).toBe('needs-refresh');
    expect(reviewStore.skills['multiplication:L5'].reviewStage).toBe(0);
    expect(reviewStore.skills['multiplication:L5'].verificationPasses).toBe(0);
  });

  it('preserves summary completion for response-only wordplay training runs without answered fields', async () => {
    let trainingStore = { entries: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-training-log')) return Promise.resolve(trainingStore);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-training-log')) trainingStore = data;
      return Promise.resolve(undefined);
    });

    const saved = await submitTrainingRun({
      id: '77777777-7777-4777-8777-777777777778',
      startedAt: '2026-07-08T03:00:00.000Z',
      completedAt: '2026-07-08T03:01:00.000Z',
      attempts: [{
        id: 'train-wordplay-response-only',
        module: 'llm-drills',
        drillType: 'compound-chain',
        questionCount: 3,
        correctCount: 2,
        latencyMs: 30000,
        questions: [
          { prompt: 'sun -> ?', response: 'sunflower', responseMs: 10000, score: 85, correct: true },
          { prompt: 'moon -> ?', response: 'moonlight', responseMs: 10000, score: 90, correct: true },
          { prompt: 'fire -> ?', response: 'fire', responseMs: 10000, score: 40, correct: false },
        ],
      }],
    });

    expect(saved.attempts[0].completion).toBe(1);
    expect(saved.attempts[0].correctCount).toBe(2);
    expect(saved.attempts[0].questionCount).toBe(3);
  });
});

describe('submitTrainingRun — mental-math server rescoring', () => {
  const buildMathCase = (drillType) => {
    switch (drillType) {
      case 'doubling-chain':
        return {
          difficulty: { startValue: 3, steps: 2 },
          correctQuestions: [
            { prompt: '3 x 2', answered: 6, correct: false, responseMs: 120000 },
            { prompt: '6 x 2', answered: 12, correct: false, responseMs: 120000 },
          ],
          wrongQuestions: [
            { prompt: '3 x 2', answered: 99, correct: true, responseMs: 100 },
            { prompt: '6 x 2', answered: 99, correct: true, responseMs: 100 },
          ],
        };
      case 'serial-subtraction':
        return {
          difficulty: { startValue: 100, subtrahend: 7, steps: 2 },
          correctQuestions: [
            { prompt: '100 - 7', answered: 93, correct: false, responseMs: 120000 },
            { prompt: '93 - 7', answered: 86, correct: false, responseMs: 120000 },
          ],
          wrongQuestions: [
            { prompt: '100 - 7', answered: 1, correct: true, responseMs: 100 },
            { prompt: '93 - 7', answered: 1, correct: true, responseMs: 100 },
          ],
        };
      case 'multiplication':
        return {
          difficulty: { count: 2, maxDigits: 2 },
          correctQuestions: [
            { prompt: '12 x 4', answered: 48, correct: false, responseMs: 120000 },
            { prompt: '7 x 8', answered: 56, correct: false, responseMs: 120000 },
          ],
          wrongQuestions: [
            { prompt: '12 x 4', answered: 1, correct: true, responseMs: 100 },
            { prompt: '7 x 8', answered: 1, correct: true, responseMs: 100 },
          ],
        };
      case 'powers':
        return {
          difficulty: { count: 2, bases: [2, 3], maxExponent: 4 },
          correctQuestions: [
            { prompt: '2^5', answered: 32, correct: false, responseMs: 120000 },
            { prompt: '3^3', answered: 27, correct: false, responseMs: 120000 },
          ],
          wrongQuestions: [
            { prompt: '2^5', answered: 1, correct: true, responseMs: 100 },
            { prompt: '3^3', answered: 1, correct: true, responseMs: 100 },
          ],
        };
      case 'estimation':
        return {
          difficulty: { count: 2, tolerancePct: 10 },
          correctQuestions: [
            { prompt: '500 + 300', answered: 820, correct: false, responseMs: 120000 },
            { prompt: '400 + 600', answered: 1050, correct: false, responseMs: 120000 },
          ],
          wrongQuestions: [
            { prompt: '500 + 300', answered: 100, correct: true, responseMs: 100 },
            { prompt: '400 + 600', answered: 100, correct: true, responseMs: 100 },
          ],
        };
      case 'applied-numeracy': {
        const generated = generateAppliedNumeracyDrill({ seed: 4443, difficulty: 1, family: 'mixed', count: 2 });
        return {
          difficulty: generated.config,
          correctQuestions: generated.questions.map((question) => ({
            prompt: 'tampered client prompt',
            expected: '999999',
            answered: String(question.expected),
            correct: false,
            responseMs: 120000,
          })),
          wrongQuestions: generated.questions.map(() => ({
            prompt: 'tampered client prompt',
            expected: '999999',
            answered: '999999',
            correct: true,
            responseMs: 100,
          })),
        };
      }
      default:
        throw new Error(`Unexpected math drill type: ${drillType}`);
    }
  };

  it.each(MATH_DRILL_TYPES)('rescores %s in Train mode by pure accuracy, overrides tampered flags, and stamps server-deterministic', async (drillType) => {
    let stored = { entries: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-training-log')) return Promise.resolve(stored);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      if (String(path).includes('post-training-log')) stored = data;
      return Promise.resolve(undefined);
    });

    const fixture = buildMathCase(drillType);
    const saved = await submitTrainingRun({
      id: '88888888-8888-4888-8888-888888888881',
      attempts: [
        {
          id: `${drillType}-slow-perfect`,
          module: 'mental-math',
          drillType,
          difficulty: fixture.difficulty,
          questionCount: fixture.correctQuestions.length,
          correctCount: 0,
          latencyMs: 240000,
          score: 80,
          scorerProvenance: 'client-deterministic',
          questions: fixture.correctQuestions,
        },
        {
          id: `${drillType}-fast-wrong`,
          module: 'mental-math',
          drillType,
          difficulty: fixture.difficulty,
          questionCount: fixture.wrongQuestions.length,
          correctCount: fixture.wrongQuestions.length,
          latencyMs: 200,
          score: 100,
          scorerProvenance: 'client-deterministic',
          questions: fixture.wrongQuestions,
        },
      ],
    });

    const [slowPerfect, fastWrong] = saved.attempts;
    expect(slowPerfect).toMatchObject({
      score: 100,
      correctCount: 2,
      questionCount: 2,
      accuracy: 1,
      completion: 1,
      scorerProvenance: 'server-deterministic',
    });
    expect(slowPerfect.questions.every((question) => question.correct === true)).toBe(true);

    expect(fastWrong).toMatchObject({
      score: 0,
      correctCount: 0,
      questionCount: 2,
      accuracy: 0,
      completion: 1,
      scorerProvenance: 'server-deterministic',
    });
    expect(fastWrong.questions.every((question) => question.correct === false)).toBe(true);

    if (drillType === 'applied-numeracy') {
      const generated = generateAppliedNumeracyDrill(fixture.difficulty);
      expect(slowPerfect.questions.map((question) => question.prompt)).toEqual(
        generated.questions.map((question) => question.prompt),
      );
      expect(fastWrong.questions.map((question) => question.prompt)).toEqual(
        generated.questions.map((question) => question.prompt),
      );
    }
  });

  it('preserves above-cap actual avgResponseMs when saving untimed Train math attempts', async () => {
    let stored = { entries: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-training-log')) return Promise.resolve(stored);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      if (String(path).includes('post-training-log')) stored = data;
      return Promise.resolve(undefined);
    });

    const numeracyDrill = generateAppliedNumeracyDrill({ seed: 4444, difficulty: 1, family: 'percentage', count: 1 });
    const saved = await submitTrainingRun({
      id: '88888888-8888-4888-8888-888888888882',
      attempts: [
        {
          id: 'multiplication-above-cap',
          module: 'mental-math',
          drillType: 'multiplication',
          difficulty: { count: 1, maxDigits: 2, timeLimitSec: 120 },
          questionCount: 1,
          correctCount: 1,
          latencyMs: 300000,
          avgResponseMs: 300000,
          questions: [{ prompt: '12 x 4', answered: 48, responseMs: 300000 }],
        },
        {
          id: 'applied-numeracy-above-cap',
          module: 'mental-math',
          drillType: 'applied-numeracy',
          difficulty: { ...numeracyDrill.config, timeLimitSec: 120 },
          questionCount: 1,
          correctCount: 1,
          latencyMs: 300000,
          avgResponseMs: 300000,
          questions: [{ answered: String(numeracyDrill.questions[0].expected), responseMs: 300000 }],
        },
      ],
    });

    expect(saved.attempts[0]).toMatchObject({
      score: 100,
      avgResponseMs: 300000,
      scorerProvenance: 'server-deterministic',
    });
    expect(saved.attempts[0].questions[0].responseMs).toBe(300000);
    expect(saved.attempts[1]).toMatchObject({
      score: 100,
      avgResponseMs: 300000,
      scorerProvenance: 'server-deterministic',
    });
    expect(saved.attempts[1].questions[0].responseMs).toBe(300000);
    expect(stored.entries.map((entry) => entry.avgResponseMs)).toEqual([300000, 300000]);
  });
});

describe('submitTrainingRun — memory-fill-blank and memory-element-flash server rescoring', () => {
  it('normalizes multi-blank fill-blank answers, recomputes correctCount/score, and stamps server-deterministic', async () => {
    let stored = { entries: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-training-log')) return Promise.resolve(stored);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      if (String(path).includes('post-training-log')) stored = data;
      return Promise.resolve(undefined);
    });

    const saved = await submitTrainingRun({
      id: '99999999-9999-4999-8999-999999999991',
      attempts: [
        {
          id: 'train-fill-blank',
          module: 'memory',
          drillType: 'memory-fill-blank',
          questionCount: 2,
          correctCount: 2,
          score: 100,
          latencyMs: 4000,
          scorerProvenance: 'post-client',
          questions: [
            {
              prompt: 'The ____ ____ jumps',
              expected: 'quick',
              answered: [
                { index: 1, value: '  QUICK ', expected: 'quick', correct: false },
                { index: 2, value: 'wrong', expected: 'fox', correct: true },
              ],
              correct: true,
              responseMs: 2000,
            },
            {
              prompt: 'Over the ____ dog',
              expected: 'lazy',
              answered: [
                { index: 2, value: 'lazy', expected: 'lazy', correct: false },
              ],
              correct: false,
              responseMs: 2000,
            },
          ],
        },
        {
          id: 'train-element-flash',
          module: 'memory',
          drillType: 'memory-element-flash',
          questionCount: 2,
          correctCount: 0,
          score: 0,
          latencyMs: 3000,
          scorerProvenance: 'post-client',
          questions: [
            { prompt: 'Hydrogen', expected: 'H', answered: 'h', correct: false, responseMs: 1000, element: 'H' },
            { prompt: 'He (2)', expected: 'Helium', answered: 'Neon', correct: true, responseMs: 2000, element: 'He' },
          ],
        },
      ],
    });

    const [fillBlank, elementFlash] = saved.attempts;
    // fillBlank: 2 of 3 blanks correct => score 67, accuracy 0.6667; only Q2 has all blanks correct => correctCount 1
    expect(fillBlank).toMatchObject({
      score: 67,
      accuracy: 0.6667,
      completion: 1,
      avgResponseMs: 2000,
      answeredCount: 2,
      totalCount: 2,
      questionCount: 2,
      correctCount: 1,
      correct: false,
      scorerProvenance: 'server-deterministic',
    });
    expect(fillBlank.questions[0].correct).toBe(false);
    expect(fillBlank.questions[0].answered).toEqual([
      { index: 1, value: 'QUICK', expected: 'quick', correct: true },
      { index: 2, value: 'wrong', expected: 'fox', correct: false },
    ]);
    expect(fillBlank.questions[1].correct).toBe(true);

    // elementFlash: 1 of 2 correct => score 50, accuracy 0.5, correctCount 1
    expect(elementFlash).toMatchObject({
      score: 50,
      accuracy: 0.5,
      completion: 1,
      avgResponseMs: 1500,
      answeredCount: 2,
      totalCount: 2,
      questionCount: 2,
      correctCount: 1,
      correct: false,
      scorerProvenance: 'server-deterministic',
    });
    expect(elementFlash.questions.map((q) => q.correct)).toEqual([true, false]);
  });
});
