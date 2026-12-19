import { describe, expect, it } from 'vitest';
import {
  BATCH_REVIEW_SIZE,
  BREAKOUT_WINDOW_MS,
  collectTagSuggestions,
  computeBatchReview,
  computeFollowerDelta,
  computeMedian,
  detectBreakoutPosts,
  matchDraftsToPosts,
} from './growth.js';

describe('computeMedian', () => {
  it('computes odd and even medians while ignoring missing or invalid values', () => {
    expect(computeMedian([])).toBeNull();
    expect(computeMedian([null, undefined, -5, Number.NaN])).toBeNull();
    expect(computeMedian([300, 100, 200])).toBe(200);
    expect(computeMedian([100, 200, 300, 400])).toBe(250);
  });
});

describe('matchDraftsToPosts', () => {
  it('matches opened drafts to newly synced original posts by text and ignores replies or older posts', () => {
    const drafts = [
      { id: 'd1', body: 'Shipping our new local feedback loop for X drafting https://example.com/post', createdAt: '2026-08-05T10:00:00.000Z', updatedAt: '2026-08-05T10:05:00.000Z' },
      { id: 'd2', body: 'Three lessons from running local agents every night for a month', createdAt: '2026-08-05T11:00:00.000Z', updatedAt: '2026-08-05T11:05:00.000Z' },
      { id: 'd3', body: 'Brand new draft not yet posted', createdAt: '2026-08-05T12:00:00.000Z', updatedAt: '2026-08-05T12:05:00.000Z' },
    ];
    const posts = [
      // URL replaced by t.co on X
      { remoteId: '101', kind: 'post', body: 'Shipping our new local feedback loop for X drafting https://t.co/abc123', remoteCreatedAt: '2026-08-05T10:10:00.000Z' },
      // Reply should never match
      { remoteId: '102', kind: 'reply', body: 'Three lessons from running local agents every night for a month', remoteCreatedAt: '2026-08-05T11:10:00.000Z' },
      // Older post before draft creation should never match
      { remoteId: '103', kind: 'post', body: 'Three lessons from running local agents every night for a month', remoteCreatedAt: '2026-08-04T09:00:00.000Z' },
      // Minor edit after opening in compose (high token overlap)
      { remoteId: '104', kind: 'post', body: 'Three lessons from running local agents every single night for a month', remoteCreatedAt: '2026-08-05T11:12:00.000Z' },
    ];

    expect(matchDraftsToPosts({ drafts, posts })).toEqual([
      { draftId: 'd1', remoteId: '101' },
      { draftId: 'd2', remoteId: '104' },
    ]);
  });

  it('skips posts already linked to another draft and matches one-to-one', () => {
    const drafts = [
      { id: 'd1', body: 'Local-first developer tools win on speed', createdAt: '2026-08-05T10:00:00.000Z' },
      { id: 'd2', body: 'Local-first developer tools win on speed', createdAt: '2026-08-05T10:01:00.000Z' },
    ];
    const posts = [
      { remoteId: '201', kind: 'post', body: 'Local-first developer tools win on speed', remoteCreatedAt: '2026-08-05T10:05:00.000Z' },
      { remoteId: '202', kind: 'post', body: 'Local-first developer tools win on speed', remoteCreatedAt: '2026-08-05T10:06:00.000Z' },
    ];

    expect(matchDraftsToPosts({ drafts, posts, alreadyLinkedRemoteIds: new Set(['201']) })).toEqual([
      { draftId: 'd2', remoteId: '202' },
    ]);
  });
});

describe('detectBreakoutPosts', () => {
  const nowMs = Date.parse('2026-08-10T12:00:00.000Z');
  const hoursAgo = (hours) => new Date(nowMs - hours * 3_600_000).toISOString();

  it('flags originals >= 5x median within 48h and excludes replies and older posts', () => {
    const posts = [
      { id: 'p1', remoteId: '1', kind: 'post', body: 'Baseline 1', impressions: 200, remoteCreatedAt: hoursAgo(96) },
      { id: 'p2', remoteId: '2', kind: 'post', body: 'Baseline 2', impressions: 220, remoteCreatedAt: hoursAgo(72) },
      { id: 'p3', remoteId: '3', kind: 'post', body: 'Baseline 3', impressions: 180, remoteCreatedAt: hoursAgo(60) },
      { id: 'p4', remoteId: '4', kind: 'post', body: 'Old viral post', impressions: 5000, remoteCreatedAt: hoursAgo(50) },
      { id: 'p5', remoteId: '5', kind: 'reply', body: 'Fresh viral reply', impressions: 9000, remoteCreatedAt: hoursAgo(4) },
      { id: 'p6', remoteId: '6', kind: 'post', body: 'Fresh breakout post', impressions: 1500, remoteCreatedAt: hoursAgo(12) },
    ];
    const draftsByRemoteId = new Map([
      ['6', { id: 'd6', pillar: 'build-in-public', format: 'demo', hookType: 'metric' }],
    ]);

    const result = detectBreakoutPosts({ posts, draftsByRemoteId, nowMs });
    // Originals impressions sorted: [180, 200, 220, 1500, 5000] -> median = 220 -> 5x = 1100
    expect(result.originalsCount).toBe(5);
    expect(result.medianImpressions).toBe(220);
    expect(result.breakouts).toHaveLength(1);
    expect(result.breakouts[0]).toMatchObject({
      remoteId: '6',
      impressions: 1500,
      multiplier: 6.8,
      ageHours: 12,
      draft: { id: 'd6', pillar: 'build-in-public', format: 'demo', hookType: 'metric' },
    });
  });

  it('returns no breakouts when fewer than 3 originals have impressions or median is zero', () => {
    const twoPosts = [
      { id: 'p1', remoteId: '1', kind: 'post', impressions: 100, remoteCreatedAt: hoursAgo(2) },
      { id: 'p2', remoteId: '2', kind: 'post', impressions: 5000, remoteCreatedAt: hoursAgo(1) },
    ];
    expect(detectBreakoutPosts({ posts: twoPosts, nowMs }).breakouts).toEqual([]);

    const zeroMedian = [
      { id: 'p1', remoteId: '1', kind: 'post', impressions: 0, remoteCreatedAt: hoursAgo(10) },
      { id: 'p2', remoteId: '2', kind: 'post', impressions: 0, remoteCreatedAt: hoursAgo(8) },
      { id: 'p3', remoteId: '3', kind: 'post', impressions: 50, remoteCreatedAt: hoursAgo(2) },
    ];
    expect(detectBreakoutPosts({ posts: zeroMedian, nowMs }).breakouts).toEqual([]);
    expect(BREAKOUT_WINDOW_MS).toBe(48 * 60 * 60 * 1000);
  });
});

describe('computeBatchReview', () => {
  it('groups originals into batches of 30 with median, outliers, and tag breakdowns', () => {
    const posts = Array.from({ length: 35 }, (_, i) => ({
      id: `p-${i + 1}`,
      remoteId: String(1000 + i + 1),
      kind: 'post',
      body: `Original post ${i + 1}`,
      impressions: i === 5 ? 1200 : i === 10 ? 500 : 100,
      remoteCreatedAt: new Date(Date.UTC(2026, 7, 1, i)).toISOString(),
    }));
    // Add replies to ensure they are excluded from the 30-original batch count.
    posts.push({ id: 'r-1', remoteId: '9999', kind: 'reply', body: 'Reply', impressions: 9999, remoteCreatedAt: new Date(Date.UTC(2026, 7, 2)).toISOString() });

    const draftsByRemoteId = new Map([
      ['1006', { id: 'd6', pillar: 'shipping', format: 'demo', hookType: 'metric' }],
      ['1011', { id: 'd11', pillar: 'shipping', format: 'thread', hookType: 'story' }],
      ['1001', { id: 'd1', pillar: 'thoughts', format: 'thread', hookType: 'contrarian' }],
    ]);

    const review = computeBatchReview({ posts, draftsByRemoteId });
    expect(review.batchSize).toBe(BATCH_REVIEW_SIZE);
    expect(review.totalOriginals).toBe(35);
    expect(review.completedBatches).toBe(1);
    expect(review.nextBatchProgress).toEqual({ count: 5, target: 30 });
    expect(review.batches).toHaveLength(1);

    const [batch] = review.batches;
    expect(batch.batchNumber).toBe(1);
    expect(batch.postCount).toBe(30);
    expect(batch.medianImpressions).toBe(100);
    expect(batch.taggedCount).toBe(3);
    expect(batch.outliers.map((o) => ({ remoteId: o.remoteId, isBreakout: o.isBreakout }))).toEqual([
      { remoteId: '1006', isBreakout: true },
      { remoteId: '1011', isBreakout: true },
    ]);
    expect(batch.byPillar).toEqual([
      { tag: 'shipping', count: 2, medianImpressions: 850, avgImpressions: 850, maxImpressions: 1200 },
      { tag: 'thoughts', count: 1, medianImpressions: 100, avgImpressions: 100, maxImpressions: 100 },
    ]);
    expect(batch.byFormat).toEqual([
      { tag: 'demo', count: 1, medianImpressions: 1200, avgImpressions: 1200, maxImpressions: 1200 },
      { tag: 'thread', count: 2, medianImpressions: 300, avgImpressions: 300, maxImpressions: 500 },
    ]);
  });
});

describe('computeFollowerDelta & collectTagSuggestions', () => {
  it('computes deltas across daily snapshots and deduplicates tag suggestions', () => {
    expect(computeFollowerDelta([])).toBeNull();
    expect(computeFollowerDelta([{ date: '2026-08-05', followers: 100, following: 50, postCount: 20 }])).toBeNull();

    expect(computeFollowerDelta([
      { date: '2026-08-07', followers: 140, following: 55, postCount: 26 },
      { date: '2026-08-06', followers: 125, following: 52, postCount: 23 },
      { date: '2026-08-05', followers: 100, following: 50, postCount: 20 },
    ])).toEqual({
      followers: 40,
      following: 5,
      postCount: 6,
      sinceDate: '2026-08-05',
      previousFollowersDelta: 15,
    });

    expect(collectTagSuggestions([
      { pillar: 'shipping', format: 'demo', hookType: 'metric' },
      { pillar: 'ai', format: 'demo', hookType: null },
    ])).toEqual({
      pillars: ['ai', 'shipping'],
      formats: ['demo'],
      hookTypes: ['metric'],
    });
  });
});
