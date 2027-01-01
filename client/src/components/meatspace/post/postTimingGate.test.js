import { describe, it, expect } from 'vitest';
import { describeTimingGate } from './postTimingGate';
import { resolveCognitiveProgression } from '../../../../../server/lib/post/postProgression.js';
import { resolveMultiplicationLevel } from '../../../../../server/lib/post/postMultiplicationLadder.js';

describe('describeTimingGate', () => {
  it('returns null when info is missing or the current rung has no speed target', () => {
    expect(describeTimingGate(null)).toBeNull();
    expect(describeTimingGate({})).toBeNull();
    expect(describeTimingGate({
      level: 0,
      thresholds: { minSamples: 3 },
      levels: [{ level: 0, samples: 3, timedSamples: 0, avgResponseMs: 0, targetMs: null }],
    })).toBeNull();
  });

  it('suppresses timed-Test instructions during active accuracy-only recovery (real resolver output)', () => {
    const info = resolveCognitiveProgression(
      'stroop',
      {
        0: { samples: 3, timedSamples: 0, accuracy: 1, avgResponseMs: 0 },
        1: { samples: 3, timedSamples: 3, accuracy: 0.2, avgResponseMs: 6000 },
      },
      1
    );
    expect(info.recovery.active).toBe(true);
    expect(info.decision).toEqual({ action: 'recover', reasons: ['accuracy'] });

    const gate = describeTimingGate(info);
    expect(gate).toMatchObject({
      status: 'recovery_suppressed',
      needsTimedSamples: false,
      missingTiming: false,
      badgeNote: null,
      progressNote: null,
    });
    expect(gate.badgeParts[0]).toMatch(/^—\/[\d.]+s speed$/);
    expect(gate.progressParts[0]).toMatch(/^— \/ ≤[\d.]+s$/);
  });

  it('still evaluates timing gate when recovery is inactive and reprobe is ready', () => {
    const gate = describeTimingGate({
      level: 1,
      thresholds: { minSamples: 3 },
      recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.55, reprobe: true },
      levels: [
        { level: 1, samples: 3, timedSamples: 0, accuracy: 1, avgResponseMs: 0, targetMs: 1500 },
      ],
    });
    expect(gate).toMatchObject({
      status: 'insufficient_samples',
      needsTimedSamples: true,
      missingTiming: false,
      badgeParts: ['0/3 timed Test (≤1.5s target)'],
      progressParts: ['0/3 timed Test (≤1.5s target)'],
    });
    expect(gate.badgeNote).toMatch(/timed Test mode/);
    expect(gate.progressNote).toMatch(/Timed Test mode/);
  });

  it('distinguishes missing valid response timing from a count deficit (real resolver output)', () => {
    const info = resolveMultiplicationLevel({
      0: { samples: 12, timedSamples: 12, accuracy: 1, avgResponseMs: 0 },
    });
    expect(info.currentMastered).toBe(false);
    expect(info.levels[0]).toMatchObject({ samples: 12, timedSamples: 12, avgResponseMs: 0, mastered: false });

    const gate = describeTimingGate(info);
    expect(gate).toMatchObject({
      status: 'missing_timing',
      needsTimedSamples: false,
      missingTiming: true,
      badgeParts: ['No response timing recorded (≤4.4s target)'],
      progressParts: ['No response timing recorded (≤4.4s target)'],
    });
    expect(gate.badgeNote).toMatch(/missing valid response timing/);
    expect(gate.progressNote).toMatch(/missing valid response timing/);
    expect(gate.badgeParts.join(' ')).not.toMatch(/0\/12/);
    expect(gate.progressParts.join(' ')).not.toMatch(/0\/12/);
  });

  it('reports insufficient_samples with both speed and count during partial timed progress', () => {
    const gate = describeTimingGate({
      level: 0,
      thresholds: { minSamples: 12 },
      levels: [
        { level: 0, samples: 16, timedSamples: 4, accuracy: 0.95, avgResponseMs: 2800, targetMs: 4000 },
      ],
    });
    expect(gate).toMatchObject({
      status: 'insufficient_samples',
      needsTimedSamples: true,
      missingTiming: false,
      badgeParts: ['2.8s/4.0s speed', '4/12 timed Test'],
      progressParts: ['2.8s / ≤4.0s', '4/12 timed Test'],
    });
  });

  it('reports measured without helper notes when timedSamples >= minSamples and avgResponseMs > 0', () => {
    const gate = describeTimingGate({
      level: 0,
      thresholds: { minSamples: 12 },
      levels: [
        { level: 0, samples: 12, timedSamples: 12, accuracy: 0.95, avgResponseMs: 5200, targetMs: 4000 },
      ],
    });
    expect(gate).toMatchObject({
      status: 'measured',
      needsTimedSamples: false,
      missingTiming: false,
      badgeParts: ['5.2s/4.0s speed'],
      progressParts: ['5.2s / ≤4.0s'],
      badgeNote: null,
      progressNote: null,
    });
  });
});
