import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getLearningSummary,
  getPerformanceSummary,
  summarizeTaskTypes
} from './performance.js';
import { loadLearningData } from './store.js';

// Stub ONLY the persistence + log surface of the store; every pure helper
// (computeEffectiveSuccessRate, computeWindowedStats, isSandboxedTaskType, …)
// stays real so the decision tests exercise the actual windowed-rate math.
vi.mock('./store.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, loadLearningData: vi.fn(), emitLog: vi.fn() };
});

// ---------------------------------------------------------------------------
// Effective (windowed) success rate in decisions — issue #2617.
//
// The issue's failure scenario: a task type accrues 40 failures during a
// since-fixed bug, then succeeds 15 straight. Lifetime rate ≈ 27%, windowed
// rate = 100%. Every decision below must read the windowed rate once the ring
// has ≥5 windowed samples, and fall back to lifetime behavior when it doesn't.
// ---------------------------------------------------------------------------

// A recent outcome ring ending now, oldest first.
const ring = (results, now = Date.now()) =>
  results.map((s, i) => ({ t: new Date(now - (results.length - i) * 60000).toISOString(), s }));

// Lifetime-poor / recently-recovered bucket (the issue's scenario).
const recoveredMetrics = () => ({
  completed: 55, succeeded: 15, failed: 40, successRate: 27,
  lastCompleted: new Date().toISOString(),
  avgDurationMs: 60000,
  recentOutcomes: ring(Array(15).fill(true))
});

// Still-broken bucket: poor lifetime AND poor recent window.
const stillFailingMetrics = () => ({
  completed: 20, succeeded: 2, failed: 18, successRate: 10,
  lastCompleted: new Date().toISOString(),
  recentOutcomes: ring(Array(8).fill(false))
});

const learningWith = (byTaskType) => ({
  byTaskType,
  failureSignatures: {},
  totals: { completed: 0, succeeded: 0, failed: 0, totalDurationMs: 0, avgDurationMs: 0 }
});

describe('windowed-rate decisions (issue #2617)', () => {
  beforeEach(() => {
    vi.mocked(loadLearningData).mockReset();
  });

  describe('getPerformanceSummary', () => {
    it('classifies a recovered type as a top performer, not needs-attention/skipped', async () => {
      loadLearningData.mockResolvedValue(learningWith({
        'recovered': recoveredMetrics(),
        'still-broken': stillFailingMetrics()
      }));
      const summary = await getPerformanceSummary();
      expect(summary.topPerformers.map(e => e.taskType)).toContain('recovered');
      expect(summary.needsAttention.map(e => e.taskType)).not.toContain('recovered');
      expect(summary.skipped.map(e => e.taskType)).not.toContain('recovered');
      expect(summary.skipped.map(e => e.taskType)).toContain('still-broken');
    });

    it('starts alert evidence after correction without erasing learning history', async () => {
      const now = Date.now();
      const at = new Date(now - 60_000).toISOString();
      const old = Array.from({ length: 30 }, () => ({ t: at, s: false }));
      const metrics = { ...stillFailingMetrics(), recentOutcomes: [...old] };
      loadLearningData.mockResolvedValue(learningWith({ example: metrics }));
      const options = { sinceByTaskType: { example: at } };
      expect((await getPerformanceSummary(options)).needsAttention).toEqual([]);
      metrics.recentOutcomes.push({ t: 'unknown', s: false });
      metrics.recentOutcomes.push(...Array.from({ length: 4 }, () => ({ t: new Date(now).toISOString(), s: false })));
      expect((await getPerformanceSummary(options)).needsAttention).toEqual([]);
      metrics.recentOutcomes.push({ t: new Date(now).toISOString(), s: false });
      expect((await getPerformanceSummary(options)).needsAttention).toEqual([
        expect.objectContaining({ taskType: 'example', successRate: 0, windowedCompleted: 5 })
      ]);
      expect(metrics.recentOutcomes.slice(0, 30)).toEqual(old);
      expect((await getPerformanceSummary({ since: new Date(now).toISOString() })).needsAttention).toEqual([]);
    });

    it('pairs a windowed rate with its own sample count (evidence pairing for alerts/UI)', async () => {
      // Healthy lifetime (200 runs) hit by a 6-failure burst: the windowed 0%
      // must travel with windowedCompleted=6, not the 200 lifetime completions.
      loadLearningData.mockResolvedValue(learningWith({
        'healthy-burst': {
          completed: 200, succeeded: 190, failed: 10, successRate: 95,
          lastCompleted: new Date().toISOString(), avgDurationMs: 60000,
          recentOutcomes: ring(Array(6).fill(false))
        }
      }));
      const summary = await getPerformanceSummary();
      const entry = summary.needsAttention.find(e => e.taskType === 'healthy-burst');
      expect(entry).toMatchObject({ successRate: 0, rateSource: 'windowed', windowedCompleted: 6, completed: 200 });
    });
  });

  describe('getLearningSummary', () => {
    it('does not count a windowed-recovered type as skipped', async () => {
      // Lifetime 27% after a since-fixed bug, 15 recent successes.
      loadLearningData.mockResolvedValue({ ...learningWith({ recovered: recoveredMetrics() }), totals: { completed: 55, succeeded: 15 } });
      const summary = await getLearningSummary();
      expect(summary).toMatchObject({ skipped: 0, healthy: 1, status: 'good' });
    });

    it('labels low historical success as advisory while preserving the legacy count', async () => {
      loadLearningData.mockResolvedValue({ ...learningWith({ broken: stillFailingMetrics() }), totals: { completed: 20, succeeded: 2 } });
      const summary = await getLearningSummary();
      expect(summary).toMatchObject({ skipped: 1, lowSuccessCount: 1, status: 'warning', advisoryOnly: true });
      expect(summary.statusMessage).toContain('low historical success');
    });
  });
});

describe('summarizeTaskTypes', () => {
  it('pairs each type with its recent rate, newest failure reason and per-type error counts', () => {
    const rows = summarizeTaskTypes({
      ...learningWith({ 'self-improve:x': { ...recoveredMetrics(), maxDurationMs: 90000, successMaxDurationMs: 90000 } }),
      errorPatterns: {
        timeout: { count: 9, taskTypes: { 'self-improve:x': 2, other: 7 } },
        'rate-limit': { count: 3, taskTypes: { 'self-improve:x': 3 } },
        unrelated: { count: 1, taskTypes: { other: 1 } }
      },
      environmentalFailures: { 'rate-limit': { count: 3, taskTypes: { 'self-improve:x': 3 } } },
      failureSignatures: {
        timeout: { recent: [{ taskType: 'self-improve:x', recordedAt: '2026-01-01T00:00:00.000Z', messageSnippet: 'old' }] },
        'rate-limit': { recent: [
          { taskType: 'self-improve:x', recordedAt: '2026-01-02T00:00:00.000Z', messageSnippet: 'newest', provider: 'example', model: 'example-model' },
          { taskType: 'other', recordedAt: '2026-01-03T00:00:00.000Z' }
        ] }
      }
    });

    expect(rows).toEqual([expect.objectContaining({
      taskType: 'self-improve:x',
      successRate: 100,
      rateSource: 'windowed',
      windowedCompleted: 15,
      avgDurationMs: 60000,
      maxDurationMs: 90000,
      lastFailure: { category: 'rate-limit', at: '2026-01-02T00:00:00.000Z', message: 'newest', provider: 'example', model: 'example-model' },
      errors: [
        { category: 'rate-limit', count: 3, notCounted: 3 },
        { category: 'timeout', count: 2, notCounted: 0 }
      ]
    })]);
  });

  it('leaves a duration, rate or failure that was never recorded as null', () => {
    const [row] = summarizeTaskTypes(learningWith({ legacy: { completed: 6 } }));
    expect(row).toMatchObject({
      successRate: null, avgDurationMs: null, p80DurationMs: null, maxDurationMs: null,
      lastCompleted: null, lastFailure: null, errors: []
    });
  });
});
