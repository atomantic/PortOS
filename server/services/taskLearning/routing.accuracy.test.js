/**
 * routing.accuracy.test.js
 *
 * Behavior of routing.js accuracy and confidence views. Split from taskLearning.test.js (#16214); shared mocks live in
 * taskLearning.testFixtures.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.mock factories are hoisted above imports; the shared fixtures module is
// loaded the same way.
const fx = await vi.hoisted(() => import('./taskLearning.testFixtures.js'));
const { makeLearningData } = fx;

vi.mock('fs/promises', () => fx.fsPromisesFactory());
vi.mock('fs', () => fx.fsFactory());
// Mock cos.js to avoid circular dependency
vi.mock('../cos/cos.js', () => ({}));
vi.mock('../cos/cosEvents.js', () => fx.cosEventsFactory());
vi.mock('../../lib/fileUtils.js', () => fx.fileUtilsFactory());

import { readFile } from 'fs/promises';
import { clearLearningCache } from './store.js';
import { summarizeRoutingAccuracy, getTaskTypeConfidence, summarizeConfidenceLevels } from './routing.js';

const adviceFor = (overrides) => Object.fromEntries(
  summarizeRoutingAccuracy(makeLearningData(overrides)).matrix.map((entry) => [entry.taskType, entry.suggestion])
);

describe('TaskLearning - summarizeRoutingAccuracy', () => {
  it('should return routing accuracy matrix with misroutes', () => {
    const data = makeLearningData({
      routingAccuracy: {
        'self-improve:ui': {
          light: { succeeded: 1, failed: 9, lastAttempt: '2026-01-25T00:00:00.000Z' },
          heavy: { succeeded: 8, failed: 2, lastAttempt: '2026-01-26T00:00:00.000Z' }
        },
        'user-task': {
          medium: { succeeded: 15, failed: 3, lastAttempt: '2026-01-26T00:00:00.000Z' }
        }
      }
    });
    const result = summarizeRoutingAccuracy(data);

    expect(result.matrix).toHaveLength(2);
    expect(result.totalMisroutes).toBe(1); // self-improve:ui on light (10% success, 10 attempts)

    // Check misroutes
    expect(result.misroutes).toHaveLength(1);
    expect(result.misroutes[0].taskType).toBe('self-improve:ui');
    expect(result.misroutes[0].tier).toBe('light');
    expect(result.misroutes[0].successRate).toBe(10);

    // Check tier overview
    expect(result.tierOverview.length).toBeGreaterThan(0);
  });

  it('should return empty results when no routing data exists', () => {
    const result = summarizeRoutingAccuracy(makeLearningData());

    expect(result.matrix).toHaveLength(0);
    expect(result.misroutes).toHaveLength(0);
    expect(result.totalMisroutes).toBe(0);
  });

  it('should sort matrix tiers by success rate descending', () => {
    const data = makeLearningData({
      routingAccuracy: {
        'user-task': {
          light: { succeeded: 1, failed: 4, lastAttempt: '2026-01-25T00:00:00.000Z' },
          medium: { succeeded: 3, failed: 2, lastAttempt: '2026-01-25T00:00:00.000Z' },
          heavy: { succeeded: 9, failed: 1, lastAttempt: '2026-01-26T00:00:00.000Z' }
        }
      }
    });
    const result = summarizeRoutingAccuracy(data);

    const tiers = result.matrix[0].tiers;
    expect(tiers[0].tier).toBe('heavy');   // 90%
    expect(tiers[1].tier).toBe('medium');  // 60%
    expect(tiers[2].tier).toBe('light');   // 20%
  });

  it('reports the learned tier advice per task type, and omits it where history says nothing', () => {
    const data = makeLearningData({
      byTaskType: {
        'self-improve:ui': {
          completed: 20, succeeded: 8, failed: 12,
          totalDurationMs: 2000000, avgDurationMs: 100000,
          successRate: 40
        }
      },
      routingAccuracy: {
        'self-improve:ui': {
          light: { succeeded: 1, failed: 9, lastAttempt: '2026-01-25T00:00:00.000Z' },
          heavy: { succeeded: 7, failed: 3, lastAttempt: '2026-01-26T00:00:00.000Z' }
        },
        'user-task': {
          medium: { succeeded: 2, failed: 0, lastAttempt: '2026-01-26T00:00:00.000Z' }
        }
      }
    });
    const result = summarizeRoutingAccuracy(data);
    const byType = Object.fromEntries(result.matrix.map((entry) => [entry.taskType, entry]));

    expect(byType['self-improve:ui'].suggestion.avoidTiers).toContain('light');
    expect(byType['user-task'].suggestion).toBeUndefined();
  });

  it('suggests the lightest tier at 80%+ over 3+ runs and avoids tiers under 40%, never Ultra', () => {
    const data = makeLearningData({
      routingAccuracy: {
        'user-task': {
          ultra: { succeeded: 20, failed: 0 },
          heavy: { succeeded: 10, failed: 0 },
          medium: { succeeded: 4, failed: 1 }, // exactly 80%
          light: { succeeded: 2, failed: 0 }, // too few attempts
          default: { succeeded: 1, failed: 2 } // 33%
        },
        'external/untyped': { light: { succeeded: 9, failed: 0 } },
        'ultra-only': { ultra: { succeeded: 20, failed: 0 } }
      }
    });
    const byType = Object.fromEntries(summarizeRoutingAccuracy(data).matrix.map((entry) => [entry.taskType, entry]));

    expect(byType['user-task'].suggestion).toMatchObject({ tier: 'medium', avoidTiers: ['default'] });
    expect(byType['external/untyped'].suggestion).toBeUndefined();
    expect(byType['ultra-only'].suggestion).toBeUndefined();
  });

  it('names the best 60%+ tier beside a misroute, and none when the best other tier is at 50%', () => {
    const cell = (succeeded, total) => ({ succeeded, failed: total - succeeded });
    const byType = adviceFor({
      routingAccuracy: {
        alternative: { light: cell(2, 10), medium: cell(7, 10) },
        'too-weak': { light: cell(2, 10), medium: cell(5, 10) }
      }
    });
    expect(byType.alternative).toMatchObject({ tier: 'medium', avoidTiers: ['light'] });
    expect(byType['too-weak']).toMatchObject({ tier: null, avoidTiers: ['light'] });
  });

  // The #2617 recovery gate: all-time rates have no recency window of their own.
  it('drops a stale avoid once the task type recovers, keeping it while the tier failed recently', () => {
    const ring = (length) => Array.from({ length }, () => ({ t: new Date().toISOString(), s: true }));
    const failedAt = (ageDays) => ({ 'tool-error': { recent: [{
      taskType: 'x', modelTier: 'default', recordedAt: new Date(Date.now() - ageDays * 86400000).toISOString()
    }] } });
    const advice = (window, failureSignatures = {}) => adviceFor({
      byTaskType: { x: { completed: 90, succeeded: 30, failed: 60, successRate: 33, recentOutcomes: ring(window) } },
      routingAccuracy: { x: { default: { succeeded: 30, failed: 60 } } },
      failureSignatures
    }).x;

    expect(advice(30)).toBeUndefined();
    expect(advice(30, failedAt(60))).toBeUndefined();
    expect(advice(30, failedAt(1))).toMatchObject({ tier: null, avoidTiers: ['default'] });
    expect(advice(4)).toMatchObject({ avoidTiers: ['default'] }); // window too thin to trust
  });

  it('counts user-picked model runs as evidence without ever naming them', () => {
    const cell = (succeeded, total) => ({ succeeded, failed: total - succeeded });
    const old = new Date(Date.now() - 45 * 86400000).toISOString();
    const byType = adviceFor({
      byTaskType: { x: { completed: 20, succeeded: 11, failed: 9, recentOutcomes: Array.from({ length: 10 }, () => ({ t: new Date().toISOString(), s: true })) } },
      routingAccuracy: {
        x: { 'user-specified': cell(9, 10), light: cell(2, 10) }, // proven: no recovery gate
        y: { 'user-specified': cell(0, 19), light: cell(5, 8) } // failing: names the 60%+ tier
      },
      failureSignatures: { 'tool-error': { recent: [{ taskType: 'x', modelTier: 'light', recordedAt: old }] } }
    });
    expect(byType.x).toMatchObject({ tier: null, avoidTiers: ['light'] });
    expect(byType.y).toMatchObject({ tier: 'light', avoidTiers: [] });
  });

  it('sums retired tier names into the tier they resolve to before applying thresholds', () => {
    const byType = adviceFor({
      routingAccuracy: { x: { high: { succeeded: 0, failed: 5 }, heavy: { succeeded: 50, failed: 0 } } }
    });
    expect(byType.x).toMatchObject({ tier: 'heavy', avoidTiers: [] });
  });

  it('lists a misrouted Ultra under avoid and never advises the local-only tiers', () => {
    const byType = adviceFor({
      routingAccuracy: {
        'bad-ultra': { ultra: { succeeded: 0, failed: 5 } },
        'local-only': { minimal: { succeeded: 9, failed: 0 }, low: { succeeded: 0, failed: 9 } }
      }
    });
    expect(byType['bad-ultra']).toMatchObject({ tier: null, avoidTiers: ['ultra'] });
    expect(byType['local-only']).toBeUndefined();
  });

  it('advises only pinnable tiers: retired thinking-level names map to their tier, user-specified never appears', () => {
    const outcome = { completed: 15, succeeded: 12, failed: 3, totalDurationMs: 1500000, avgDurationMs: 100000, successRate: 80 };
    const data = makeLearningData({
      byTaskType: { 'legacy-high': outcome, 'pinned-only': outcome },
      routingAccuracy: {
        'legacy-high': { high: { succeeded: 9, failed: 1, lastAttempt: '2026-01-26T00:00:00.000Z' } },
        'pinned-only': { 'user-specified': { succeeded: 9, failed: 1, lastAttempt: '2026-01-26T00:00:00.000Z' } }
      }
    });
    const result = summarizeRoutingAccuracy(data);
    const byType = Object.fromEntries(result.matrix.map((entry) => [entry.taskType, entry]));

    expect(byType['legacy-high'].suggestion.tier).toBe('heavy');
    expect(byType['pinned-only'].suggestion).toBeUndefined();
    // History is kept verbatim — only the advice is normalized.
    expect(byType['legacy-high'].tiers[0].tier).toBe('high');
  });
});

describe('TaskLearning - getTaskTypeConfidence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearLearningCache();
  });

  it('should return "new" tier for unknown task type with no data', async () => {
    const data = makeLearningData({ byTaskType: {} });
    readFile.mockResolvedValue(JSON.stringify(data));

    const result = await getTaskTypeConfidence('unknown-type');
    expect(result.tier).toBe('new');
    expect(result.autoApprove).toBe(true);
    expect(result.completed).toBe(0);
    expect(result.successRate).toBeNull();
  });

  it('should return "new" tier when completed < minSamples (default 5)', async () => {
    const data = makeLearningData({
      byTaskType: { 'sparse-type': { completed: 3, succeeded: 3, failed: 0, successRate: 100 } }
    });
    readFile.mockResolvedValue(JSON.stringify(data));

    const result = await getTaskTypeConfidence('sparse-type');
    expect(result.tier).toBe('new');
    expect(result.autoApprove).toBe(true);
  });

  it('should return "high" tier when successRate >= 80 and enough samples', async () => {
    const data = makeLearningData({
      byTaskType: { 'reliable-type': { completed: 20, succeeded: 18, failed: 2, successRate: 90 } }
    });
    readFile.mockResolvedValue(JSON.stringify(data));

    const result = await getTaskTypeConfidence('reliable-type');
    expect(result.tier).toBe('high');
    expect(result.autoApprove).toBe(true);
    expect(result.successRate).toBe(90);
  });

  it('should return "medium" tier when successRate is between 50 and 80', async () => {
    const data = makeLearningData({
      byTaskType: { 'ok-type': { completed: 10, succeeded: 6, failed: 4, successRate: 60 } }
    });
    readFile.mockResolvedValue(JSON.stringify(data));

    const result = await getTaskTypeConfidence('ok-type');
    expect(result.tier).toBe('medium');
    expect(result.autoApprove).toBe(true);
  });

  it('should return "low" tier when successRate < 50 and enough samples', async () => {
    const data = makeLearningData({
      byTaskType: { 'flaky-type': { completed: 10, succeeded: 3, failed: 7, successRate: 30 } }
    });
    readFile.mockResolvedValue(JSON.stringify(data));

    const result = await getTaskTypeConfidence('flaky-type');
    expect(result.tier).toBe('low');
    expect(result.autoApprove).toBe(false);
  });

  it('should respect threshold overrides', async () => {
    const data = makeLearningData({
      byTaskType: { 'borderline': { completed: 10, succeeded: 7, failed: 3, successRate: 70 } }
    });
    readFile.mockResolvedValue(JSON.stringify(data));

    // With default thresholds (high=80), 70% is medium
    const defaultResult = await getTaskTypeConfidence('borderline');
    expect(defaultResult.tier).toBe('medium');

    clearLearningCache();
    readFile.mockResolvedValue(JSON.stringify(data));

    // With lowered highThreshold=60, 70% becomes high
    const overrideResult = await getTaskTypeConfidence('borderline', { highThreshold: 60 });
    expect(overrideResult.tier).toBe('high');
  });

  it('should respect minSamples override', async () => {
    const data = makeLearningData({
      byTaskType: { 'small-sample': { completed: 3, succeeded: 3, failed: 0, successRate: 100 } }
    });
    readFile.mockResolvedValue(JSON.stringify(data));

    // With minSamples=2, 3 completions is enough to classify
    const result = await getTaskTypeConfidence('small-sample', { minSamples: 2 });
    expect(result.tier).toBe('high');
    expect(result.autoApprove).toBe(true);
  });
});

describe('TaskLearning - summarizeConfidenceLevels', () => {
  it('should group task types into correct tiers', () => {
    const data = makeLearningData({
      byTaskType: {
        'high-type':   { completed: 10, succeeded: 9, failed: 1, successRate: 90 },
        'medium-type': { completed: 10, succeeded: 6, failed: 4, successRate: 60 },
        'low-type':    { completed: 10, succeeded: 3, failed: 7, successRate: 30 },
        'new-type':    { completed: 2,  succeeded: 2, failed: 0, successRate: 100 }
      }
    });
    const result = summarizeConfidenceLevels(data);
    expect(result.levels.high.map(t => t.taskType)).toContain('high-type');
    expect(result.levels.medium.map(t => t.taskType)).toContain('medium-type');
    expect(result.levels.low.map(t => t.taskType)).toContain('low-type');
    expect(result.levels.new.map(t => t.taskType)).toContain('new-type');
  });

  it('should return correct summary counts', () => {
    const data = makeLearningData({
      byTaskType: {
        'h1': { completed: 10, succeeded: 9, failed: 1, successRate: 90 },
        'h2': { completed: 10, succeeded: 8, failed: 2, successRate: 80 },
        'm1': { completed: 10, succeeded: 6, failed: 4, successRate: 60 },
        'l1': { completed: 10, succeeded: 3, failed: 7, successRate: 30 }
      }
    });
    const result = summarizeConfidenceLevels(data, { enabled: true });
    expect(result.summary.high).toBe(2);
    expect(result.summary.medium).toBe(1);
    expect(result.summary.low).toBe(1);
    expect(result.summary.total).toBe(4);
    expect(result.gateEnabled).toBe(true);
    expect(result.summary.requireApproval).toBe(1);
  });

  it('reports a low tier without counting it as held while the gate is off', () => {
    const data = makeLearningData({
      byTaskType: { 'l1': { completed: 10, succeeded: 3, failed: 7, successRate: 30 } }
    });
    for (const config of [undefined, {}, { enabled: false }, { highThreshold: 90 }]) {
      const result = summarizeConfidenceLevels(data, config);
      expect(result.gateEnabled).toBe(false);
      expect(result.summary.low).toBe(1);
      expect(result.summary.requireApproval).toBe(0);
    }
  });

  it('should sort tiers by successRate descending', () => {
    const data = makeLearningData({
      byTaskType: {
        'a': { completed: 10, succeeded: 8, failed: 2, successRate: 80 },
        'b': { completed: 10, succeeded: 9, failed: 1, successRate: 90 },
        'c': { completed: 10, succeeded: 8, failed: 2, successRate: 80 }
      }
    });
    const result = summarizeConfidenceLevels(data);
    const highRates = result.levels.high.map(t => t.successRate);
    expect(highRates).toEqual([...highRates].sort((a, b) => b - a));
  });

  it('should reflect threshold overrides in returned thresholds', () => {
    const data = makeLearningData({ byTaskType: {} });
    const result = summarizeConfidenceLevels(data, { highThreshold: 90, lowThreshold: 60, minSamples: 3 });
    expect(result.thresholds).toEqual({ highThreshold: 90, lowThreshold: 60, minSamples: 3 });
  });

  it('should return empty levels when no task types exist', () => {
    const data = makeLearningData({ byTaskType: {} });
    const result = summarizeConfidenceLevels(data);
    expect(result.summary.total).toBe(0);
    expect(result.levels.high).toHaveLength(0);
    expect(result.levels.low).toHaveLength(0);
  });
});
