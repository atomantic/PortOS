import { describe, it, expect } from 'vitest';
import { describeRecovery } from './postRecovery';

describe('describeRecovery', () => {
  it('returns null when recovery is absent or neither active nor reprobe', () => {
    expect(describeRecovery(null)).toBeNull();
    expect(describeRecovery({})).toBeNull();
    expect(describeRecovery({ recovery: null })).toBeNull();
    expect(describeRecovery({
      level: 1,
      floorLevel: 1,
      recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.55, reprobe: false },
    })).toBeNull();
  });

  it('describes active soft recovery with fromLevel and protected floorLevel', () => {
    const result = describeRecovery({
      level: 1,
      floorLevel: 2,
      recovery: { active: true, fromLevel: 2, thresholdAccuracy: 0.55, reprobe: false },
    });
    expect(result).toEqual({
      badgeLabel: 'Soft recovery',
      tone: 'warning',
      explanation: 'Difficulty eased from L2 for a recovery rep; Earned floor: L2 stays protected.',
    });
  });

  it('preserves floorLevel 0 and falls back to level + 1 when fromLevel is omitted', () => {
    const result = describeRecovery({
      level: 1,
      floorLevel: 0,
      recovery: { active: true, fromLevel: null, thresholdAccuracy: 0.55, reprobe: false },
    });
    expect(result).toEqual({
      badgeLabel: 'Soft recovery',
      tone: 'warning',
      explanation: 'Difficulty eased from L2 for a recovery rep; Earned floor: L0 stays protected.',
    });
  });

  it('describes pending re-probe status when recovery practice has cleared', () => {
    const result = describeRecovery({
      level: 2,
      floorLevel: 2,
      recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.55, reprobe: true },
    });
    expect(result).toEqual({
      badgeLabel: 'Re-probe ready',
      tone: 'accent',
      explanation: 'Recovery complete — next qualifying run re-probes L2. Earned floor: L2 stays protected.',
    });
  });

  it('handles reprobe without explicit level or floorLevel gracefully', () => {
    const result = describeRecovery({
      recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.55, reprobe: true },
    });
    expect(result).toEqual({
      badgeLabel: 'Re-probe ready',
      tone: 'accent',
      explanation: 'Recovery complete — next qualifying run re-probes the higher rung.',
    });
  });
});
