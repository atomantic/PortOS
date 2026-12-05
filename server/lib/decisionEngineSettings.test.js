import { describe, expect, it } from 'vitest';
import { DECISION_CLASSIFIER_ENGINE_IDS, DECISION_ENGINE_STATES } from './decisionClassifiers.js';
import {
  CLASSIFIERS_DISABLED, CLASSIFIERS_NOT_INSTALLED, CLASSIFIERS_NOT_READY,
  DECISION_ENGINE_ALL_IDS, DECISION_ENGINE_EMBEDDING_HEAD, DECISION_ENGINE_IDS, DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA, DECISION_ENGINE_PINS,
  DECISION_PROFILES, LAYA_DECISION_MIN_MARGIN,
  OWN_TEXT_DECISION_MODES, OWN_TEXT_MODE_DECISION_IDS,
  decisionClassifierAvailability, decisionClassifierSettingsSchema, decisionEngineOrder, decisionEnginePinRequestSchema, ownTextDecisionModesSchema,
  resolveDecisionEnginePin, resolveOwnTextDecisionMode,
} from './decisionEngineSettings.js';
import { JEV_DECISIONS } from './jevDecisions.js';
import { SETTINGS_SLICE_VALIDATORS, isKnownSettingsRoot } from './settingsSlices.js';

describe('decision engine order', () => {
  it('names the engines the classifier registry lists, and no others', () => {
    expect([DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA, DECISION_ENGINE_EMBEDDING_HEAD]).toEqual(DECISION_CLASSIFIER_ENGINE_IDS);
    expect(DECISION_ENGINE_ALL_IDS).toBe(DECISION_CLASSIFIER_ENGINE_IDS);
    // The zero-shot engines: the ones a pin names and the wording evaluation scores.
    expect(DECISION_ENGINE_IDS).toEqual([DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA]);
  });

  const measuring = { measureOnly: true };

  it('measures on Jev first for accurate decisions and on Laya first for fast ones', () => {
    expect(DECISION_PROFILES).toEqual(['accurate', 'fast']);
    expect(decisionEngineOrder('accurate', 'auto', measuring)).toEqual(['embedding-head', 'jev', 'laya-mlx']);
    expect(decisionEngineOrder('fast', 'auto', measuring)).toEqual(['embedding-head', 'laya-mlx', 'jev']);
    for (const profile of DECISION_PROFILES) {
      for (const engine of DECISION_ENGINE_IDS) expect(decisionEngineOrder(profile, engine, measuring)).toEqual([engine]);
    }
  });

  it('lets both engines act on a fast decision, in the same order', () => {
    expect(decisionEngineOrder('fast')).toEqual(['embedding-head', 'laya-mlx', 'jev']);
    expect(decisionEngineOrder('fast', 'auto')).toEqual(['embedding-head', 'laya-mlx', 'jev']);
    expect(decisionEngineOrder('fast', 'laya-mlx')).toEqual(['laya-mlx']);
    expect(decisionEngineOrder('fast', 'jev')).toEqual(['jev']);
  });

  it('lets only Jev and an adopted embedding head act on an accurate decision, the head first under auto', () => {
    expect(decisionEngineOrder('accurate')).toEqual(['embedding-head', 'jev']);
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
    expect(decisionEngineOrder('fast', 'gpt')).toEqual(['embedding-head', 'laya-mlx', 'jev']);
  });

  it('skips the embedding head under a pin to either zero-shot engine, and offers no pin to it', () => {
    for (const profile of DECISION_PROFILES) {
      for (const pin of DECISION_ENGINE_IDS) {
        expect(decisionEngineOrder(profile, pin, measuring)).not.toContain('embedding-head');
        expect(decisionEngineOrder(profile, pin)).not.toContain('embedding-head');
      }
    }
    expect(DECISION_ENGINE_PINS).not.toContain('embedding-head');
    // A stored pin to the head is not a pin: it reads as auto, where the head is tried first only where adopted.
    expect(resolveDecisionEnginePin({ engine: 'embedding-head' })).toBe('auto');
    expect(decisionClassifierSettingsSchema.safeParse({ engine: 'embedding-head' }).success).toBe(false);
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

describe('decision classifier availability', () => {
  const cases = [];
  for (const enabled of [true, false]) {
    for (const pin of DECISION_ENGINE_PINS) {
      for (const jev of DECISION_ENGINE_STATES) {
        for (const laya of DECISION_ENGINE_STATES) {
          for (const head of DECISION_ENGINE_STATES) cases.push({ enabled, pin, engines: { jev, 'laya-mlx': laya, 'embedding-head': head } });
        }
      }
    }
  }
  const label = ({ enabled, pin, engines }) => `enabled=${enabled} pin=${pin} jev=${engines.jev} laya=${engines['laya-mlx']} head=${engines['embedding-head']}`;
  const isReady = (input, engine) => input.engines[engine] === 'ready';

  it('answers only with the feature on and a ready engine that may act, for every feature, pin and engine state', () => {
    expect(cases).toHaveLength(2 * 3 * 5 * 5 * 5);
    for (const input of cases) {
      const result = decisionClassifierAvailability(input);
      expect(result).toMatchObject(input);
      for (const profile of DECISION_PROFILES) {
        const acting = decisionEngineOrder(profile, input.pin);
        const answer = result.profiles[profile];
        const expected = input.enabled && acting.some((engine) => isReady(input, engine));
        expect(answer.available, `${label(input)} ${profile}`).toBe(expected);
        // The code is absent exactly when there is an answer, and never both an answer and a measurement.
        expect(answer.code === null, `${label(input)} ${profile}`).toBe(expected);
        expect(answer.available && answer.measureOnly, `${label(input)} ${profile}`).toBe(false);
        if (expected) expect(answer.engine, `${label(input)} ${profile}`).toBe(acting.find((engine) => isReady(input, engine)));
        if (!input.enabled) expect(answer, `${label(input)} ${profile}`).toEqual({ available: false, measureOnly: false, engine: null, code: CLASSIFIERS_DISABLED });
        // Whatever is named is a ready engine the pin allows.
        if (answer.engine) {
          expect(isReady(input, answer.engine), `${label(input)} ${profile}`).toBe(true);
          expect(decisionEngineOrder(profile, input.pin, { measureOnly: true }), `${label(input)} ${profile}`).toContain(answer.engine);
        }
      }
      // Laya-MLX never answers an accurate decision, pinned or not.
      expect(result.profiles.accurate.available && result.profiles.accurate.engine === 'laya-mlx', label(input)).toBe(false);
      // The rung has something to ask exactly when the feature is on and a ready engine is one the pin allows.
      const allowed = input.pin === 'auto' ? DECISION_ENGINE_ALL_IDS : [input.pin];
      expect(result.active, label(input)).toBe(input.enabled && allowed.some((engine) => isReady(input, engine)));
    }
  });

  it('names the missing condition: not installed, or installed and not ready', () => {
    const accurate = (jev, laya, pin = 'auto') => decisionClassifierAvailability({ enabled: true, pin, engines: { jev, 'laya-mlx': laya } }).profiles.accurate;
    expect(accurate('not-installed', 'not-installed').code).toBe(CLASSIFIERS_NOT_INSTALLED);
    expect(accurate('unsupported', 'unsupported').code).toBe(CLASSIFIERS_NOT_INSTALLED);
    expect(accurate('needs-repair', 'not-installed').code).toBe(CLASSIFIERS_NOT_READY);
    expect(accurate('installing', 'ready').code).toBe(CLASSIFIERS_NOT_READY);
    // Only the engines that may answer count: a broken Laya-MLX is not why an accurate decision has no answer.
    expect(accurate('not-installed', 'needs-repair').code).toBe(CLASSIFIERS_NOT_INSTALLED);
    // Under a Laya pin nothing may answer an accurate decision, so nothing installed can be "not ready" for it.
    expect(accurate('needs-repair', 'ready', 'laya-mlx')).toEqual({ available: false, measureOnly: true, engine: 'laya-mlx', code: CLASSIFIERS_NOT_INSTALLED });
    const fast = decisionClassifierAvailability({ enabled: true, pin: 'auto', engines: { jev: 'not-installed', 'laya-mlx': 'installing' } }).profiles.fast;
    expect(fast.code).toBe(CLASSIFIERS_NOT_READY);
  });

  it('reports an accurate decision as measured only when Laya-MLX is the one ready engine', () => {
    const result = decisionClassifierAvailability({ enabled: true, pin: 'auto', engines: { jev: 'not-installed', 'laya-mlx': 'ready' } });
    expect(result.profiles.accurate).toEqual({ available: false, measureOnly: true, engine: 'laya-mlx', code: CLASSIFIERS_NOT_INSTALLED });
    expect(result.profiles.fast).toEqual({ available: true, measureOnly: false, engine: 'laya-mlx', code: null });
    expect(result.active).toBe(true);
    expect(result.summary).toEqual({ state: 'measure-only', engines: ['laya-mlx'] });
  });

  it('answers either profile with an adopted embedding head on a host with no other engine, unless a pin names another', () => {
    const engines = { jev: 'unsupported', 'laya-mlx': 'unsupported', 'embedding-head': 'ready' };
    const result = decisionClassifierAvailability({ enabled: true, pin: 'auto', engines });
    for (const profile of DECISION_PROFILES) expect(result.profiles[profile]).toEqual({ available: true, measureOnly: false, engine: 'embedding-head', code: null });
    expect(result.active).toBe(true);
    expect(result.summary).toEqual({ state: 'ready', engines: ['embedding-head'] });
    const pinned = decisionClassifierAvailability({ enabled: true, pin: 'jev', engines });
    expect(pinned.active).toBe(false);
    expect(pinned.profiles.accurate.code).toBe(CLASSIFIERS_NOT_INSTALLED);
    // Stale heads read as an engine to repair: retraining them is what lets it answer again.
    expect(decisionClassifierAvailability({ enabled: true, pin: 'auto', engines: { ...engines, 'embedding-head': 'needs-repair' } }).profiles.accurate.code)
      .toBe(CLASSIFIERS_NOT_READY);
  });

  it('summarizes what the shipped integrations get from the engines, whatever the toggle says', () => {
    const summary = (jev, laya, pin = 'auto', enabled = true) => decisionClassifierAvailability({ enabled, pin, engines: { jev, 'laya-mlx': laya } }).summary;
    expect(summary('ready', 'not-installed')).toEqual({ state: 'ready', engines: ['jev'] });
    expect(summary('ready', 'ready')).toEqual({ state: 'ready', engines: ['jev', 'laya-mlx'] });
    expect(summary('ready', 'ready', 'jev')).toEqual({ state: 'ready', engines: ['jev'] });
    expect(summary('ready', 'ready', 'laya-mlx')).toEqual({ state: 'measure-only', engines: ['laya-mlx'] });
    expect(summary('needs-repair', 'ready')).toEqual({ state: 'measure-only', engines: ['laya-mlx'] });
    // An install under way outranks a repair that is waiting for the operator.
    expect(summary('needs-repair', 'installing')).toEqual({ state: 'installing', engines: ['laya-mlx'] });
    expect(summary('needs-repair', 'needs-repair')).toEqual({ state: 'needs-repair', engines: ['jev'] });
    expect(summary('not-installed', 'unsupported')).toEqual({ state: 'not-installed', engines: [] });
    expect(summary('not-installed', 'needs-repair', 'jev')).toEqual({ state: 'not-installed', engines: [] });
    expect(summary('ready', 'ready', 'auto', false)).toEqual({ state: 'ready', engines: ['jev', 'laya-mlx'] });
  });

  it('reads an unknown pin as auto and anything but true as the feature being off', () => {
    const engines = { jev: 'ready', 'laya-mlx': 'ready' };
    expect(decisionClassifierAvailability({ enabled: true, pin: 'gpt', engines })).toMatchObject({ pin: 'auto', profiles: { accurate: { engine: 'jev' } } });
    expect(decisionClassifierAvailability({ enabled: true, engines }).pin).toBe('auto');
    for (const enabled of [undefined, null, 'true', 1]) {
      expect(decisionClassifierAvailability({ enabled, pin: 'auto', engines })).toMatchObject({ enabled: false, active: false });
    }
  });
});

describe('own-text decision modes', () => {
  it('offers a mode only for registered decisions that have no ingress channel', () => {
    expect(OWN_TEXT_DECISION_MODES).toEqual(['disabled', 'shadow', 'prefer']);
    expect(OWN_TEXT_MODE_DECISION_IDS).toEqual(['brain-destination', 'importer-content-type', 'memory-worth-extracting', 'agent-failure-class', 'post-item-validity']);
    // Measured only: the public-action signal has no mode an operator could set to make it act.
    expect(OWN_TEXT_MODE_DECISION_IDS).not.toContain('task-acts-in-public');
    for (const id of OWN_TEXT_MODE_DECISION_IDS) expect(JEV_DECISIONS[id]?.source, id).toBeNull();
  });

  it.each(OWN_TEXT_MODE_DECISION_IDS)('reads an absent or unrecognized %s mode as shadow, never as permission to act', (id) => {
    for (const slice of [undefined, null, {}, { modes: null }, { modes: {} }, { modes: { [id]: 'only' } }, { modes: { [id]: true } }, { [id]: 'prefer' }]) {
      expect(resolveOwnTextDecisionMode(slice, id), JSON.stringify(slice)).toBe('shadow');
    }
    for (const mode of OWN_TEXT_DECISION_MODES) expect(resolveOwnTextDecisionMode({ modes: { [id]: mode } }, id)).toBe(mode);
    // One decision's mode says nothing about the other's.
    const other = OWN_TEXT_MODE_DECISION_IDS.find((candidate) => candidate !== id);
    expect(resolveOwnTextDecisionMode({ modes: { [other]: 'prefer' } }, id)).toBe('shadow');
  });

  it('never gives a mode to a decision the operator cannot set one for', () => {
    expect(resolveOwnTextDecisionMode({ modes: { 'scope-adherence': 'prefer' } }, 'scope-adherence')).toBe('shadow');
    expect(resolveOwnTextDecisionMode({ modes: { 'no-such-decision': 'prefer' } }, 'no-such-decision')).toBe('shadow');
    expect(resolveOwnTextDecisionMode({ modes: { 'task-acts-in-public': 'prefer' } }, 'task-acts-in-public')).toBe('shadow');
  });

  it.each(OWN_TEXT_MODE_DECISION_IDS)('validates the stored %s mode and the policy patch strictly', (id) => {
    for (const mode of OWN_TEXT_DECISION_MODES) {
      expect(decisionClassifierSettingsSchema.safeParse({ engine: 'jev', modes: { [id]: mode } }).success).toBe(true);
      expect(ownTextDecisionModesSchema.safeParse({ [id]: mode }).success).toBe(true);
    }
    expect(ownTextDecisionModesSchema.safeParse({}).success).toBe(true);
    for (const modes of [{ [id]: 'only' }, { [id]: 'off' }, { 'scope-adherence': 'prefer' }, { 'message-triage': 'prefer' }]) {
      expect(ownTextDecisionModesSchema.safeParse(modes).success, JSON.stringify(modes)).toBe(false);
      expect(decisionClassifierSettingsSchema.safeParse({ modes }).success, JSON.stringify(modes)).toBe(false);
    }
  });
});
