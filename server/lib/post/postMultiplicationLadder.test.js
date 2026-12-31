import { describe, it, expect } from 'vitest';
import {
  MULTIPLICATION_LADDER,
  MASTERY_DEFAULTS,
  clampMultiplicationLevel,
  ladderFactors,
  describeMultiplicationLevel,
  speedTargetMs,
  isLevelMastered,
  resolveMultiplicationLevel,
} from './postMultiplicationLadder.js';

describe('multiplication ladder shape', () => {
  it('starts at single-digit × single-digit and grows monotonically in total digits', () => {
    expect(MULTIPLICATION_LADDER[0]).toEqual([1, 1]);
    expect(MULTIPLICATION_LADDER[1]).toEqual([1, 2]);
    expect(MULTIPLICATION_LADDER[2]).toEqual([1, 1, 1]);
    // Every rung has at least two factors and 1-4 digit factors.
    for (const factors of MULTIPLICATION_LADDER) {
      expect(factors.length).toBeGreaterThanOrEqual(2);
      for (const d of factors) {
        expect(d).toBeGreaterThanOrEqual(1);
        expect(d).toBeLessThanOrEqual(4);
      }
    }
  });

});

describe('clampMultiplicationLevel', () => {
  it('clamps into range and coerces non-integers to 0', () => {
    expect(clampMultiplicationLevel(-5)).toBe(0);
    expect(clampMultiplicationLevel(999)).toBe(MULTIPLICATION_LADDER.length - 1);
    expect(clampMultiplicationLevel(2)).toBe(2);
    expect(clampMultiplicationLevel('x')).toBe(0);
    expect(clampMultiplicationLevel(undefined)).toBe(0);
  });
});

describe('ladderFactors / describeMultiplicationLevel', () => {
  it('returns the rung factors and a readable label', () => {
    expect(ladderFactors(0)).toEqual([1, 1]);
    expect(describeMultiplicationLevel(0)).toBe('1×1-digit');
    expect(describeMultiplicationLevel(2)).toBe('1×1×1-digit');
  });
});

describe('speedTargetMs', () => {
  it('scales with total digit count, floored at minTargetMs', () => {
    // [1,1] → 2 digits → 4400ms > floor 4000
    expect(speedTargetMs(0)).toBe(2 * MASTERY_DEFAULTS.baseMsPerFactorDigit);
    // [2,2] → 4 digits → 8800ms
    expect(speedTargetMs(3)).toBe(4 * MASTERY_DEFAULTS.baseMsPerFactorDigit);
    // Never below the floor even with a tiny base override.
    expect(speedTargetMs(0, { baseMsPerFactorDigit: 100, minTargetMs: 4000 })).toBe(4000);
  });
});

describe('isLevelMastered', () => {
  const good = { samples: 12, accuracy: 0.95, avgResponseMs: 3000 };
  it('true when samples, accuracy and speed all clear the bar', () => {
    expect(isLevelMastered(good, 0)).toBe(true);
  });
  it('false with too few samples', () => {
    expect(isLevelMastered({ ...good, samples: 5 }, 0)).toBe(false);
  });
  it('false when accuracy under target', () => {
    expect(isLevelMastered({ ...good, accuracy: 0.7 }, 0)).toBe(false);
  });
  it('false when too slow', () => {
    expect(isLevelMastered({ ...good, avgResponseMs: 99999 }, 0)).toBe(false);
  });
  it('false when no timed samples (avgResponseMs 0)', () => {
    expect(isLevelMastered({ samples: 20, accuracy: 1, avgResponseMs: 0 }, 0)).toBe(false);
  });
  it('false when timedSamples is below minSamples even if total samples and speed clear the bar', () => {
    expect(isLevelMastered({ samples: 20, timedSamples: 6, accuracy: 1, avgResponseMs: 2500 }, 0)).toBe(false);
    expect(isLevelMastered({ samples: 20, timedSamples: 0, accuracy: 1, avgResponseMs: 0 }, 0)).toBe(false);
    expect(isLevelMastered({ samples: 24, timedSamples: 12, accuracy: 1, avgResponseMs: 2500 }, 0)).toBe(true);
  });
});

describe('resolveMultiplicationLevel', () => {
  it('starts a fresh user at level 0', () => {
    const r = resolveMultiplicationLevel({});
    expect(r.level).toBe(0);
    expect(r.factors).toEqual([1, 1]);
    expect(r.atHardest).toBe(false);
    expect(r.levels).toHaveLength(MULTIPLICATION_LADDER.length);
  });

  it('advances past mastered lower rungs to the first unmastered rung', () => {
    const mastered = { samples: 20, accuracy: 1, avgResponseMs: 3000 };
    const r = resolveMultiplicationLevel({ 0: mastered, 1: mastered });
    expect(r.level).toBe(2); // 0 and 1 mastered → sits on 2
    expect(r.levels[0].mastered).toBe(true);
    expect(r.levels[1].mastered).toBe(true);
    expect(r.levels[2].mastered).toBe(false);
  });

  it('does not skip an unmastered gap even if a higher rung looks mastered', () => {
    const mastered = { samples: 20, accuracy: 1, avgResponseMs: 3000 };
    // Level 0 mastered, level 1 NOT, level 2 mastered → must stop at 1.
    const r = resolveMultiplicationLevel({ 0: mastered, 2: mastered });
    expect(r.level).toBe(1);
  });

  it('caps at the hardest rung when everything is mastered', () => {
    const stats = {};
    for (let i = 0; i < MULTIPLICATION_LADDER.length; i++) {
      stats[i] = { samples: 20, accuracy: 1, avgResponseMs: 1000 };
    }
    const r = resolveMultiplicationLevel(stats);
    expect(r.level).toBe(MULTIPLICATION_LADDER.length - 1);
    expect(r.atHardest).toBe(true);
    expect(r.currentMastered).toBe(true);
  });

  it('accepts string-keyed level stats', () => {
    const mastered = { samples: 20, accuracy: 1, avgResponseMs: 3000 };
    const r = resolveMultiplicationLevel({ '0': mastered });
    expect(r.level).toBe(1);
  });

  it('never demotes below the earned floor when window evidence has aged out', () => {
    // Empty windowed stats (all reps aged past the window) but the user has
    // earned up to rung 3 all-time — must stay at 3, not snap back to 0.
    const r = resolveMultiplicationLevel({}, {}, 3);
    expect(r.level).toBe(3);
    expect(r.floorLevel).toBe(3);
    // Rungs below the floor render as cleared (mastered) even with no samples.
    expect(r.levels[0].mastered).toBe(true);
    expect(r.levels[2].mastered).toBe(true);
    expect(r.levels[3].mastered).toBe(false);
  });

  it('advances above the floor when the floor rung is freshly mastered', () => {
    const mastered = { samples: 20, accuracy: 1, avgResponseMs: 3000 };
    const r = resolveMultiplicationLevel({ 3: mastered }, {}, 3);
    expect(r.level).toBe(4);
  });

  it('clamps an out-of-range floor into the ladder', () => {
    const r = resolveMultiplicationLevel({}, {}, 999);
    expect(r.level).toBe(MULTIPLICATION_LADDER.length - 1);
    expect(r.floorLevel).toBe(MULTIPLICATION_LADDER.length - 1);
  });

  it('exposes timedSamples on every returned rung and requires timedSamples >= minSamples to advance', () => {
    const r = resolveMultiplicationLevel({
      0: { samples: 20, timedSamples: 5, accuracy: 1, avgResponseMs: 2500 },
    });
    expect(r.level).toBe(0);
    expect(r.levels[0]).toMatchObject({
      samples: 20,
      timedSamples: 5,
      avgResponseMs: 2500,
      mastered: false,
    });
    for (const rung of r.levels.slice(1)) {
      expect(rung.timedSamples).toBe(0);
    }

    const cleared = resolveMultiplicationLevel({
      0: { samples: 24, timedSamples: 12, accuracy: 1, avgResponseMs: 2500 },
    });
    expect(cleared.level).toBe(1);
    expect(cleared.levels[0]).toMatchObject({
      samples: 24,
      timedSamples: 12,
      avgResponseMs: 2500,
      mastered: true,
    });
  });
});
