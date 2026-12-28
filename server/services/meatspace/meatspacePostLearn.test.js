import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = { decks: [] };

vi.mock('../../lib/fileUtils.js', () => ({
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  PATHS: { meatspace: '/tmp/test-meatspace' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  readJSONFile: vi.fn(() => Promise.resolve({ decks: structuredClone(state.decks) })),
}));

vi.mock('../userTimezone.js', () => ({
  getUserTimezone: vi.fn().mockResolvedValue('UTC'),
}));

import { getLearnMetrics } from './meatspacePostLearn.js';

describe('meatspacePostLearn retention window upper bounds', () => {
  beforeEach(() => {
    state.decks = [];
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
