import { describe, it, expect } from 'vitest';
import { cosConfigSchema } from './cosConfigValidation.js';
import { mergeResourceGuard, normalizeResourceGuard } from './resourceGuardConfig.js';
import { AVATAR_STYLE_IDS } from '../avatarStyles.js';

describe('cosConfigSchema avatarStyle', () => {
  it('accepts every style in the shared registry, so a style added there is never a settings 400', () => {
    for (const id of AVATAR_STYLE_IDS) {
      expect(cosConfigSchema.safeParse({ avatarStyle: id }).success, `avatarStyle "${id}"`).toBe(true);
    }
  });

  it('accepts rigged record spellings', () => {
    expect(cosConfigSchema.safeParse({ avatarStyle: 'rigged-image3d-abc-123' }).success).toBe(true);
  });

  it('rejects unknown and traversal-shaped styles', () => {
    expect(cosConfigSchema.safeParse({ avatarStyle: 'not-a-style' }).success).toBe(false);
    expect(cosConfigSchema.safeParse({ avatarStyle: 'rigged-../secret' }).success).toBe(false);
    expect(cosConfigSchema.safeParse({ avatarStyle: 'rigged-' }).success).toBe(false);
  });
});

describe('cosConfigSchema resourceGuard', () => {
  it('accepts a partial change and rejects unknown fields and out-of-range limits', () => {
    expect(cosConfigSchema.parse({ resourceGuard: { autoClearCaches: true } })).toEqual({ resourceGuard: { autoClearCaches: true } });
    for (const resourceGuard of [{ minFreeGb: 0 }, { minFreeGb: 1.5 }, { maxNativeClaimCoordinators: 0 }, { maxNativeClaimCoordinators: 5 }, { maxNativeClaimCoordinators: 1.5 }, { paths: ['/example'] }]) {
      expect(cosConfigSchema.safeParse({ resourceGuard }).success).toBe(false);
    }
  });

  it('keeps clearing off for a missing or damaged setting, and merges one field at a time', () => {
    expect(normalizeResourceGuard(undefined).autoClearCaches).toBe(false);
    expect(normalizeResourceGuard(undefined).maxNativeClaimCoordinators).toBe(1);
    expect(mergeResourceGuard({ minFreeGb: 50 }, { maxNativeClaimCoordinators: 2 })).toMatchObject({ minFreeGb: 50, maxNativeClaimCoordinators: 2 });
    expect(normalizeResourceGuard({ autoClearCaches: 'yes', minFreeGb: 50 })).toMatchObject({ autoClearCaches: false, minFreeGb: 50 });
    expect(mergeResourceGuard({ minFreeGb: 50 }, { autoClearCaches: true })).toEqual({ enabled: true, minFreeGb: 50, performanceAlerts: true, maxNativeClaimCoordinators: 1, autoClearCaches: true });
  });
});
