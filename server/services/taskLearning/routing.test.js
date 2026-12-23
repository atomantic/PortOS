import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  findLowSuccessTaskTypes,
  getTaskTypeConfidence,
  getPerformanceSummary
} from './routing.js';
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

// Lifetime-poor bucket with a window too thin to trust (<5 samples) — must
// behave exactly as the lifetime rate dictates (acceptance criterion 2).
const thinWindowMetrics = () => ({
  completed: 55, succeeded: 15, failed: 40, successRate: 27,
  lastCompleted: new Date().toISOString(),
  recentOutcomes: ring([true, true, true])
});

// Still-broken bucket: poor lifetime AND poor recent window.
const stillFailingMetrics = () => ({
  completed: 20, succeeded: 2, failed: 18, successRate: 10,
  lastCompleted: new Date().toISOString(),
  recentOutcomes: ring(Array(8).fill(false))
});

const learningWith = (byTaskType) => ({
  byTaskType,
  routingAccuracy: {},
  failureSignatures: {},
  totals: { completed: 0, succeeded: 0, failed: 0, totalDurationMs: 0, avgDurationMs: 0 }
});

describe('windowed-rate decisions (issue #2617)', () => {
  beforeEach(() => {
    vi.mocked(loadLearningData).mockReset();
  });

  describe('findLowSuccessTaskTypes', () => {
    it('drops a recovered type from the skip list but keeps a still-failing one', () => {
      const data = learningWith({
        'recovered': recoveredMetrics(),
        'still-broken': stillFailingMetrics(),
        'thin-window': thinWindowMetrics()
      });
      const skipped = findLowSuccessTaskTypes(data);
      const types = skipped.map(s => s.taskType);
      expect(types).not.toContain('recovered');
      expect(types).toContain('still-broken');
      expect(types).toContain('thin-window'); // lifetime fallback still applies
    });

    it('lists a windowed-driven skip and never mutates the learning store', () => {
      const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
      const healthyBurst = {
        completed: 200, succeeded: 190, failed: 10, successRate: 95,
        lastCompleted: new Date(tenDaysAgo).toISOString(),
        recentOutcomes: ring(Array(6).fill(false), tenDaysAgo)
      };
      const data = learningWith({ 'healthy-burst': healthyBurst });
      const before = JSON.stringify(data);
      expect(findLowSuccessTaskTypes(data).map(s => s.taskType)).toContain('healthy-burst');
      expect(JSON.stringify(data)).toBe(before);
    });
  });

  describe('getTaskTypeConfidence', () => {
    it('restores auto-approval for a recovered type (windowed rate gates the tier)', async () => {
      loadLearningData.mockResolvedValue(learningWith({ 'self-improve:x': recoveredMetrics() }));
      const out = await getTaskTypeConfidence('self-improve:x');
      expect(out.tier).toBe('high');
      expect(out.autoApprove).toBe(true);
      expect(out.successRate).toBe(100);
      expect(out.rateSource).toBe('windowed');
      expect(out.reason).toContain('recent success');
    });

    it('still requires approval when the window is too thin (lifetime fallback)', async () => {
      loadLearningData.mockResolvedValue(learningWith({ 'self-improve:x': thinWindowMetrics() }));
      const out = await getTaskTypeConfidence('self-improve:x');
      expect(out.tier).toBe('low');
      expect(out.autoApprove).toBe(false);
      expect(out.rateSource).toBe('lifetime');
    });

    it('keeps the null successRate sentinel for an unknown task type', async () => {
      loadLearningData.mockResolvedValue(learningWith({}));
      const out = await getTaskTypeConfidence('never-seen');
      expect(out.tier).toBe('new');
      expect(out.successRate).toBeNull();
    });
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

  describe('confidence null sentinel', () => {
    it('preserves null (not a fabricated 0) for a bucket with no stored rate and a thin window', async () => {
      loadLearningData.mockResolvedValue(learningWith({
        'legacy': { completed: 6, lastCompleted: new Date().toISOString() } // no successRate field, no ring
      }));
      const out = await getTaskTypeConfidence('legacy');
      expect(out.successRate).toBeNull();
      expect(out.tier).toBe('low'); // comparisons treat the absent rate as 0
    });
  });
});
