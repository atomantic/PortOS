import { describe, expect, it } from 'vitest';
import { DECISION_CLASSIFIER_ENGINE_IDS } from './decisionClassifiers.js';
import {
  DECISION_ENGINE_IDS, DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA, DECISION_ENGINE_PINS, DECISION_PROFILES, LAYA_DECISION_MIN_MARGIN,
  decisionClassifierSettingsSchema, decisionEngineOrder, decisionEnginePinRequestSchema, resolveDecisionEnginePin,
} from './decisionEngineSettings.js';
import { SETTINGS_SLICE_VALIDATORS, isKnownSettingsRoot } from './settingsSlices.js';

describe('decision engine order', () => {
  it('names the engines the classifier registry lists, and no others', () => {
    expect([DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA]).toEqual(DECISION_CLASSIFIER_ENGINE_IDS);
    expect(DECISION_ENGINE_IDS).toBe(DECISION_CLASSIFIER_ENGINE_IDS);
  });

  const measuring = { measureOnly: true };

  it('measures on Jev first for accurate decisions and on Laya first for fast ones', () => {
    expect(DECISION_PROFILES).toEqual(['accurate', 'fast']);
    expect(decisionEngineOrder('accurate', 'auto', measuring)).toEqual(['jev', 'laya-mlx']);
    expect(decisionEngineOrder('fast', 'auto', measuring)).toEqual(['laya-mlx', 'jev']);
    for (const profile of DECISION_PROFILES) {
      for (const engine of DECISION_ENGINE_IDS) expect(decisionEngineOrder(profile, engine, measuring)).toEqual([engine]);
    }
  });

  it('lets both engines act on a fast decision, in the same order', () => {
    expect(decisionEngineOrder('fast')).toEqual(['laya-mlx', 'jev']);
    expect(decisionEngineOrder('fast', 'auto')).toEqual(['laya-mlx', 'jev']);
    expect(decisionEngineOrder('fast', 'laya-mlx')).toEqual(['laya-mlx']);
    expect(decisionEngineOrder('fast', 'jev')).toEqual(['jev']);
  });

  it('lets only Jev act on an accurate decision, with or without a pin', () => {
    expect(decisionEngineOrder('accurate')).toEqual(['jev']);
    expect(decisionEngineOrder('accurate', 'jev')).toEqual(['jev']);
    // Pinned to an engine that is only measured here: nothing may act.
    expect(decisionEngineOrder('accurate', 'laya-mlx')).toEqual([]);
    expect(decisionEngineOrder('accurate', 'laya-mlx', { measureOnly: false })).toEqual([]);
  });

  // The probe for the rule itself: delete the acting filter and this fails for every pin.
  it('never puts Laya in an acting order for an accurate decision, whatever the pin', () => {
    for (const pin of [undefined, ...DECISION_ENGINE_PINS, 'gpt']) {
      expect(decisionEngineOrder('accurate', pin), String(pin)).not.toContain('laya-mlx');
      expect(decisionEngineOrder('accurate', pin, {}), String(pin)).not.toContain('laya-mlx');
    }
  });

  it('has no order for a profile nobody declared, and ignores a pin that is not an engine', () => {
    expect(decisionEngineOrder('thorough')).toBeNull();
    expect(decisionEngineOrder(undefined, 'jev')).toBeNull();
    expect(decisionEngineOrder(undefined, 'laya-mlx', measuring)).toBeNull();
    expect(decisionEngineOrder('fast', 'gpt')).toEqual(['laya-mlx', 'jev']);
  });
});

describe('engine pin setting', () => {
  it('reads an absent, empty or unrecognized slice as auto, never as a pin', () => {
    for (const slice of [undefined, null, {}, { engine: 'auto' }, { engine: 'gpt' }, { engine: 7 }, 'jev']) {
      expect(resolveDecisionEnginePin(slice), JSON.stringify(slice)).toBe('auto');
    }
    expect(resolveDecisionEnginePin({ engine: 'jev' })).toBe('jev');
    expect(resolveDecisionEnginePin({ engine: 'laya-mlx' })).toBe('laya-mlx');
  });

  it('validates the stored slice and the route body strictly', () => {
    expect(DECISION_ENGINE_PINS).toEqual(['auto', 'jev', 'laya-mlx']);
    for (const engine of DECISION_ENGINE_PINS) {
      expect(decisionClassifierSettingsSchema.safeParse({ engine }).success).toBe(true);
      expect(decisionEnginePinRequestSchema.safeParse({ engine }).success).toBe(true);
    }
    expect(decisionClassifierSettingsSchema.safeParse({}).success).toBe(true);
    expect(decisionEnginePinRequestSchema.safeParse({}).success).toBe(false);
    for (const schema of [decisionClassifierSettingsSchema, decisionEnginePinRequestSchema]) {
      expect(schema.safeParse({ engine: 'gpt' }).success).toBe(false);
      expect(schema.safeParse({ engine: 'jev', extra: true }).success).toBe(false);
    }
  });

  it('is registered as a settings slice, so a full settings write validates it', () => {
    expect(isKnownSettingsRoot('decisionClassifiers')).toBe(true);
    const [, schema] = SETTINGS_SLICE_VALIDATORS.find(([path]) => path === 'decisionClassifiers');
    expect(schema.safeParse({ engine: 'laya-mlx' }).success).toBe(true);
    expect(schema.safeParse({ engine: 'fastest' }).success).toBe(false);
  });

  it('keeps the Laya floor at one half', () => {
    expect(LAYA_DECISION_MIN_MARGIN).toBe(0.5);
  });
});
