import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  decks: [],
  lastDeletedAt: null,
  sessions: [],
  entries: [],
};

vi.mock('../../lib/fileUtils.js', () => ({
  atomicWrite: vi.fn((filePath, data) => {
    if (filePath.endsWith('post-learn-decks.json')) {
      state.decks = structuredClone(data.decks);
      state.lastDeletedAt = data.lastDeletedAt ?? null;
    } else if (filePath.endsWith('post-sessions.json')) state.sessions = structuredClone(data.sessions);
    else if (filePath.endsWith('post-training-log.json')) state.entries = structuredClone(data.entries);
    return Promise.resolve();
  }),
  PATHS: { meatspace: '/tmp/test-meatspace' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  readJSONFile: vi.fn((filePath, fallback) => {
    if (filePath.endsWith('post-learn-decks.json')) {
      return Promise.resolve({
        decks: structuredClone(state.decks),
        ...(state.lastDeletedAt ? { lastDeletedAt: state.lastDeletedAt } : {}),
      });
    }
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
    state.lastDeletedAt = null;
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
    // Future-added card-future must not inflate totalCards or states.
    expect(metrics.totalCards).toBe(1);
    expect(metrics.deckCount).toBe(1);
  });

  it('filters future decks and cards, treats future-introduced cards as new, and replays review state on backdated cutoffs', async () => {
    const day0 = new Date('2026-08-01T12:00:00.000Z');
    const day1 = new Date('2026-08-02T12:00:00.000Z');
    const day3 = new Date('2026-08-04T12:00:00.000Z');
    const day5 = new Date('2026-08-06T12:00:00.000Z');
    const day12 = new Date('2026-08-13T12:00:00.000Z');

    // Start with deck-1 created on day0 containing two cards (c1 and c2).
    state.decks = [
      {
        id: 'deck-1',
        title: 'Deck 1',
        createdAt: day0.toISOString(),
        cards: [
          {
            id: 'c1',
            prompt: 'P1',
            answer: 'A1',
            addedAt: day0.toISOString(),
            firstPracticedAt: null,
            weekCheck: null,
            review: { reviewStage: -1, status: 'fresh', nextReviewAt: day0.toISOString(), verificationPasses: 0, reviewHistory: [] },
          },
          {
            id: 'c2',
            prompt: 'P2',
            answer: 'A2',
            addedAt: day0.toISOString(),
            firstPracticedAt: null,
            weekCheck: null,
            review: { reviewStage: -1, status: 'fresh', nextReviewAt: day0.toISOString(), verificationPasses: 0, reviewHistory: [] },
          },
        ],
      },
    ];

    // Day 0: introduce c1 (scheduled for day1); c2 stays unintroduced (new).
    await applySessionToLearnCards([{ type: 'learn-cards', questions: [{ cardId: 'c1', correct: true }] }], day0);
    const originalDay0 = await getLearnMetrics(day0);
    expect(originalDay0).toMatchObject({
      deckCount: 1,
      totalCards: 2,
      dueCount: 0,
      newIntroducedToday: 1,
      states: { new: 1, due: 0, scheduled: 1, learned: 0 },
    });
    expect(originalDay0.intervals.map(b => b.cards)).toEqual([1, 0, 0, 0, 0]);

    // Day 1: c1 passes its 1d review (advances to stage 1 / 3d -> due day4); c2 is still new.
    await applySessionToLearnCards([{ type: 'learn-cards', questions: [{ cardId: 'c1', correct: true }] }], day1);
    const originalDay3 = await getLearnMetrics(day3);
    expect(originalDay3).toMatchObject({
      deckCount: 1,
      totalCards: 2,
      dueCount: 0,
      states: { new: 1, due: 0, scheduled: 1, learned: 0 },
      reviews: 1,
      recallPct: 100,
    });
    expect(originalDay3.intervals.map(b => b.cards)).toEqual([0, 1, 0, 0, 0]);

    // Day 5: c2 is finally introduced; c1 fails its 3d review (resets to stage 0 / needs-refresh);
    // a new card c3 is added to deck-1; and a future deck-2 is created on day12.
    await applySessionToLearnCards([{
      type: 'learn-cards',
      questions: [
        { cardId: 'c1', correct: false },
        { cardId: 'c2', correct: true },
      ],
    }], day5);
    state.decks[0].cards.push({
      id: 'c3',
      prompt: 'P3',
      answer: 'A3',
      addedAt: day5.toISOString(),
      firstPracticedAt: day5.toISOString(),
      weekCheck: null,
      review: { reviewStage: 0, status: 'fresh', nextReviewAt: new Date(day5.getTime() + 86400000).toISOString(), verificationPasses: 1, reviewHistory: [] },
    });
    state.decks.push({
      id: 'deck-2',
      title: 'Future Deck',
      createdAt: day12.toISOString(),
      cards: [{
        id: 'c4',
        prompt: 'P4',
        answer: 'A4',
        addedAt: day12.toISOString(),
        firstPracticedAt: day12.toISOString(),
        weekCheck: null,
        review: { reviewStage: 0, status: 'fresh', nextReviewAt: new Date(day12.getTime() + 86400000).toISOString(), verificationPasses: 1, reviewHistory: [] },
      }],
    });

    // Before deck-1 existed: zero decks, zero cards.
    const beforeAll = await getLearnMetrics(new Date('2026-07-31T12:00:00.000Z'));
    expect(beforeAll).toMatchObject({
      deckCount: 0,
      totalCards: 0,
      dueCount: 0,
      states: { new: 0, due: 0, scheduled: 0, learned: 0 },
    });
    expect(beforeAll.intervals.map(b => b.cards)).toEqual([0, 0, 0, 0, 0]);

    // Backdated day0 matches original day0 snapshot exactly.
    expect(await getLearnMetrics(day0)).toEqual(originalDay0);

    // Backdated day3 matches original day3 snapshot exactly (c2 is treated as new and excluded from interval buckets; c1 is at stage 1, not needs-refresh stage 0; c3 and deck-2 excluded).
    expect(await getLearnMetrics(day3)).toEqual(originalDay3);
  });

  it('replays legacy failed initial exposure without awarding permanent mastery 90 days early', async () => {
    // Exact state-machine fixture: failed initial exposure Jan 1, five delayed
    // passes through May 12 (stage 4 / verificationPasses 5 / next Aug 10),
    // sixth future pass Aug 10 (permanent / verificationPasses 6 / next null).
    const jan1 = '2026-01-01T12:00:00.000Z';
    const jan2 = '2026-01-02T12:00:00.000Z';
    const jan5 = '2026-01-05T12:00:00.000Z';
    const jan12 = '2026-01-12T12:00:00.000Z';
    const feb11 = '2026-02-11T12:00:00.000Z';
    const may12 = '2026-05-12T12:00:00.000Z';
    const aug10 = '2026-08-10T12:00:00.000Z';

    state.decks = [
      {
        id: 'deck-legacy',
        title: 'Legacy Deck',
        createdAt: jan1,
        cards: [
          {
            id: 'c-failed-intro',
            prompt: 'P',
            answer: 'A',
            addedAt: jan1,
            firstPracticedAt: jan1,
            weekCheck: { at: jan12, passed: true },
            review: {
              reviewStage: 4,
              status: 'permanent',
              nextReviewAt: null,
              permanentAt: aug10,
              lastPracticedAt: aug10,
              lastReviewedAt: aug10,
              reviewsTaken: 7,
              reviewsPassed: 6,
              verificationPasses: 6,
              reviewHistory: [
                { date: jan1, passed: false },
                { date: jan2, passed: true, refresh: true, intervalDays: 1 },
                { date: jan5, passed: true, stage: 1, intervalDays: 3 },
                { date: jan12, passed: true, stage: 2, intervalDays: 7 },
                { date: feb11, passed: true, stage: 3, intervalDays: 30 },
                { date: may12, passed: true, stage: 4, intervalDays: 90 },
                { date: aug10, passed: true, stage: 4, intervalDays: 90 },
              ],
            },
          },
        ],
      },
    ];

    // On May 12: card has only 5 verification passes and nextReviewAt Aug 10 -> scheduled at stage 4 (90d), NOT learned.
    const asOfMay12 = await getLearnMetrics(new Date(may12));
    expect(asOfMay12.status).toBeUndefined();
    expect(asOfMay12.states).toEqual({ new: 0, due: 0, scheduled: 1, learned: 0 });
    expect(asOfMay12.dueCount).toBe(0);
    expect(asOfMay12.intervals.map(b => b.cards)).toEqual([0, 0, 0, 0, 1]);

    // On Aug 10 (after 6th pass): card reaches permanent/learned.
    const asOfAug10 = await getLearnMetrics(new Date(aug10));
    expect(asOfAug10.states).toEqual({ new: 0, due: 0, scheduled: 0, learned: 1 });
    expect(asOfAug10.intervals.map(b => b.cards)).toEqual([0, 0, 0, 0, 0]);
  });

  it('reports unavailable/partial instead of inventing a day-zero baseline when Learn reviewHistory is truncated at 25', async () => {
    const startMs = Date.parse('2026-01-01T12:00:00.000Z');
    const DAY = 24 * 60 * 60 * 1000;
    const retainedHistory = Array.from({ length: 25 }, (_, i) => ({
      date: new Date(startMs + (i + 4) * DAY).toISOString(),
      passed: i % 2 === 0,
      stage: 0,
      intervalDays: 1,
    }));
    const cutoff = new Date(startMs + 20 * DAY);
    const liveNow = new Date(startMs + 40 * DAY);

    const truncatedCard = {
      id: 'c-truncated',
      prompt: 'P1',
      answer: 'A1',
      addedAt: new Date(startMs).toISOString(),
      firstPracticedAt: new Date(startMs).toISOString(),
      weekCheck: null,
      review: {
        reviewStage: 1,
        status: 'fresh',
        nextReviewAt: new Date(startMs + 31 * DAY).toISOString(),
        lastPracticedAt: retainedHistory.at(-1).date,
        lastReviewedAt: retainedHistory.at(-1).date,
        reviewsTaken: 28,
        reviewsPassed: 14,
        verificationPasses: 2,
        reviewHistory: retainedHistory,
      },
    };
    const exactCard = {
      id: 'c-exact',
      prompt: 'P2',
      answer: 'A2',
      addedAt: new Date(startMs).toISOString(),
      firstPracticedAt: null,
      weekCheck: null,
      review: { reviewStage: -1, status: 'fresh', nextReviewAt: new Date(startMs).toISOString(), verificationPasses: 0, reviewHistory: [] },
    };

    // Only truncated card: backdated snapshot is unavailable, no fabricated state or bucket counts.
    state.decks = [{ id: 'd1', title: 'D1', createdAt: new Date(startMs).toISOString(), cards: [truncatedCard] }];
    const unavailable = await getLearnMetrics(cutoff);
    expect(unavailable).toMatchObject({
      status: 'unavailable',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
      totalCards: 1,
      dueCount: 0,
      states: { new: 0, due: 0, scheduled: 0, learned: 0 },
    });
    expect(unavailable.intervals.map(b => b.cards)).toEqual([0, 0, 0, 0, 0]);

    // Mixed truncated + exact card: backdated snapshot is partial and counts only the exact card in states.
    state.decks = [{ id: 'd1', title: 'D1', createdAt: new Date(startMs).toISOString(), cards: [truncatedCard, exactCard] }];
    const partial = await getLearnMetrics(cutoff);
    expect(partial).toMatchObject({
      status: 'partial',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
      totalCards: 2,
      states: { new: 1, due: 0, scheduled: 0, learned: 0 },
    });

    // Live snapshot (no future reviews after liveNow): exact, no partial/unavailable status.
    const live = await getLearnMetrics(liveNow);
    expect(live.status).toBeUndefined();
    expect(live.unreconstructableCount).toBeUndefined();
    expect(live.states).toEqual({ new: 1, due: 1, scheduled: 0, learned: 0 });
  });

  it('reports partial on backdated cutoffs when Learn cards or decks were deleted after the cutoff', async () => {
    const day0 = new Date('2026-08-01T12:00:00.000Z');
    const day3 = new Date('2026-08-04T12:00:00.000Z');
    const day5 = new Date('2026-08-06T12:00:00.000Z');

    state.decks = [
      {
        id: 'deck-1',
        title: 'Deck 1',
        createdAt: day0.toISOString(),
        cards: [
          {
            id: 'c1',
            prompt: 'P1',
            answer: 'A1',
            addedAt: day0.toISOString(),
            firstPracticedAt: null,
            weekCheck: null,
            review: { reviewStage: -1, status: 'fresh', nextReviewAt: day0.toISOString(), verificationPasses: 0, reviewHistory: [] },
          },
          {
            id: 'c2',
            prompt: 'P2',
            answer: 'A2',
            addedAt: day0.toISOString(),
            firstPracticedAt: null,
            weekCheck: null,
            review: { reviewStage: -1, status: 'fresh', nextReviewAt: day0.toISOString(), verificationPasses: 0, reviewHistory: [] },
          },
        ],
      },
    ];

    await deleteLearnCard('deck-1', 'c2', day5);
    expect(state.lastDeletedAt).toBe(day5.toISOString());

    const backdated = await getLearnMetrics(day3);
    expect(backdated).toMatchObject({
      status: 'partial',
      reason: 'deleted-history-unreconstructable',
      deckCount: 1,
      totalCards: 1,
    });

    // At or after deletion timestamp: live store reflects current inventory accurately.
    const atDeletion = await getLearnMetrics(day5);
    expect(atDeletion.status).toBeUndefined();
    expect(atDeletion.totalCards).toBe(1);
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

  it('enforces cross-deck daily quota and never falls back into an unopened deck unintroduced pool', async () => {
    const now = new Date('2026-03-05T15:00:00.000Z');
    state.decks = [
      {
        id: 'deck-a',
        title: 'Deck A',
        createdAt: '2026-03-01T12:00:00.000Z',
        cards: Array.from({ length: 6 }, (_, idx) => makeNewCard(`a-${idx + 1}`, idx + 1)),
      },
      {
        id: 'deck-b',
        title: 'Deck B',
        createdAt: '2026-03-01T12:00:00.000Z',
        cards: Array.from({ length: 10 }, (_, idx) => makeNewCard(`b-${idx + 1}`, idx + 1)),
      },
    ];

    // Consume all 5 daily new-card slots in Deck A.
    const drillA = await generateLearnDrill({ count: 10, deckId: 'deck-a' }, now);
    expect(drillA.extraPractice).toBe(false);
    expect(drillA.questions.map(q => q.cardId)).toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'a-5']);
    await applySessionToLearnCards([{
      type: 'learn-cards',
      questions: drillA.questions.map(q => ({ cardId: q.cardId, correct: true })),
    }], now);

    // Unopened Deck B has cardCount > 0, due = 0, newRemainingToday = 0, introduced = 0:
    // generateLearnDrill must return null rather than exposing unintroduced prompts/answers.
    expect(await generateLearnDrill({ count: 10, deckId: 'deck-b' }, now)).toBeNull();

    // Deck A extra practice serves ONLY its 5 already-introduced cards (never a-6).
    const extraA = await generateLearnDrill({ count: 10, deckId: 'deck-a' }, now);
    expect(extraA.extraPractice).toBe(true);
    expect(extraA.questions.map(q => q.cardId)).toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'a-5']);

    // All-decks extra practice serves ONLY already-introduced cards from Deck A (zero from Deck B).
    const extraAll = await generateLearnDrill({ count: 10 }, now);
    expect(extraAll.extraPractice).toBe(true);
    expect(extraAll.questions.map(q => q.cardId)).toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'a-5']);
  });

  it('ignores extraPractice tasks on stale or post-midnight saves so due reviews and new cards are untouched', async () => {
    const day1 = new Date('2026-03-05T23:50:00.000Z');
    const day2 = new Date('2026-03-06T00:10:00.000Z');
    state.decks = [
      {
        id: 'deck-a',
        title: 'Deck A',
        createdAt: '2026-03-01T12:00:00.000Z',
        cards: Array.from({ length: 5 }, (_, idx) => makeIntroducedCard(
          `a-${idx + 1}`,
          idx + 1,
          '2026-03-05T20:00:00.000Z',
          '2026-03-06T20:00:00.000Z',
        )),
      },
      {
        id: 'deck-b',
        title: 'Deck B',
        createdAt: '2026-03-01T12:00:00.000Z',
        cards: Array.from({ length: 5 }, (_, idx) => makeNewCard(`b-${idx + 1}`, idx + 1)),
      },
    ];

    // Generate extra practice late on Day 1 (only Deck A's 5 introduced cards).
    const extraDay1 = await generateLearnDrill({ count: 10, deckId: 'deck-a' }, day1);
    expect(extraDay1.extraPractice).toBe(true);

    // After midnight on Day 2, Deck A's 5 cards are due and daily new-card quota reset to 5.
    expect(await listLearnDecks(day2)).toEqual([
      expect.objectContaining({ id: 'deck-a', dueCount: 5, newRemainingToday: 5 }),
      expect.objectContaining({ id: 'deck-b', dueCount: 0, newCount: 5, newRemainingToday: 5 }),
    ]);

    // Saving the Day 1 extraPractice task on Day 2 (even if it also includes unintroduced cardIds)
    // must not consume Day 2 due reviews or introduce unintroduced cards.
    const snapshot = structuredClone(state.decks);
    const result = await applySessionToLearnCards([{
      type: 'learn-cards',
      extraPractice: true,
      questions: [
        ...extraDay1.questions.map(q => ({ cardId: q.cardId, correct: true })),
        { cardId: 'b-1', correct: true },
      ],
    }], day2);
    expect(result).toEqual({ reviewed: 0 });
    expect(state.decks).toEqual(snapshot);
    expect(await listLearnDecks(day2)).toEqual([
      expect.objectContaining({ id: 'deck-a', dueCount: 5, newIntroducedToday: 0, newRemainingToday: 5 }),
      expect.objectContaining({ id: 'deck-b', dueCount: 0, newCount: 5, newIntroducedToday: 0, newRemainingToday: 5 }),
    ]);
  });

  it('serves due cards without backfilling new cards when daily cap is exhausted, then offers introduced-only extra practice', async () => {
    const now = new Date('2026-03-05T15:00:00.000Z');
    state.decks = [
      {
        id: 'deck-a',
        title: 'Deck A',
        createdAt: '2026-03-01T12:00:00.000Z',
        cards: [
          makeIntroducedCard('due-1', 1, '2026-03-01T12:00:00.000Z', '2026-03-04T12:00:00.000Z'),
          makeIntroducedCard('due-2', 2, '2026-03-01T12:00:00.000Z', '2026-03-05T12:00:00.000Z'),
          ...Array.from({ length: 5 }, (_, idx) => makeNewCard(`a-new-${idx + 1}`, idx + 1)),
        ],
      },
      {
        id: 'deck-c',
        title: 'Deck C (used today quota)',
        createdAt: '2026-03-01T12:00:00.000Z',
        cards: Array.from({ length: 5 }, (_, idx) => makeIntroducedCard(
          `c-${idx + 1}`,
          idx + 1,
          '2026-03-05T10:00:00.000Z',
          '2026-03-06T10:00:00.000Z',
        )),
      },
    ];

    // Deck A has 2 due + 5 new, but daily new cap is already 0 from Deck C -> serves only the 2 due cards.
    const dueDrill = await generateLearnDrill({ count: 10, deckId: 'deck-a' }, now);
    expect(dueDrill.extraPractice).toBe(false);
    expect(dueDrill.questions.map(q => q.cardId)).toEqual(['due-1', 'due-2']);

    const dueResult = await applySessionToLearnCards([{
      type: 'learn-cards',
      extraPractice: false,
      questions: dueDrill.questions.map(q => ({ cardId: q.cardId, correct: true })),
    }], now);
    expect(dueResult).toEqual({ reviewed: 2 });

    // Next drill on Deck A has 0 due and 0 new quota -> extraPractice on only the 2 already-introduced cards.
    const extraDrill = await generateLearnDrill({ count: 10, deckId: 'deck-a' }, now);
    expect(extraDrill.extraPractice).toBe(true);
    expect(extraDrill.questions.map(q => q.cardId).sort()).toEqual(['due-1', 'due-2']);
    expect(extraDrill.questions.every(q => q.isNew === undefined)).toBe(true);
  });

  it('tags unintroduced cards with isNew: true in generateLearnDrill and omits isNew for due cards', async () => {
    const now = new Date('2026-03-05T15:00:00.000Z');
    state.decks = [{
      id: 'deck-mix',
      title: 'Mixed Deck',
      createdAt: '2026-03-01T12:00:00.000Z',
      cards: [
        makeIntroducedCard('due-1', 1, '2026-03-01T12:00:00.000Z', '2026-03-04T12:00:00.000Z'),
        makeNewCard('new-1', 1),
        makeNewCard('new-2', 2),
      ],
    }];

    const drill = await generateLearnDrill({ count: 3 }, now);
    expect(drill.extraPractice).toBe(false);
    expect(drill.questions.map(q => ({ cardId: q.cardId, isNew: q.isNew }))).toEqual([
      { cardId: 'due-1', isNew: undefined },
      { cardId: 'new-1', isNew: true },
      { cardId: 'new-2', isNew: true },
    ]);
  });

  it('introduces unseen cards as fresh scheduled 1 day out without logging failed needs-refresh reviews', async () => {
    const now = new Date('2026-03-05T15:00:00.000Z');
    const expectedNextReview = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
    state.decks = [{
      id: 'deck-intro',
      title: 'Intro Deck',
      createdAt: '2026-03-01T12:00:00.000Z',
      cards: [
        makeNewCard('new-pass', 1),
        makeNewCard('new-miss', 2),
        makeIntroducedCard('due-miss', 3, '2026-03-01T12:00:00.000Z', '2026-03-04T12:00:00.000Z'),
      ],
    }];

    const result = await applySessionToLearnCards([{
      type: 'learn-cards',
      questions: [
        { cardId: 'new-pass', correct: true },
        { cardId: 'new-miss', correct: false },
        { cardId: 'due-miss', correct: false },
      ],
    }], now);
    expect(result).toEqual({ reviewed: 3 });

    const byId = new Map(state.decks[0].cards.map(c => [c.id, c]));
    for (const id of ['new-pass', 'new-miss']) {
      const card = byId.get(id);
      expect(card.firstPracticedAt).toBe(now.toISOString());
      expect(card.review).toMatchObject({
        reviewStage: 0,
        status: 'fresh',
        nextReviewAt: expectedNextReview,
        reviewHistory: [],
      });
    }
    // Existing due cards still record failed recall reviews and flip to needs-refresh.
    const dueMissed = byId.get('due-miss');
    expect(dueMissed.review.status).toBe('needs-refresh');
    expect(dueMissed.review.reviewHistory.at(-1)).toMatchObject({
      date: now.toISOString(),
      passed: false,
    });
  });
});

describe('multi-deck round-robin new-card allocation', () => {
  beforeEach(() => {
    state.decks = [];
    state.lastDeletedAt = null;
    state.sessions = [];
    state.entries = [];
    vi.mocked(getUserTimezone).mockResolvedValue('UTC');
  });

  const makeNewCard = (id, index) => ({
    id,
    prompt: `Prompt ${id}`,
    answer: `Answer ${index}`,
    addedAt: '2026-03-01T12:00:00.000Z',
    firstPracticedAt: null,
    weekCheck: null,
    review: { reviewStage: -1, status: 'fresh', nextReviewAt: '2026-03-01T12:00:00.000Z', verificationPasses: 0, reviewHistory: [] },
  });

  const makeIntroducedCard = (id, index, firstPracticedAt, nextReviewAt) => ({
    id,
    prompt: `Introduced ${id}`,
    answer: `Answer ${index}`,
    addedAt: '2026-03-01T12:00:00.000Z',
    firstPracticedAt,
    weekCheck: null,
    review: {
      reviewStage: 0,
      status: 'fresh',
      nextReviewAt,
      verificationPasses: 1,
      reviewHistory: [],
    },
  });

  it('interleaves 5 new cards across 3 decks (2/2/1) on Day 1, unlocks secondary decks for extra practice, and starts Day 2 with the deck having fewest introduced cards', async () => {
    const day1 = new Date('2026-03-05T15:00:00.000Z');
    const day2 = new Date('2026-03-06T15:00:00.000Z');
    state.decks = [
      {
        id: 'deck-1',
        title: 'Deck 1',
        createdAt: '2026-03-01T10:00:00.000Z',
        cards: Array.from({ length: 6 }, (_, idx) => makeNewCard(`d1-${idx + 1}`, idx + 1)),
      },
      {
        id: 'deck-2',
        title: 'Deck 2',
        createdAt: '2026-03-01T11:00:00.000Z',
        cards: Array.from({ length: 6 }, (_, idx) => makeNewCard(`d2-${idx + 1}`, idx + 1)),
      },
      {
        id: 'deck-3',
        title: 'Deck 3',
        createdAt: '2026-03-01T12:00:00.000Z',
        cards: Array.from({ length: 6 }, (_, idx) => makeNewCard(`d3-${idx + 1}`, idx + 1)),
      },
    ];

    // Day 1: 5 daily new-card slots split 2/2/1 across Deck 1, Deck 2, Deck 3.
    const drillDay1 = await generateLearnDrill({ count: 10 }, day1);
    expect(drillDay1.extraPractice).toBe(false);
    expect(drillDay1.questions.map(q => q.cardId)).toEqual(['d1-1', 'd2-1', 'd3-1', 'd1-2', 'd2-2']);
    expect(drillDay1.questions.every(q => q.isNew === true)).toBe(true);

    await applySessionToLearnCards([{
      type: 'learn-cards',
      questions: drillDay1.questions.map(q => ({ cardId: q.cardId, correct: true })),
    }], day1);

    // Same-day secondary deck launch now serves introduced cards as extra practice instead of null.
    const extraDeck2 = await generateLearnDrill({ count: 10, deckId: 'deck-2' }, day1);
    expect(extraDeck2.extraPractice).toBe(true);
    expect(extraDeck2.questions.map(q => q.cardId)).toEqual(['d2-1', 'd2-2']);

    const extraDeck3 = await generateLearnDrill({ count: 10, deckId: 'deck-3' }, day1);
    expect(extraDeck3.extraPractice).toBe(true);
    expect(extraDeck3.questions.map(q => q.cardId)).toEqual(['d3-1']);

    // Day 2: 5 due cards come first, then 5 new cards start with Deck 3 (1 introduced < 2 introduced).
    const drillDay2 = await generateLearnDrill({ count: 10 }, day2);
    expect(drillDay2.extraPractice).toBe(false);
    const dueIds = drillDay2.questions.filter(q => !q.isNew).map(q => q.cardId);
    const newIds = drillDay2.questions.filter(q => q.isNew).map(q => q.cardId);
    expect(dueIds).toHaveLength(5);
    expect(new Set(dueIds)).toEqual(new Set(['d1-1', 'd2-1', 'd3-1', 'd1-2', 'd2-2']));
    // New cards start with Deck 3, then tie-break Deck 1 before Deck 2 by creation order.
    expect(newIds).toEqual(['d3-2', 'd1-3', 'd2-3', 'd3-3', 'd1-4']);
  });

  it('skips decks with zero new cards and decks that exhaust mid-round without reducing newQuota', async () => {
    const now = new Date('2026-03-05T15:00:00.000Z');
    state.decks = [
      {
        id: 'deck-empty-new',
        title: 'Already Introduced Deck',
        createdAt: '2026-03-01T10:00:00.000Z',
        cards: [
          makeIntroducedCard('e-1', 1, '2026-03-04T12:00:00.000Z', '2026-03-07T12:00:00.000Z'),
        ],
      },
      {
        id: 'deck-small',
        title: 'Small Deck',
        createdAt: '2026-03-01T11:00:00.000Z',
        cards: [makeNewCard('s-1', 1)],
      },
      {
        id: 'deck-large',
        title: 'Large Deck',
        createdAt: '2026-03-01T12:00:00.000Z',
        cards: Array.from({ length: 5 }, (_, idx) => makeNewCard(`l-${idx + 1}`, idx + 1)),
      },
    ];

    const drill = await generateLearnDrill({ count: 10 }, now);
    expect(drill.extraPractice).toBe(false);
    expect(drill.questions.map(q => q.cardId)).toEqual(['s-1', 'l-1', 'l-2', 'l-3', 'l-4']);
  });

  it('keeps overdue due-card priority ahead of round-robin new introductions when count limits newQuota', async () => {
    const now = new Date('2026-03-05T15:00:00.000Z');
    state.decks = [
      {
        id: 'deck-1',
        title: 'Deck 1',
        createdAt: '2026-03-01T10:00:00.000Z',
        cards: [
          makeIntroducedCard('d1-due', 1, '2026-03-01T12:00:00.000Z', '2026-03-04T12:00:00.000Z'),
          makeNewCard('d1-new-1', 2),
          makeNewCard('d1-new-2', 3),
        ],
      },
      {
        id: 'deck-2',
        title: 'Deck 2',
        createdAt: '2026-03-01T11:00:00.000Z',
        cards: [
          makeIntroducedCard('d2-due', 1, '2026-03-01T12:00:00.000Z', '2026-03-03T12:00:00.000Z'),
          makeNewCard('d2-new-1', 2),
        ],
      },
      {
        id: 'deck-3',
        title: 'Deck 3',
        createdAt: '2026-03-01T12:00:00.000Z',
        cards: [
          makeNewCard('d3-new-1', 1),
        ],
      },
    ];

    // count=4: 2 due cards first (d2-due is more overdue than d1-due), then 2 new slots:
    // Deck 3 has 0 introduced (first), then Deck 1 and Deck 2 tie at 1 introduced (Deck 1 earlier createdAt).
    const drill = await generateLearnDrill({ count: 4 }, now);
    expect(drill.extraPractice).toBe(false);
    expect(drill.questions.map(q => q.cardId)).toEqual(['d2-due', 'd1-due', 'd3-new-1', 'd1-new-1']);
  });

  it('keeps single-deck deckId drills scoped to that deck while enforcing DAILY_NEW_CARD_CAP', async () => {
    const now = new Date('2026-03-05T15:00:00.000Z');
    state.decks = [
      {
        id: 'deck-1',
        title: 'Deck 1',
        createdAt: '2026-03-01T10:00:00.000Z',
        cards: Array.from({ length: 7 }, (_, idx) => makeNewCard(`d1-${idx + 1}`, idx + 1)),
      },
      {
        id: 'deck-2',
        title: 'Deck 2',
        createdAt: '2026-03-01T11:00:00.000Z',
        cards: Array.from({ length: 7 }, (_, idx) => makeNewCard(`d2-${idx + 1}`, idx + 1)),
      },
    ];

    const singleDeckDrill = await generateLearnDrill({ count: 10, deckId: 'deck-2' }, now);
    expect(singleDeckDrill.extraPractice).toBe(false);
    expect(singleDeckDrill.questions).toHaveLength(DAILY_NEW_CARD_CAP);
    expect(singleDeckDrill.questions.map(q => q.cardId)).toEqual(['d2-1', 'd2-2', 'd2-3', 'd2-4', 'd2-5']);
  });
});
