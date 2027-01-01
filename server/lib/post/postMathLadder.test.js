import { describe, it, expect } from 'vitest';
import { ADAPTIVE_SPECS } from './postAdaptive.js';
import {
  MATH_LADDERS,
  MATH_LADDER_TYPES,
  MATH_LADDER_MASTERY_DEFAULTS,
  isMathLadderType,
  mathLadderLevelConfig,
  mathLadderLevelForConfig,
  resolveMathLadderLevel,
} from './postMathLadder.js';

describe('postMathLadder', () => {
  it('covers doubling-chain, serial-subtraction, and estimation across full ADAPTIVE_SPECS bounds', () => {
    expect(MATH_LADDER_TYPES).toEqual(['doubling-chain', 'serial-subtraction', 'estimation']);
    expect(isMathLadderType('doubling-chain')).toBe(true);
    expect(isMathLadderType('serial-subtraction')).toBe(true);
    expect(isMathLadderType('estimation')).toBe(true);
    expect(isMathLadderType('multiplication')).toBe(false);

    const doubling = resolveMathLadderLevel('doubling-chain', {}).levels.map(rung => rung.value);
    expect(doubling[0]).toBe(ADAPTIVE_SPECS['doubling-chain'].min);
    expect(doubling.at(-1)).toBe(ADAPTIVE_SPECS['doubling-chain'].max);
    expect(doubling).toEqual([4, 6, 8, 10, 12, 14, 16]);

    const subtraction = resolveMathLadderLevel('serial-subtraction', {}).levels.map(rung => rung.value);
    expect(subtraction[0]).toBe(ADAPTIVE_SPECS['serial-subtraction'].min);
    expect(subtraction.at(-1)).toBe(ADAPTIVE_SPECS['serial-subtraction'].max);
    expect(subtraction).toEqual([5, 7, 9, 11, 13, 15, 17, 19, 20]);

    const estimation = resolveMathLadderLevel('estimation', {}).levels.map(rung => rung.value);
    expect(estimation[0]).toBe(ADAPTIVE_SPECS.estimation.max);
    expect(estimation.at(-1)).toBe(ADAPTIVE_SPECS.estimation.min);
    expect(estimation).toEqual([20, 17, 14, 11, 8, 5, 3]);
  });

  it('exposes composite serial-subtraction rungs with varied subtrahends, safe start ranges, and descriptive labels', () => {
    const ladder = MATH_LADDERS['serial-subtraction'];
    expect(ladder.levels).toHaveLength(9);

    const subtrahends = new Set();
    for (let i = 0; i < ladder.levels.length; i++) {
      const rung = ladder.levels[i];
      expect(rung).toEqual({
        steps: expect.any(Number),
        subtrahend: expect.any(Number),
        startRange: [expect.any(Number), expect.any(Number)],
      });
      expect(rung.startRange[0]).toBeGreaterThanOrEqual(rung.steps * rung.subtrahend);
      expect(rung.startRange[1]).toBeGreaterThan(rung.startRange[0]);
      subtrahends.add(rung.subtrahend);
    }
    expect(subtrahends.size).toBeGreaterThanOrEqual(4);

    const resolved = resolveMathLadderLevel('serial-subtraction', {});
    for (const rung of resolved.levels) {
      expect(rung.label).toBe(`${rung.config.steps} steps (-${rung.config.subtrahend})`);
    }

    // mathLadderLevelConfig returns a fresh clone so callers cannot mutate MATH_LADDERS.
    const cfg = mathLadderLevelConfig('serial-subtraction', 0);
    cfg.startRange[0] = 9999;
    expect(MATH_LADDERS['serial-subtraction'].levels[0].startRange[0]).not.toBe(9999);
  });

  it('advances each ladder rung by rung up to the hardest ADAPTIVE_SPECS bound', () => {
    for (const type of MATH_LADDER_TYPES) {
      const values = resolveMathLadderLevel(type, {}).levels.map(rung => rung.value);
      const spec = ADAPTIVE_SPECS[type];
      const stats = {};
      for (let level = 0; level < values.length; level++) {
        const res = resolveMathLadderLevel(type, stats);
        expect(res.level).toBe(level);
        expect(res.value).toBe(values[level]);
        if (type === 'serial-subtraction') {
          expect(res.config).toEqual(MATH_LADDERS['serial-subtraction'].levels[level]);
        } else {
          expect(res.config).toEqual({ [spec.field]: values[level] });
        }
        expect(res.atHardest).toBe(level === values.length - 1);
        stats[level] = {
          samples: MATH_LADDER_MASTERY_DEFAULTS.minSamples,
          accuracy: MATH_LADDER_MASTERY_DEFAULTS.targetAccuracy,
        };
      }
      const top = resolveMathLadderLevel(type, stats);
      expect(top.level).toBe(values.length - 1);
      expect(top.value).toBe(spec.harderIsHigher ? spec.max : spec.min);
      expect(top.atHardest).toBe(true);
      expect(top.currentMastered).toBe(true);
    }
  });

  it('maps persisted configs by explicit level, exact knob value, or nearest in-bounds rung', () => {
    expect(mathLadderLevelForConfig('doubling-chain', { level: 3, steps: 4 })).toBe(3);
    expect(mathLadderLevelForConfig('doubling-chain', { steps: 8 })).toBe(2);
    expect(mathLadderLevelForConfig('doubling-chain', { steps: 16 })).toBe(6);
    expect(mathLadderLevelForConfig('serial-subtraction', { steps: 20 })).toBe(8);
    expect(mathLadderLevelForConfig('serial-subtraction', { steps: 11, subtrahend: 7 })).toBe(3);
    expect(mathLadderLevelForConfig('estimation', { tolerancePct: 3 })).toBe(6);
    // Legacy defaults that sit between grid rungs attribute to nearest in-bounds rung.
    expect(mathLadderLevelForConfig('serial-subtraction', { steps: 10 })).toBe(2);
    expect(mathLadderLevelForConfig('serial-subtraction', { steps: 10, subtrahend: 7, startRange: [100, 200] })).toBe(2);
    expect(mathLadderLevelForConfig('estimation', { tolerancePct: 10 })).toBe(3);
    // Out-of-bounds values still return null.
    expect(mathLadderLevelForConfig('estimation', { tolerancePct: 99 })).toBeNull();
    expect(mathLadderLevelForConfig('estimation', { tolerancePct: 2 })).toBeNull();
    expect(mathLadderLevelForConfig('serial-subtraction', { steps: 4 })).toBeNull();
    expect(mathLadderLevelForConfig('serial-subtraction', { steps: 21 })).toBeNull();
    expect(mathLadderLevelConfig('estimation', 6)).toEqual({ tolerancePct: 3 });
  });

  it('enables recentRunRecovery by default, promoting after 3 consecutive passing runs and holding on a broken streak', () => {
    expect(MATH_LADDER_MASTERY_DEFAULTS.recentRunRecovery).toBe(true);

    const buildStat = (accuracies) => ({
      samples: accuracies.length,
      accuracy: accuracies.reduce((sum, a) => sum + a, 0) / accuracies.length,
      runs: accuracies.map((accuracy, order) => ({ order, samples: 1, accuracy })),
    });

    for (const type of MATH_LADDER_TYPES) {
      // Cumulative average is 0.7 (< 0.9), but the last 3 runs are consecutive 100% passes.
      const recovered = resolveMathLadderLevel(type, {
        0: buildStat([0.2, 0.3, 1.0, 1.0, 1.0]),
      });
      expect(recovered.level).toBe(1);
      expect(recovered.levels[0].mastered).toBe(true);

      // Broken recent streak [1.0, 1.0, 0.2, 1.0] (avg 0.8 < 0.9) stays unmastered.
      const broken = resolveMathLadderLevel(type, {
        0: buildStat([1.0, 1.0, 0.2, 1.0]),
      });
      expect(broken.level).toBe(0);
      expect(broken.levels[0].mastered).toBe(false);
    }
  });
});
