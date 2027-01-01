import { describe, it, expect } from 'vitest';
import {
  generateTaskSwitching,
  generateGoNoGo,
  generateFlanker,
} from '../../services/meatspace/meatspacePostCognitive.js';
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

  it('recentRunRecovery clears an earlier low score after minSamples consecutive passing runs', () => {
    const recoverable = createProgression({
      levels: [1, 2, 3],
      describeLevel: level => `Level ${level + 1}`,
      mastery: { minSamples: 3, targetAccuracy: 0.8, recentRunRecovery: true },
    });
    // Cumulative average of [0.5, 0.8, 0.8, 0.8] is 0.725 (< 0.8), but the last
    // 3 consecutive runs all clear 0.8 so recentRunRecovery promotes the rung.
    const recovered = recoverable.resolveLevel({
      0: {
        samples: 4,
        accuracy: (0.5 + 0.8 + 0.8 + 0.8) / 4,
        runs: [
          { order: 0, samples: 1, accuracy: 0.5 },
          { order: 1, samples: 1, accuracy: 0.8 },
          { order: 2, samples: 1, accuracy: 0.8 },
          { order: 3, samples: 1, accuracy: 0.8 },
        ],
      },
    });
    expect(recovered.level).toBe(1);
    expect(recovered.levels[0].mastered).toBe(true);

    // A broken recent streak [0.8, 0.8, 0.5, 0.8] does not trigger recovery.
    const broken = recoverable.resolveLevel({
      0: {
        samples: 4,
        accuracy: (0.8 + 0.8 + 0.5 + 0.8) / 4,
        runs: [
          { order: 0, samples: 1, accuracy: 0.8 },
          { order: 1, samples: 1, accuracy: 0.8 },
          { order: 2, samples: 1, accuracy: 0.5 },
          { order: 3, samples: 1, accuracy: 0.8 },
        ],
      },
    });
    expect(broken.level).toBe(0);
    expect(broken.levels[0].mastered).toBe(false);
  });

  it('resolveLevel keeps floorLevel on aged-out evidence, steps down one rung on sustained <=50% accuracy, and returns once accuracy recovers', () => {
    // Evidence aged out -> holds at earned floor without triggering recovery.
    const agedOut = p.resolveLevel({}, {}, 2);
    expect(agedOut.level).toBe(2);
    expect(agedOut.floorLevel).toBe(2);
    expect(agedOut.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5, reprobe: false });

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
    expect(boundary.recovery).toEqual({
      active: true,
      fromLevel: 2,
      thresholdAccuracy: 0.5,
      reprobe: false,
      progress: {
        completedSamples: 0,
        requiredSamples: 3,
        remainingSamples: 3,
        accuracy: null,
        exitAccuracy: 0.85,
        failedReprobes: 0,
      },
    });

    // Never steps below rung 0.
    const atZero = p.resolveLevel({ 0: { samples: 4, accuracy: 0.25 } }, {}, 0);
    expect(atZero.level).toBe(0);
    expect(atZero.floorLevel).toBe(0);
    expect(atZero.recovery.active).toBe(false);

    // Accuracy recovers above 50% -> returns to the main rung with floorLevel intact.
    const recovered = p.resolveLevel({ 2: { samples: 4, accuracy: 0.65 } }, {}, 2);
    expect(recovered.level).toBe(2);
    expect(recovered.floorLevel).toBe(2);
    expect(recovered.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5, reprobe: false });
  });

  it('re-probes the earned rung after post-failure recovery successes, holds on probe pass, and backs off on probe failure', () => {
    const mkStats = (l1Runs, l2Runs) => {
      const agg = (runs) => {
        const samples = runs.reduce((s, r) => s + r.samples, 0);
        const correct = runs.reduce((s, r) => s + r.samples * r.accuracy, 0);
        return { samples, accuracy: samples ? correct / samples : 0, runs };
      };
      return { 1: agg(l1Runs), 2: agg(l2Runs) };
    };

    // Pre-promotion rung-1 mastery (orders 0..2) must NOT bypass recovery once rung 2 fails (orders 3..5).
    const preL1 = [
      { order: 0, samples: 1, accuracy: 0.95 },
      { order: 1, samples: 1, accuracy: 0.95 },
      { order: 2, samples: 1, accuracy: 0.95 },
    ];
    const failL2 = [
      { order: 3, samples: 1, accuracy: 0.3 },
      { order: 4, samples: 1, accuracy: 0.3 },
      { order: 5, samples: 1, accuracy: 0.3 },
    ];
    const entered = p.resolveLevel(mkStats(preL1, failL2), {}, 2);
    expect(entered.level).toBe(1);
    expect(entered.floorLevel).toBe(2);
    expect(entered.recovery).toEqual({
      active: true,
      fromLevel: 2,
      thresholdAccuracy: 0.5,
      reprobe: false,
      progress: {
        completedSamples: 0,
        requiredSamples: 3,
        remainingSamples: 3,
        accuracy: null,
        exitAccuracy: 0.85,
        failedReprobes: 0,
      },
    });

    // 2 successful post-failure rung-1 runs are not yet enough (needs minSamples = 3).
    const twoL1 = [
      ...preL1,
      { order: 6, samples: 1, accuracy: 0.95 },
      { order: 7, samples: 1, accuracy: 0.95 },
    ];
    const stillRecovering = p.resolveLevel(mkStats(twoL1, failL2), {}, 2);
    expect(stillRecovering.level).toBe(1);
    expect(stillRecovering.floorLevel).toBe(2);
    expect(stillRecovering.recovery.active).toBe(true);
    expect(stillRecovering.recovery.reprobe).toBe(false);
    expect(stillRecovering.recovery.progress).toEqual({
      completedSamples: 2,
      requiredSamples: 3,
      remainingSamples: 1,
      accuracy: 0.95,
      exitAccuracy: 0.85,
      failedReprobes: 0,
    });

    // 3rd successful post-failure rung-1 run clears the bar -> bounded re-probe at earned rung 2.
    const threeL1 = [...twoL1, { order: 8, samples: 1, accuracy: 0.95 }];
    const reprobe = p.resolveLevel(mkStats(threeL1, failL2), {}, 2);
    expect(reprobe.level).toBe(2);
    expect(reprobe.floorLevel).toBe(2);
    expect(reprobe.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5, reprobe: true });

    // Branch A: passing the rung-2 probe (> 50%) stays on rung 2 even though cumulative 30-day average is still <= 50% (0.425).
    const passedProbe = p.resolveLevel(
      mkStats(threeL1, [...failL2, { order: 9, samples: 1, accuracy: 0.8 }]),
      {},
      2,
    );
    expect(passedProbe.level).toBe(2);
    expect(passedProbe.floorLevel).toBe(2);
    expect(passedProbe.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5, reprobe: false });

    // Branch B: failing the rung-2 probe (<= 50%) returns to rung 1 and doubles required recovery practice (6 runs) to avoid oscillation.
    const failedProbeL2 = [...failL2, { order: 9, samples: 1, accuracy: 0.4 }];
    const backToRecovery = p.resolveLevel(mkStats(threeL1, failedProbeL2), {}, 2);
    expect(backToRecovery.level).toBe(1);
    expect(backToRecovery.floorLevel).toBe(2);
    expect(backToRecovery.recovery.active).toBe(true);
    expect(backToRecovery.recovery.progress).toEqual({
      completedSamples: 0,
      requiredSamples: 6,
      remainingSamples: 6,
      accuracy: null,
      exitAccuracy: 0.85,
      failedReprobes: 1,
    });

    // 3 more rung-1 successes after the failed probe are NOT enough (backoff requires 6).
    const backoffThreeL1 = [
      ...threeL1,
      { order: 10, samples: 1, accuracy: 0.95 },
      { order: 11, samples: 1, accuracy: 0.95 },
      { order: 12, samples: 1, accuracy: 0.95 },
    ];
    const holdingBackoff = p.resolveLevel(mkStats(backoffThreeL1, failedProbeL2), {}, 2);
    expect(holdingBackoff.level).toBe(1);
    expect(holdingBackoff.floorLevel).toBe(2);
    expect(holdingBackoff.recovery.active).toBe(true);
    expect(holdingBackoff.recovery.progress).toEqual({
      completedSamples: 3,
      requiredSamples: 6,
      remainingSamples: 3,
      accuracy: expect.closeTo(0.95, 6),
      exitAccuracy: 0.85,
      failedReprobes: 1,
    });

    // Reaching 6 post-probe rung-1 successes unlocks the next bounded re-probe at rung 2.
    const backoffSixL1 = [
      ...backoffThreeL1,
      { order: 13, samples: 1, accuracy: 0.95 },
      { order: 14, samples: 1, accuracy: 0.95 },
      { order: 15, samples: 1, accuracy: 0.95 },
    ];
    const secondReprobe = p.resolveLevel(mkStats(backoffSixL1, failedProbeL2), {}, 2);
    expect(secondReprobe.level).toBe(2);
    expect(secondReprobe.floorLevel).toBe(2);
    expect(secondReprobe.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5, reprobe: true });
  });

  it('reports remainingSamples: 0 and trailing recovery accuracy when recovery samples are met below exitAccuracy', () => {
    const mkStats = (l1Runs, l2Runs) => {
      const agg = (runs) => {
        const samples = runs.reduce((s, r) => s + r.samples, 0);
        const correct = runs.reduce((s, r) => s + r.samples * r.accuracy, 0);
        return { samples, accuracy: samples ? correct / samples : 0, runs };
      };
      return { 1: agg(l1Runs), 2: agg(l2Runs) };
    };
    const failL2 = [
      { order: 0, samples: 1, accuracy: 0.3 },
      { order: 1, samples: 1, accuracy: 0.3 },
      { order: 2, samples: 1, accuracy: 0.3 },
    ];
    const lowRecoveryL1 = [
      { order: 3, samples: 1, accuracy: 0.6 },
      { order: 4, samples: 1, accuracy: 0.7 },
      { order: 5, samples: 1, accuracy: 0.8 },
    ];
    const blocked = p.resolveLevel(mkStats(lowRecoveryL1, failL2), {}, 2);
    expect(blocked.level).toBe(1);
    expect(blocked.recovery.active).toBe(true);
    expect(blocked.recovery.progress).toEqual({
      completedSamples: 3,
      requiredSamples: 3,
      remainingSamples: 0,
      accuracy: expect.closeTo(0.7, 6),
      exitAccuracy: 0.85,
      failedReprobes: 0,
    });

    // Persistently stalled history exceeding requiredSamples preserves total completedSamples
    // while reporting sample-weighted accuracy over only the trailing requiredSamples window.
    const longStalledL1 = [
      ...Array.from({ length: 20 }, (_, i) => ({ order: 3 + i, samples: 1, accuracy: 0.2 })),
      { order: 23, samples: 2, accuracy: 0.8 },
      { order: 24, samples: 1, accuracy: 0.5 },
    ];
    const longBlocked = p.resolveLevel(mkStats(longStalledL1, failL2), {}, 2);
    expect(longBlocked.level).toBe(1);
    expect(longBlocked.recovery.active).toBe(true);
    expect(longBlocked.recovery.progress).toEqual({
      completedSamples: 23,
      requiredSamples: 3,
      remainingSamples: 0,
      accuracy: expect.closeTo((2 * 0.8 + 1 * 0.5) / 3, 6),
      exitAccuracy: 0.85,
      failedReprobes: 0,
    });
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

  it('executive-control rungs define explicit 16..20 trial counts with at least 4 minority trials per rung', () => {
    for (const type of ['task-switching', 'go-no-go', 'flanker']) {
      for (const rung of COGNITIVE_LADDERS[type].levels) {
        expect(rung.count).toBeGreaterThanOrEqual(16);
        expect(rung.count).toBeLessThanOrEqual(20);
      }
    }

    for (const [level, rung] of COGNITIVE_LADDERS['task-switching'].levels.entries()) {
      const drill = generateTaskSwitching({ ...rung, seed: `ts-l${level}` });
      expect(drill.trials).toHaveLength(rung.count);
      expect(drill.trials.filter(t => t.switched).length).toBeGreaterThanOrEqual(4);
      const incongruent = drill.trials.filter(t => t.incongruent).length;
      expect(Math.min(incongruent, drill.trials.length - incongruent)).toBeGreaterThanOrEqual(4);
    }

    for (const [level, rung] of COGNITIVE_LADDERS['go-no-go'].levels.entries()) {
      const drill = generateGoNoGo({ ...rung, seed: `gng-l${level}` });
      expect(drill.trials).toHaveLength(rung.count);
      expect(drill.trials.filter(t => t.kind === 'no-go').length).toBeGreaterThanOrEqual(4);
    }

    for (const [level, rung] of COGNITIVE_LADDERS.flanker.levels.entries()) {
      const drill = generateFlanker({ ...rung, seed: `flanker-l${level}` });
      expect(drill.trials).toHaveLength(rung.count);
      const congruent = drill.trials.filter(t => t.congruent).length;
      expect(Math.min(congruent, drill.trials.length - congruent)).toBeGreaterThanOrEqual(4);
    }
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

  it('emits timed_samples instead of speed when timedSamples < minSamples or avgResponseMs <= 0 across all speed-gated cognitive ladders', () => {
    for (const type of ['schulte-table', 'stroop', 'task-switching', 'flanker']) {
      // Untimed Train-only runs meet samples and accuracy, but timedSamples=0 and avgResponseMs=0.
      const trainOnly = resolveCognitiveProgression(type, {
        0: { samples: 3, timedSamples: 0, accuracy: 1, avgResponseMs: 0 },
      }, 0);
      expect(trainOnly.level).toBe(0);
      expect(trainOnly.levels[0].criteria.speed.met).toBe(false);
      expect(trainOnly.decision).toEqual({ action: 'hold', reasons: ['timed_samples'] });

      // Partial timed runs under target speed still hold on timed_samples, not speed.
      const partialTimed = resolveCognitiveProgression(type, {
        0: { samples: 4, timedSamples: 1, accuracy: 1, avgResponseMs: 800 },
      }, 0);
      expect(partialTimed.level).toBe(0);
      expect(partialTimed.decision).toEqual({ action: 'hold', reasons: ['timed_samples'] });

      // Enough timed samples but avgResponseMs <= 0 still emits timed_samples.
      const zeroMs = resolveCognitiveProgression(type, {
        0: { samples: 3, timedSamples: 3, accuracy: 1, avgResponseMs: 0 },
      }, 0);
      expect(zeroMs.level).toBe(0);
      expect(zeroMs.decision).toEqual({ action: 'hold', reasons: ['timed_samples'] });

      // Enough timed samples but slower than target emits speed only.
      const tooSlow = resolveCognitiveProgression(type, {
        0: { samples: 3, timedSamples: 3, accuracy: 1, avgResponseMs: 9999 },
      }, 0);
      expect(tooSlow.level).toBe(0);
      expect(tooSlow.decision).toEqual({ action: 'hold', reasons: ['speed'] });
    }
  });

  it('resolveCognitiveProgression steps down one rung with recover decision on sustained <=50% accuracy', () => {
    const r = resolveCognitiveProgression('n-back', {
      2: { samples: 3, accuracy: 0.45, avgResponseMs: 0 },
    }, 2);
    expect(r.level).toBe(1);
    expect(r.floorLevel).toBe(2);
    expect(r.config).toEqual({ n: 2, stimulusMs: 2500 });
    expect(r.recovery).toEqual({
      active: true,
      fromLevel: 2,
      thresholdAccuracy: 0.5,
      reprobe: false,
      progress: {
        completedSamples: 0,
        requiredSamples: 3,
        remainingSamples: 3,
        accuracy: null,
        exitAccuracy: 0.85,
        failedReprobes: 0,
      },
    });
    expect(r.decision).toEqual({ action: 'recover', reasons: ['accuracy'] });
  });

  it('resolveCognitiveProgression is null for a non-laddered type', () => {
    expect(resolveCognitiveProgression('reaction-time', {}, 0)).toBeNull();
  });

  it('enables recentRunRecovery across cognitive ladders and reports consistent criteria and reasons', () => {
    expect(COGNITIVE_MASTERY_DEFAULTS.recentRunRecovery).toBe(true);

    const buildStat = (accuracies, extra = {}) => ({
      samples: accuracies.length,
      accuracy: accuracies.reduce((sum, a) => sum + a, 0) / accuracies.length,
      runs: accuracies.map((accuracy, order) => ({ order, samples: 1, accuracy })),
      ...extra,
    });

    const accuracyOnlyTypes = COGNITIVE_LADDER_TYPES.filter(type => !Array.isArray(COGNITIVE_LADDERS[type].speedTargetsMs));
    const speedGatedTypes = COGNITIVE_LADDER_TYPES.filter(type => Array.isArray(COGNITIVE_LADDERS[type].speedTargetsMs));

    for (const type of accuracyOnlyTypes) {
      const promoted = resolveCognitiveProgression(type, {
        0: buildStat([0.2, 0.3, 1.0, 1.0, 1.0]),
      }, 0);
      expect(promoted.level).toBe(1);
      expect(promoted.levels[0].mastered).toBe(true);
      expect(promoted.levels[0].criteria.accuracy.met).toBe(true);
      expect(promoted.decision.action).toBe('promote');

      const broken = resolveCognitiveProgression(type, {
        0: buildStat([1.0, 1.0, 0.2, 1.0]),
      }, 0);
      expect(broken.level).toBe(0);
      expect(broken.levels[0].mastered).toBe(false);
      expect(broken.levels[0].criteria.accuracy.met).toBe(false);
      expect(broken.decision).toEqual({ action: 'hold', reasons: ['accuracy'] });
    }

    for (const type of speedGatedTypes) {
      const targetMs = COGNITIVE_LADDERS[type].speedTargetsMs[0];

      // Passing streak + passing speed promotes to level 1.
      const promoted = resolveCognitiveProgression(type, {
        0: buildStat([0.2, 0.3, 1.0, 1.0, 1.0], { timedSamples: 5, avgResponseMs: targetMs - 100 }),
      }, 0);
      expect(promoted.level).toBe(1);
      expect(promoted.levels[0].mastered).toBe(true);
      expect(promoted.levels[0].criteria.accuracy.met).toBe(true);
      expect(promoted.levels[0].criteria.speed.met).toBe(true);
      expect(promoted.decision.action).toBe('promote');

      // Passing streak + failing speed holds on speed only, with criteria.accuracy.met === true.
      const slow = resolveCognitiveProgression(type, {
        0: buildStat([0.2, 0.3, 1.0, 1.0, 1.0], { timedSamples: 5, avgResponseMs: targetMs + 1000 }),
      }, 0);
      expect(slow.level).toBe(0);
      expect(slow.levels[0].mastered).toBe(false);
      expect(slow.levels[0].criteria.accuracy.met).toBe(true);
      expect(slow.levels[0].criteria.speed.met).toBe(false);
      expect(slow.decision).toEqual({ action: 'hold', reasons: ['speed'] });

      // Broken streak + passing speed holds on accuracy.
      const broken = resolveCognitiveProgression(type, {
        0: buildStat([1.0, 1.0, 0.2, 1.0], { timedSamples: 4, avgResponseMs: targetMs - 100 }),
      }, 0);
      expect(broken.level).toBe(0);
      expect(broken.levels[0].mastered).toBe(false);
      expect(broken.levels[0].criteria.accuracy.met).toBe(false);
      expect(broken.decision).toEqual({ action: 'hold', reasons: ['accuracy'] });
    }
  });
});
