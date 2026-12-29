import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  decks: [],
  sessions: [],
  entries: [],
};

vi.mock('../../lib/fileUtils.js', () => ({
  atomicWrite: vi.fn((filePath, data) => {
    if (filePath.endsWith('post-learn-decks.json')) state.decks = structuredClone(data.decks);
    else if (filePath.endsWith('post-sessions.json')) state.sessions = structuredClone(data.sessions);
    else if (filePath.endsWith('post-training-log.json')) state.entries = structuredClone(data.entries);
    return Promise.resolve();
  }),
  PATHS: { meatspace: '/tmp/test-meatspace' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  readJSONFile: vi.fn((filePath, fallback) => {
    if (filePath.endsWith('post-learn-decks.json')) return Promise.resolve({ decks: structuredClone(state.decks) });
    if (filePath.endsWith('post-sessions.json')) return Promise.resolve({ sessions: structuredClone(state.sessions) });
    if (filePath.endsWith('post-training-log.json')) return Promise.resolve({ entries: structuredClone(state.entries) });
    return Promise.resolve(structuredClone(fallback));
  }),
}));

vi.mock('../userTimezone.js', () => ({
  getUserTimezone: vi.fn().mockResolvedValue('UTC'),
}));

import {
  DAILY_NEW_CARD_CAP,
  applySessionToLearnCards,
  deleteLearnCard,
  deleteLearnDeck,
  generateLearnDrill,
  getLearnMetrics,
  listLearnDecks,
} from './meatspacePostLearn.js';
import { getUserTimezone } from '../userTimezone.js';
import { getPostStats } from './meatspacePostStats.js';

describe('meatspacePostLearn retention window upper bounds', () => {
  beforeEach(() => {
    state.decks = [];
    state.sessions = [];
    state.entries = [];
  });

  it('excludes future-dated reviews, week checks, and additions from getLearnMetrics and interval buckets', async () => {
    const now = new Date('2026-08-30T12:00:00.000Z');
    state.decks = [
      {
        id: 'deck-1',
        title: 'Private Deck',
        cards: [
          {
            id: 'card-1',
            prompt: 'Private prompt',
            answer: 'Private answer',
            addedAt: '2026-08-10T12:00:00.000Z',
            firstPracticedAt: '2026-08-10T12:00:00.000Z',
            weekCheck: { at: '2026-08-20T12:00:00.000Z', passed: true },
            review: {
              reviewStage: 2,
              status: 'fresh',
              nextReviewAt: '2026-09-20T12:00:00.000Z',
              verificationPasses: 2,
              reviewHistory: [
                { date: '2026-08-10T12:00:00.000Z', passed: true }, // intro -> excluded
                { date: '2026-08-11T12:00:00.000Z', passed: true }, // 1d bucket -> included
                { date: '2026-08-18T12:00:00.000Z', passed: true }, // 7d bucket -> included
                { date: '2026-09-05T12:00:00.000Z', passed: false }, // future -> excluded
              ],
            },
          },
          {
            id: 'card-future',
            prompt: 'Future card',
            answer: 'Future answer',
            addedAt: '2026-09-02T12:00:00.000Z',
            firstPracticedAt: '2026-09-02T12:00:00.000Z',
            weekCheck: { at: '2026-09-10T12:00:00.000Z', passed: false },
            review: {
              reviewStage: 0,
              status: 'fresh',
              nextReviewAt: '2026-09-03T12:00:00.000Z',
              verificationPasses: 0,
              reviewHistory: [
                { date: '2026-09-02T12:00:00.000Z', passed: true },
                { date: '2026-09-03T12:00:00.000Z', passed: false }, // future -> excluded
              ],
            },
          },
        ],
      },
    ];

    const metrics = await getLearnMetrics(now);
    expect(metrics.cardsAdded).toBe(1);
    expect(metrics.cardsCheckedAt7Days).toBe(1);
    expect(metrics.cardsRetainedAt7Days).toBe(1);
    expect(metrics.reviews).toBe(2);
    expect(metrics.recallPct).toBe(100);
    expect(metrics.intervals.find((b) => b.intervalDays === 1)).toMatchObject({
      reviews: 1,
      passed: 1,
      recallPct: 100,
    });
    expect(metrics.intervals.find((b) => b.intervalDays === 7)).toMatchObject({
      reviews: 1,
      passed: 1,
      recallPct: 100,
    });
    expect(metrics.intervals.find((b) => b.intervalDays === 30)).toMatchObject({
      reviews: 0,
      passed: 0,
      recallPct: null,
    });
  });
});

describe('deleteLearnDeck and deleteLearnCard scrubbing (#27601)', () => {
  beforeEach(() => {
    state.decks = [];
    state.sessions = [];
    state.entries = [];
  });

  const makeCard = (id, prompt, answer, accept) => ({
    id,
    prompt,
    answer,
    ...(accept ? { accept } : {}),
    addedAt: '2026-08-10T12:00:00.000Z',
    firstPracticedAt: null,
    weekCheck: null,
    review: { reviewStage: -1, status: 'fresh', nextReviewAt: '2026-08-10T12:00:00.000Z', verificationPasses: 0, reviewHistory: [] },
  });

  it('scrubs deleted deck cards from mixed and single-deck sessions and training runs while preserving metrics and surviving cards', async () => {
    state.decks = [
      {
        id: 'deck-secret',
        title: 'Private Notes',
        createdAt: '2026-08-10T12:00:00.000Z',
        cards: [
          makeCard('card-s1', 'Secret prompt 1', 'Secret answer 1', ['alt-1']),
          makeCard('card-s2', 'Secret prompt 2', 'Secret answer 2'),
        ],
      },
      {
        id: 'deck-keep',
        title: 'Public Vocab',
        createdAt: '2026-08-10T12:00:00.000Z',
        cards: [makeCard('card-k1', 'Keep prompt', 'Keep answer')],
      },
    ];
    state.sessions = [
      {
        id: 'sess-mixed',
        date: '2026-08-20',
        startedAt: '2026-08-20T10:00:00.000Z',
        completedAt: '2026-08-20T10:05:00.000Z',
        score: 75,
        modules: ['learn', 'mental-math'],
        tasks: [
          {
            id: 'task-mixed',
            module: 'learn',
            type: 'learn-cards',
            score: 50,
            totalMs: 3000,
            // Deliberately omit accuracy/completion/avgResponseMs to verify materialization.
            questions: [
              { cardId: 'card-s1', prompt: 'Secret prompt 1', promptLabel: 'Private Notes', expected: 'Secret answer 1', accept: ['alt-1'], answered: 'Secret answer 1', correct: true, responseMs: 1200 },
              { cardId: 'card-k1', prompt: 'Keep prompt', promptLabel: 'Public Vocab', expected: 'Keep answer', answered: 'wrong', correct: false, responseMs: 1800 },
            ],
          },
          {
            id: 'task-math',
            module: 'mental-math',
            type: 'multiplication',
            score: 100,
            totalMs: 2000,
            questions: [{ prompt: '6 × 7', expected: 42, answered: 42, correct: true, responseMs: 1000 }],
          },
        ],
      },
      {
        id: 'sess-single',
        date: '2026-08-21',
        startedAt: '2026-08-21T10:00:00.000Z',
        completedAt: '2026-08-21T10:03:00.000Z',
        score: 100,
        modules: ['learn'],
        tasks: [
          {
            id: 'task-single',
            module: 'learn',
            type: 'learn-cards',
            score: 100,
            totalMs: 2000,
            questions: [
              { cardId: 'card-s2', prompt: 'Secret prompt 2', promptLabel: 'Private Notes', expected: 'Secret answer 2', answered: 'Secret answer 2', correct: true, responseMs: 2000 },
            ],
          },
        ],
      },
    ];
    state.entries = [
      {
        id: 'train-learn-1',
        runId: 'run-1',
        date: '2026-08-21',
        timestamp: '2026-08-21T12:00:00.000Z',
        module: 'learn',
        drillType: 'learn-cards',
        score: 50,
        totalMs: 2500,
        questions: [
          { cardId: 'card-s1', prompt: 'Secret prompt 1', promptLabel: 'Private Notes', expected: 'Secret answer 1', answered: 'my typed secret', correct: true, responseMs: 1000 },
          { cardId: 'card-k1', prompt: 'Keep prompt', promptLabel: 'Public Vocab', expected: 'Keep answer', answered: 'nope', correct: false, responseMs: 1500 },
        ],
      },
    ];

    await deleteLearnDeck('deck-secret', new Date('2026-08-22T12:00:00.000Z'));

    expect(state.decks.map((d) => d.id)).toEqual(['deck-keep']);

    // Mixed-deck session keeps surviving card and materializes pre-scrub metrics.
    const mixedTask = state.sessions[0].tasks[0];
    expect(mixedTask.questions).toHaveLength(1);
    expect(mixedTask.questions[0].cardId).toBe('card-k1');
    expect(mixedTask.score).toBe(50);
    expect(mixedTask.accuracy).toBe(0.5);
    expect(mixedTask.completion).toBe(1);
    expect(mixedTask.avgResponseMs).toBe(1500);
    expect(mixedTask.totalMs).toBe(3000);
    expect(state.sessions[0].tasks[1].questions).toHaveLength(1);

    // Single-deck session ends with questions: [] and materialized metrics.
    const singleTask = state.sessions[1].tasks[0];
    expect(singleTask.questions).toEqual([]);
    expect(singleTask.score).toBe(100);
    expect(singleTask.accuracy).toBe(1);
    expect(singleTask.completion).toBe(1);
    expect(singleTask.avgResponseMs).toBe(2000);

    // Training entry scrubs deleted card and materializes counts/metrics.
    const trainEntry = state.entries[0];
    expect(trainEntry.questions).toHaveLength(1);
    expect(trainEntry.questions[0].cardId).toBe('card-k1');
    expect(trainEntry.questionCount).toBe(2);
    expect(trainEntry.correctCount).toBe(1);
    expect(trainEntry.accuracy).toBe(0.5);
    expect(trainEntry.completion).toBe(1);
    expect(trainEntry.avgResponseMs).toBe(1250);

    // No secret text remains anywhere in stored sessions or training log.
    const serialized = JSON.stringify({ sessions: state.sessions, entries: state.entries });
    expect(serialized).not.toContain('Secret prompt');
    expect(serialized).not.toContain('Secret answer');
    expect(serialized).not.toContain('Private Notes');
    expect(serialized).not.toContain('my typed secret');

    // Stats aggregation continues cleanly without NaN.
    const stats = await getPostStats(0, { sessions: state.sessions, training: state.entries });
    expect(Number.isNaN(stats.overall)).toBe(false);
    expect(stats.byDrillAccuracy['learn:learn-cards']).toBe(0.75);
    expect(stats.byDrillCompletion['learn:learn-cards']).toBe(1);
  });

  it('scrubs only the deleted card on deleteLearnCard while preserving sibling cards', async () => {
    state.decks = [
      {
        id: 'deck-1',
        title: 'Mixed Deck',
        createdAt: '2026-08-10T12:00:00.000Z',
        cards: [
          makeCard('card-del', 'Delete me', 'Sensitive value'),
          makeCard('card-stay', 'Keep me', 'Safe value'),
        ],
      },
    ];
    state.sessions = [
      {
        id: 'sess-1',
        date: '2026-08-20',
        startedAt: '2026-08-20T10:00:00.000Z',
        completedAt: '2026-08-20T10:05:00.000Z',
        score: 50,
        modules: ['learn'],
        tasks: [
          {
            id: 'task-1',
            module: 'learn',
            type: 'learn-cards',
            score: 50,
            accuracy: 0.5,
            completion: 1,
            avgResponseMs: 1000,
            totalMs: 2000,
            questionCount: 2,
            correctCount: 1,
            questions: [
              { cardId: 'card-del', prompt: 'Delete me', promptLabel: 'Mixed Deck', expected: 'Sensitive value', answered: 'Sensitive value', correct: true, responseMs: 800 },
              { cardId: 'card-stay', prompt: 'Keep me', promptLabel: 'Mixed Deck', expected: 'Safe value', answered: 'wrong', correct: false, responseMs: 1200 },
            ],
          },
        ],
      },
    ];
    state.entries = [
      {
        id: 'train-1',
        runId: 'run-1',
        date: '2026-08-20',
        timestamp: '2026-08-20T11:00:00.000Z',
        module: 'learn',
        drillType: 'learn-cards',
        score: 100,
        questionCount: 1,
        correctCount: 1,
        totalMs: 900,
        questions: [
          { cardId: 'card-del', prompt: 'Delete me', promptLabel: 'Mixed Deck', expected: 'Sensitive value', answered: 'Sensitive value', correct: true, responseMs: 900 },
        ],
      },
    ];

    const updatedDeck = await deleteLearnCard('deck-1', 'card-del', new Date('2026-08-22T12:00:00.000Z'));
    expect(updatedDeck.cards.map((c) => c.id)).toEqual(['card-stay']);

    expect(state.sessions[0].tasks[0].questions.map((q) => q.cardId)).toEqual(['card-stay']);
    expect(state.sessions[0].tasks[0]).toMatchObject({
      score: 50,
      accuracy: 0.5,
      completion: 1,
      avgResponseMs: 1000,
      totalMs: 2000,
    });
    expect(state.entries[0].questions).toEqual([]);
    expect(state.entries[0]).toMatchObject({
      score: 100,
      questionCount: 1,
      correctCount: 1,
      accuracy: 1,
      completion: 1,
      avgResponseMs: 900,
    });
    expect(JSON.stringify({ sessions: state.sessions, entries: state.entries })).not.toContain('Sensitive value');
  });
});

describe('due review vs daily-capped new-card intake', () => {
  beforeEach(() => {
    state.decks = [];
    state.sessions = [];
    state.entries = [];
    vi.mocked(getUserTimezone).mockResolvedValue('UTC');
  });

  const makeNewCard = (id, index) => ({
    id,
    prompt: `Prompt ${index}`,
    answer: `Answer ${index}`,
    addedAt: '2026-03-01T12:00:00.000Z',
    firstPracticedAt: null,
    weekCheck: null,
    review: { reviewStage: -1, status: 'fresh', nextReviewAt: '2026-03-01T12:00:00.000Z', verificationPasses: 0, reviewHistory: [] },
  });

  const makeIntroducedCard = (id, index, firstPracticedAt, nextReviewAt) => ({
    id,
    prompt: `Introduced ${index}`,
    answer: `Answer ${index}`,
    addedAt: '2026-03-01T12:00:00.000Z',
    firstPracticedAt,
    weekCheck: null,
    review: {
      reviewStage: 0,
      status: 'fresh',
      nextReviewAt,
      verificationPasses: 0,
      reviewHistory: [{ date: firstPracticedAt, passed: true }],
    },
  });

  it('computes newIntroducedToday and newRemainingToday across local-day timezone boundaries', async () => {
    // 2026-03-03T02:00:00Z is:
    // - 2026-03-03 02:00 in UTC
    // - 2026-03-02 18:00 PST in America/Los_Angeles
    const introTimestamp = '2026-03-03T02:00:00.000Z';
    state.decks = [{
      id: 'deck-tz',
      title: 'Timezone Deck',
      createdAt: '2026-03-01T12:00:00.000Z',
      cards: [
        makeIntroducedCard('c1', 1, introTimestamp, '2026-03-04T02:00:00.000Z'),
        makeIntroducedCard('c2', 2, introTimestamp, '2026-03-04T02:00:00.000Z'),
        makeIntroducedCard('c3', 3, introTimestamp, '2026-03-04T02:00:00.000Z'),
        makeNewCard('c4', 4),
        makeNewCard('c5', 5),
      ],
    }];

    // At 2026-03-03T06:00:00Z:
    // - UTC is still 2026-03-03 -> 3 introduced today, 2 remaining.
    // - America/Los_Angeles is still 2026-03-02 22:00 PST -> same local day (2026-03-02) -> 3 introduced today, 2 remaining.
    const eveningLa = new Date('2026-03-03T06:00:00.000Z');
    vi.mocked(getUserTimezone).mockResolvedValue('America/Los_Angeles');
    expect((await listLearnDecks(eveningLa))[0]).toMatchObject({
      dueCount: 0,
      newCount: 2,
      newIntroducedToday: 3,
      newRemainingToday: DAILY_NEW_CARD_CAP - 3,
    });

    // At 2026-03-03T08:05:00Z (2026-03-03 00:05 PST in America/Los_Angeles):
    // - In America/Los_Angeles, midnight just passed (new local day 2026-03-03) -> 0 introduced today, full cap 5 remaining,
    //   and the 3 cards with nextReviewAt 2026-03-04T02:00:00Z (2026-03-03 18:00 PST) are now due on local day 2026-03-03!
    // - In UTC, it is still 2026-03-03 -> still 3 introduced today, 2 remaining!
    const afterLaMidnight = new Date('2026-03-03T08:05:00.000Z');
    vi.mocked(getUserTimezone).mockResolvedValue('America/Los_Angeles');
    expect((await listLearnDecks(afterLaMidnight))[0]).toMatchObject({
      dueCount: 3,
      newCount: 2,
      newIntroducedToday: 0,
      newRemainingToday: DAILY_NEW_CARD_CAP,
    });
    expect(await getLearnMetrics(afterLaMidnight)).toMatchObject({
      dueCount: 3,
      newIntroducedToday: 0,
      newRemainingToday: DAILY_NEW_CARD_CAP,
      states: { new: 2, due: 3, scheduled: 0, learned: 0 },
    });

    vi.mocked(getUserTimezone).mockResolvedValue('UTC');
    expect((await listLearnDecks(afterLaMidnight))[0]).toMatchObject({
      newIntroducedToday: 3,
      newRemainingToday: DAILY_NEW_CARD_CAP - 3,
    });
  });

  it('caps new-card introductions at 5 per local day across consecutive drills and serves due reviews first', async () => {
    const now = new Date('2026-03-05T15:00:00.000Z');
    state.decks = [{
      id: 'deck-cap',
      title: 'Cap Deck',
      createdAt: '2026-03-01T12:00:00.000Z',
      cards: [
        makeIntroducedCard('due-1', 1, '2026-03-01T12:00:00.000Z', '2026-03-04T12:00:00.000Z'),
        makeIntroducedCard('due-2', 2, '2026-03-01T12:00:00.000Z', '2026-03-05T12:00:00.000Z'),
        ...Array.from({ length: 10 }, (_, idx) => makeNewCard(`new-${idx + 1}`, idx + 1)),
      ],
    }];

    // First drill with count=4: picks both due cards first, then backfills 2 new cards.
    const drill1 = await generateLearnDrill({ count: 4 }, now);
    expect(drill1.extraPractice).toBe(false);
    expect(drill1.questions.map(q => q.cardId)).toEqual(['due-1', 'due-2', 'new-1', 'new-2']);

    await applySessionToLearnCards([{
      type: 'learn-cards',
      questions: drill1.questions.map(q => ({ cardId: q.cardId, correct: true })),
    }], now);

    // Second drill on the same local day with count=10: 0 due left, only 3 remaining new-card slots today.
    const drill2 = await generateLearnDrill({ count: 10 }, now);
    expect(drill2.extraPractice).toBe(false);
    expect(drill2.questions.map(q => q.cardId)).toEqual(['new-3', 'new-4', 'new-5']);

    await applySessionToLearnCards([{
      type: 'learn-cards',
      questions: drill2.questions.map(q => ({ cardId: q.cardId, correct: true })),
    }], now);

    // Third drill on the same local day: 0 due and 0 new remaining -> extraPractice on already-introduced cards.
    const drill3 = await generateLearnDrill({ count: 10 }, now);
    expect(drill3.extraPractice).toBe(true);
    expect(drill3.questions.every(q => !q.cardId.startsWith('new-6'))).toBe(true);
    expect(drill3.questions.map(q => q.cardId).sort()).toEqual(['due-1', 'due-2', 'new-1', 'new-2', 'new-3', 'new-4', 'new-5']);

    // Submitting extra practice (or even unintroduced cards) after the daily cap must not introduce more cards or shift schedules.
    const beforeSnapshot = structuredClone(state.decks);
    const extraResult = await applySessionToLearnCards([{
      type: 'learn-cards',
      questions: [
        ...drill3.questions.map(q => ({ cardId: q.cardId, correct: false })),
        { cardId: 'new-6', correct: true },
      ],
    }], now);
    expect(extraResult).toEqual({ reviewed: 0 });
    expect(state.decks).toEqual(beforeSnapshot);
    expect((await listLearnDecks(now))[0]).toMatchObject({
      dueCount: 0,
      newCount: 5,
      newIntroducedToday: 5,
      newRemainingToday: 0,
    });
  });
});
