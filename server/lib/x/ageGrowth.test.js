import { describe, expect, it } from 'vitest';
import { computeAgeGrowth, observationView } from './ageGrowth.js';

const publishedAt = '2026-01-01T00:00:00Z';
const publishedMs = Date.parse(publishedAt);
const nowMs = publishedMs + 200 * 3_600_000;
const posts = ['1', '2', '3'].map(remoteId => ({ remoteId, body: `Example ${remoteId}`, remoteCreatedAt: publishedAt }));
const row = (remoteId, ageHours, source, impressions, extra = {}) => observationView({ id: `${remoteId}-${ageHours}-${source}`, remote_id: remoteId,
  published_at: publishedAt, observed_at: new Date(publishedMs + ageHours * 3_600_000).toISOString(), source, impressions, ...extra });

function cohort(result, source, targetHours) {
  return result.cohorts.find(item => item.source === source && item.targetHours === targetHours);
}

describe('age-matched growth', () => {
  it('chooses one nearest actual observation per post and source, preserves zero and omits missing/zero-denominator rates', () => {
    const result = computeAgeGrowth({ posts, nowMs, observations: [
      row('1', 0.5, 'manual', 30, { bookmarks: 9 }), row('1', 1.1, 'manual', 100, { bookmarks: 3, replies: 0 }),
      row('2', 1, 'manual', 0, { bookmarks: 4 }), row('3', 1, 'manual', 200, { reposts: 4 }),
      row('1', 1, 'browser-profile', 300), row('1', 1.1, 'browser-latest', 999),
      row('1', 26, 'manual', 1200), row('2', 45, 'manual', 880), row('3', 55, 'manual', 990),
      row('1', 12, 'manual', 190), row('unknown', 1, 'manual', 999),
      row('2', -1, 'manual', 999), row('3', 201, 'manual', 999),
    ] });
    const manual = cohort(result, 'manual', 1);
    expect(manual.sampleCount).toBe(3);
    expect(manual.medianImpressions).toBe(100);
    expect(manual.rates).toEqual({ replies: { median: 0, count: 1 }, reposts: { median: 2, count: 1 }, bookmarks: { median: 3, count: 1 } });
    expect(manual.samples.find(item => item.remoteId === '1')).toMatchObject({ ageHours: 1.1, bookmarks: 3, replies: 0 });
    expect(cohort(result, 'browser', 1)).toMatchObject({ sampleCount: 1, medianImpressions: 300, rates: { bookmarks: { median: null, count: 0 } } });
    expect(cohort(result, 'manual', 24).samples[0].ageHours).toBe(26);
    expect(cohort(result, 'manual', 48).samples[0].ageHours).toBe(45);
    expect(result.recent.some(item => item.ageHours === 55)).toBe(true); // actual record outside cohort
    expect(result.recent.some(item => item.ageHours < 0 || item.ageHours > 200)).toBe(false);
  });

  it('never pretends current post counters are historic, keeps explicit unknowns and deterministic ties', () => {
    const result = computeAgeGrowth({ posts: posts.map(post => ({ ...post, impressions: 999 })), observations: [], nowMs });
    expect(result.cohorts.every(item => item.sampleCount === 0 && item.medianImpressions === null)).toBe(true);
    const tie = computeAgeGrowth({ posts, nowMs, observations: [row('1', 0.75, 'manual', 4), row('1', 1.25, 'manual', null, { replies: 0 })] });
    expect(cohort(tie, 'manual', 1)).toMatchObject({ sampleCount: 1, impressionsCount: 0, medianImpressions: null, samples: [{ ageHours: 1.25, impressions: null, replies: 0 }] });
  });
});
