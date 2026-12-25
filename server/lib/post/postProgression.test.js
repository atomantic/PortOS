import { describe, it, expect } from 'vitest';
import {
  createProgression,
  clampLevel,
  COGNITIVE_LADDERS,
  COGNITIVE_LADDER_TYPES,
  COGNITIVE_MASTERY_DEFAULTS,
  cognitiveLadder,
  cognitiveLevelConfig,
  resolveCognitiveProgression,
} from './postProgression.js';

describe('clampLevel', () => {
  it('clamps into range and coerces non-integers to 0', () => {
    expect(clampLevel(-5, 4)).toBe(0);
    expect(clampLevel(999, 4)).toBe(4);
    expect(clampLevel(2, 4)).toBe(2);
    expect(clampLevel('x', 4)).toBe(0);
    expect(clampLevel(undefined, 4)).toBe(0);
  });
});

// A speed-gated ladder (mirrors the multiplication ladder's mastery contract:
// samples + accuracy + a per-level response-time target) exercised against the
// same matrix the multiplication suite uses, to prove the shared helper carries
// that behaviour.
describe('createProgression — speed-gated ladder', () => {
  const p = createProgression({
    levels: [[1, 1], [1, 2], [1, 1, 1], [2, 2]],
    describeLevel: level => `L${level}`,
    mastery: { minSamples: 12, targetAccuracy: 0.9, baseMsPerFactorDigit: 2200, minTargetMs: 4000 },
    speedTargetForLevel: (level, opts) => {
      const totalDigits = [[1, 1], [1, 2], [1, 1, 1], [2, 2]][level].reduce((a, b) => a + b, 0);
      return Math.max(opts.minTargetMs, opts.baseMsPerFactorDigit * totalDigits);
    },
  });

  it('speedTargetMs scales with total digit count, floored at minTargetMs', () => {
    expect(p.speedTargetMs(0)).toBe(2 * 2200); // [1,1] → 4400
    expect(p.speedTargetMs(3)).toBe(4 * 2200); // [2,2] → 8800
    expect(p.speedTargetMs(0, { baseMsPerFactorDigit: 100, minTargetMs: 4000 })).toBe(4000);
  });

  it('isLevelMastered gates on samples, accuracy AND speed', () => {
    const good = { samples: 12, accuracy: 0.95, avgResponseMs: 3000 };
    expect(p.isLevelMastered(good, 0)).toBe(true);
    expect(p.isLevelMastered({ ...good, samples: 5 }, 0)).toBe(false);
    expect(p.isLevelMastered({ ...good, accuracy: 0.7 }, 0)).toBe(false);
    expect(p.isLevelMastered({ ...good, avgResponseMs: 99999 }, 0)).toBe(false);
    // No timed samples → never "instant mastery" on a speed-gated ladder.
    expect(p.isLevelMastered({ samples: 20, accuracy: 1, avgResponseMs: 0 }, 0)).toBe(false);
  });

  it('resolveLevel advances past mastered rungs and stops at an unmastered gap', () => {
    const m = { samples: 20, accuracy: 1, avgResponseMs: 3000 };
    expect(p.resolveLevel({ 0: m, 1: m }).level).toBe(2);
    // A higher mastered rung must not let the walk skip an unmastered one.
    expect(p.resolveLevel({ 0: m, 2: m }).level).toBe(1);
    expect(p.resolveLevel({ '0': m }).level).toBe(1); // string keys
  });

  it('resolveLevel caps at the hardest rung and never demotes below the floor', () => {
    const m = { samples: 20, accuracy: 1, avgResponseMs: 1000 };
    const all = p.resolveLevel({ 0: m, 1: m, 2: m, 3: m });
    expect(all.level).toBe(3);
    expect(all.atHardest).toBe(true);
    // Empty window but earned rung 2 → holds at 2, lower rungs render mastered.
    const floored = p.resolveLevel({}, {}, 2);
    expect(floored.level).toBe(2);
    expect(floored.floorLevel).toBe(2);
    expect(floored.levels[0].mastered).toBe(true);
    expect(floored.levels[2].mastered).toBe(false);
  });
});

// An accuracy-only ladder (no speedTargetForLevel) — the cognitive contract:
// mastery is samples + accuracy, response time irrelevant.
describe('createProgression — accuracy-only ladder', () => {
  const p = createProgression({
    levels: ['a', 'b', 'c'],
    describeLevel: level => `L${level}`,
    mastery: { minSamples: 3, targetAccuracy: 0.85 },
  });

  it('masters on samples + accuracy alone, ignoring avgResponseMs', () => {
    expect(p.speedTargetMs(0)).toBeNull();
    expect(p.isLevelMastered({ samples: 3, accuracy: 0.9, avgResponseMs: 0 }, 0)).toBe(true);
    expect(p.isLevelMastered({ samples: 2, accuracy: 1 }, 0)).toBe(false);
    expect(p.isLevelMastered({ samples: 5, accuracy: 0.8 }, 0)).toBe(false);
  });

  it('resolveLevel walks up on sustained accuracy', () => {
    const m = { samples: 4, accuracy: 0.9 };
    expect(p.resolveLevel({ 0: m }).level).toBe(1);
    expect(p.resolveLevel({ 0: m, 1: m }).level).toBe(2);
  });

  it('resolveLevel keeps floorLevel on aged-out evidence, steps down one rung on sustained <=50% accuracy, and returns once accuracy recovers', () => {
    // Evidence aged out -> holds at earned floor without triggering recovery.
    const agedOut = p.resolveLevel({}, {}, 2);
    expect(agedOut.level).toBe(2);
    expect(agedOut.floorLevel).toBe(2);
    expect(agedOut.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5 });

    // Below minSamples -> does not step down yet.
    const tooFew = p.resolveLevel({ 2: { samples: 2, accuracy: 0.3 } }, {}, 2);
    expect(tooFew.level).toBe(2);
    expect(tooFew.floorLevel).toBe(2);
    expect(tooFew.recovery.active).toBe(false);

    // Sustained low accuracy (<= 50% across >= minSamples) -> temporary one-rung step-down, floorLevel preserved.
    const boundary = p.resolveLevel({ 2: { samples: 3, accuracy: 0.5 } }, {}, 2);
    expect(boundary.level).toBe(1);
    expect(boundary.floorLevel).toBe(2);
    expect(boundary.atHardest).toBe(false);
    expect(boundary.recovery).toEqual({ active: true, fromLevel: 2, thresholdAccuracy: 0.5 });

    // Never steps below rung 0.
    const atZero = p.resolveLevel({ 0: { samples: 4, accuracy: 0.25 } }, {}, 0);
    expect(atZero.level).toBe(0);
    expect(atZero.floorLevel).toBe(0);
    expect(atZero.recovery.active).toBe(false);

    // Accuracy recovers above 50% -> returns to the main rung with floorLevel intact.
    const recovered = p.resolveLevel({ 2: { samples: 4, accuracy: 0.65 } }, {}, 2);
    expect(recovered.level).toBe(2);
    expect(recovered.floorLevel).toBe(2);
    expect(recovered.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5 });
  });
});

describe('cognitive ladders', () => {
  it('ladders exist for every skill drill but not reaction-time', () => {
    expect(COGNITIVE_LADDER_TYPES).toEqual(['n-back', 'digit-span', 'schulte-table', 'mental-rotation', 'stroop', 'task-switching', 'go-no-go', 'flanker']);
    expect(cognitiveLadder('reaction-time')).toBeNull();
    expect(cognitiveLadder('nope')).toBeNull();
  });

  it('n-back raises n first (1→2→3) then squeezes stimulusMs', () => {
    const l = COGNITIVE_LADDERS['n-back'].levels;
    expect(l.map(r => r.n)).toEqual([1, 2, 3, 3, 3]);
    expect(l.map(r => r.stimulusMs)).toEqual([2500, 2500, 2500, 2000, 1600]);
  });

  it('digit-span grows forward then adds backward recall', () => {
    const l = COGNITIVE_LADDERS['digit-span'].levels;
    expect(l[0]).toMatchObject({ direction: 'forward', startLength: 4 });
    expect(l[l.length - 1]).toMatchObject({ direction: 'backward', maxLength: 9 });
  });

  it('stroop and mental-rotation rungs change real task difficulty, not only run length', () => {
    const stroop = COGNITIVE_LADDERS.stroop.levels;
    expect(stroop.map(r => r.incongruentPct)).toEqual([50, 65, 80, 90]);
    const rotation = COGNITIVE_LADDERS['mental-rotation'].levels;
    expect(rotation.map(r => r.rotationComplexity)).toEqual([1, 2, 3, 3]);
    expect(rotation.map(r => r.optionCount)).toEqual([2, 3, 3, 4]);
  });

  it('executive-control ladders change multiple cognitive-demand levers beyond trial count', () => {
    const switching = COGNITIVE_LADDERS['task-switching'].levels;
    expect(switching.map(rung => rung.ruleCount)).toEqual([2, 2, 3, 3]);
    expect(switching.map(rung => rung.switchRatePct)).toEqual([25, 50, 45, 65]);
    expect(switching.map(rung => rung.cueStimulusIntervalMs)).toEqual([900, 700, 550, 350]);

    const inhibition = COGNITIVE_LADDERS['go-no-go'].levels;
    expect(inhibition.map(rung => rung.noGoPct)).toEqual([20, 30, 35, 40]);
    expect(inhibition.map(rung => rung.lureSimilarity)).toEqual(['low', 'low', 'high', 'high']);
    expect(inhibition.map(rung => rung.stimulusMs)).toEqual([750, 600, 475, 350]);

    const flanker = COGNITIVE_LADDERS.flanker.levels;
    expect(flanker.map(rung => rung.congruentPct)).toEqual([75, 60, 50, 40]);
    expect(flanker.map(rung => rung.flankerDistance)).toEqual([4, 3, 2, 1]);
    expect(flanker.map(rung => rung.flankerStrength)).toEqual([1, 2, 2, 3]);
  });

  it('cognitiveLevelConfig returns the clamped rung knobs (a fresh copy)', () => {
    expect(cognitiveLevelConfig('n-back', 0)).toEqual({ n: 1, stimulusMs: 2500 });
    expect(cognitiveLevelConfig('n-back', 99)).toEqual({ n: 3, stimulusMs: 1600 });
    expect(cognitiveLevelConfig('schulte-table', 1)).toEqual({ size: 5 });
    expect(cognitiveLevelConfig('reaction-time', 0)).toEqual({});
    // Mutating the result must not corrupt the ladder.
    const cfg = cognitiveLevelConfig('n-back', 0);
    cfg.n = 99;
    expect(COGNITIVE_LADDERS['n-back'].levels[0].n).toBe(1);
  });

  it('resolveCognitiveProgression maps a fresh user to level 0 with rung config + thresholds', () => {
    const r = resolveCognitiveProgression('n-back', {}, 0);
    expect(r.type).toBe('n-back');
    expect(r.level).toBe(0);
    expect(r.config).toEqual({ n: 1, stimulusMs: 2500 });
    expect(r.label).toBe('1-back @ 2500ms');
    expect(r.thresholds).toEqual({
      minSamples: COGNITIVE_MASTERY_DEFAULTS.minSamples,
      targetAccuracy: COGNITIVE_MASTERY_DEFAULTS.targetAccuracy,
      minCompletion: COGNITIVE_MASTERY_DEFAULTS.minCompletion,
    });
    expect(r.levels).toHaveLength(5);
  });

  it('resolveCognitiveProgression advances on sustained balanced accuracy', () => {
    const m = { samples: 3, accuracy: 0.9, avgResponseMs: 0 };
    const r = resolveCognitiveProgression('n-back', { 0: m, 1: m }, 0);
    expect(r.level).toBe(2); // 1-back and 2-back mastered → sits on 3-back
    expect(r.config).toEqual({ n: 3, stimulusMs: 2500 });
  });

  it('speed-gated cognitive skills require enough exact-rung timed samples under the target', () => {
    const slow = resolveCognitiveProgression('schulte-table', {
      0: { samples: 3, timedSamples: 3, accuracy: 1, avgResponseMs: 3000 },
    }, 0);
    expect(slow.level).toBe(0);
    expect(slow.levels[0].criteria.speed.met).toBe(false);
    expect(slow.decision).toMatchObject({ action: 'hold', reasons: ['speed'] });

    const fast = resolveCognitiveProgression('schulte-table', {
      0: { samples: 3, timedSamples: 3, accuracy: 1, avgResponseMs: 2000 },
    }, 0);
    expect(fast.level).toBe(1);
    expect(fast.decision.action).toBe('promote');
  });

  it('resolveCognitiveProgression steps down one rung with recover decision on sustained <=50% accuracy', () => {
    const r = resolveCognitiveProgression('n-back', {
      2: { samples: 3, accuracy: 0.45, avgResponseMs: 0 },
    }, 2);
    expect(r.level).toBe(1);
    expect(r.floorLevel).toBe(2);
    expect(r.config).toEqual({ n: 2, stimulusMs: 2500 });
    expect(r.recovery).toEqual({ active: true, fromLevel: 2, thresholdAccuracy: 0.5 });
    expect(r.decision).toEqual({ action: 'recover', reasons: ['accuracy'] });
  });

  it('resolveCognitiveProgression is null for a non-laddered type', () => {
    expect(resolveCognitiveProgression('reaction-time', {}, 0)).toBeNull();
  });
});
