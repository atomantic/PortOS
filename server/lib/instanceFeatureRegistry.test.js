import { describe, expect, it } from 'vitest';
import {
  APP_FEATURE_IDS,
  DETECTOR_FEATURE_IDS,
  INSTANCE_FEATURES,
  INSTANCE_FEATURE_IDS,
  INSTANCE_FEATURE_GROUPS,
  INSTANCE_FEATURE_GROUP_IDS,
  NAV_DOMAINS,
  NAV_DOMAIN_IDS,
  countConfiguredInstances,
  resolveInstanceFeature,
  resolveNavDomains,
  shouldWarmInstanceFeature,
  storedInstanceFeatureOverride,
} from './instanceFeatureRegistry.js';

describe('instance feature registry', () => {
  it('declares an id, label, description and default for every feature', () => {
    for (const feature of INSTANCE_FEATURES) {
      expect(feature.id).toBeTruthy();
      expect(feature.label).toBeTruthy();
      expect(feature.description).toBeTruthy();
      expect(typeof feature.defaultEnabled).toBe('boolean');
    }
    expect(INSTANCE_FEATURE_IDS).toEqual(INSTANCE_FEATURES.map((f) => f.id));
    expect(new Set(INSTANCE_FEATURE_IDS).size).toBe(INSTANCE_FEATURE_IDS.length);
  });

  it('keeps managed-app feature overrides inside the registered catalog', () => {
    expect(APP_FEATURE_IDS).toEqual(['datadog', 'jira']);
    expect(APP_FEATURE_IDS.every((id) => INSTANCE_FEATURE_IDS.includes(id))).toBe(true);
    expect(new Set(APP_FEATURE_IDS).size).toBe(APP_FEATURE_IDS.length);
  });

  it('keeps health tracking enabled by default for existing installs', () => {
    expect(INSTANCE_FEATURES.find((feature) => feature.id === 'health')).toMatchObject({
      label: 'Health tracking',
      defaultEnabled: true,
    });
  });

  it('keeps navigation domains separate from functional INSTANCE_FEATURES and enabled by default', () => {
    const expectedIds = ['create', 'brain', 'models', 'devtools', 'identity', 'calendar', 'cos', 'comms', 'health', 'brain-training'];
    expect(NAV_DOMAIN_IDS).toEqual(expectedIds);
    for (const domain of NAV_DOMAINS) {
      expect(domain.label).toBeTruthy();
      expect(domain.description).toBeTruthy();
      expect(domain.defaultEnabled).toBe(true);
    }
    // Pure navigation domains do not pollute functional INSTANCE_FEATURES.
    for (const id of ['create', 'brain', 'models', 'devtools', 'identity', 'calendar', 'cos', 'comms', 'brain-training']) {
      expect(INSTANCE_FEATURE_IDS).not.toContain(id);
    }
    expect(resolveNavDomains({}).every((domain) => domain.enabled === true)).toBe(true);
    expect(resolveNavDomains({ navDomains: { health: { enabled: false }, 'brain-training': { enabled: false } } })
      .filter((domain) => !domain.enabled)
      .map((domain) => domain.id)).toEqual(['health', 'brain-training']);
    // Malformed navDomains fails closed.
    expect(resolveNavDomains({ navDomains: 'broken' }).every((domain) => domain.enabled === false)).toBe(true);
  });

  it('keeps Chief of Staff task templates opt-in by default', () => {
    expect(INSTANCE_FEATURES.find((feature) => feature.id === 'cos-task-templates')).toMatchObject({
      label: 'Chief of Staff task templates',
      defaultEnabled: false,
    });
  });

  it('gates decision classifiers behind one feature that replaces the per-engine flags and is on by default', () => {
    const feature = INSTANCE_FEATURES.find((entry) => entry.id === 'decision-classifiers');
    expect(feature).toMatchObject({ label: 'Decision classifiers', defaultEnabled: true });
    expect(feature.description).toBe('Local models that answer closed-set questions (reply or not, which bucket, how urgent) in place of a chat call, and abstain when they cannot separate the options. On by default, and does nothing until an engine is installed and ready: install one under Models → Decision Classifiers.');
    expect(INSTANCE_FEATURE_IDS).not.toContain('jev');
    expect(INSTANCE_FEATURE_IDS).not.toContain('laya-mlx');
  });

  it('resolves decision classifiers on for a fresh settings file, and off for an install that turned them off', () => {
    const feature = INSTANCE_FEATURES.find((entry) => entry.id === 'decision-classifiers');
    expect(resolveInstanceFeature('decision-classifiers', {})).toMatchObject({ enabled: true, source: 'default' });
    expect(resolveInstanceFeature('decision-classifiers', { instanceFeatures: { post: { enabled: false } } })).toMatchObject({ enabled: true, source: 'default' });
    expect(storedInstanceFeatureOverride(feature, {})).toBeNull();
    const off = { instanceFeatures: { 'decision-classifiers': { enabled: false } } };
    expect(resolveInstanceFeature('decision-classifiers', off)).toMatchObject({ enabled: false, source: 'explicit' });
    expect(resolveInstanceFeature('decision-classifiers', { instanceFeatures: { 'decision-classifiers': { enabled: true } } })).toMatchObject({ enabled: true, source: 'explicit' });
    // Unreadable settings never read as the default: nothing may score on an install whose toggle cannot be read.
    expect(resolveInstanceFeature('decision-classifiers', {}, { corrupt: true })).toMatchObject({ enabled: false });
    expect(resolveInstanceFeature('decision-classifiers', { instanceFeatures: 'broken' })).toMatchObject({ enabled: false, source: 'explicit' });
  });
});

describe('instance feature groups (#40)', () => {
  it('declares an id, label and description for every group, with unique ids', () => {
    for (const group of INSTANCE_FEATURE_GROUPS) {
      expect(group.id).toBeTruthy();
      expect(group.label).toBeTruthy();
      expect(group.description).toBeTruthy();
    }
    expect(INSTANCE_FEATURE_GROUP_IDS).toEqual(INSTANCE_FEATURE_GROUPS.map((g) => g.id));
    expect(new Set(INSTANCE_FEATURE_GROUP_IDS).size).toBe(INSTANCE_FEATURE_GROUP_IDS.length);
  });

  it('keeps every feature `group` reference pointed at a declared group', () => {
    const declared = new Set(INSTANCE_FEATURE_GROUP_IDS);
    for (const feature of INSTANCE_FEATURES) {
      if (feature.group === undefined) continue;
      expect(declared.has(feature.group), `feature "${feature.id}" names unregistered group "${feature.group}"`).toBe(true);
    }
  });

  it('still lists every feature in INSTANCE_FEATURE_IDS regardless of grouping', () => {
    expect(INSTANCE_FEATURE_IDS).toContain('facetime');
    expect(INSTANCE_FEATURE_IDS).toContain('imessage');
    expect(INSTANCE_FEATURE_IDS).toContain('signal');
    expect(INSTANCE_FEATURE_IDS).toContain('x');
    expect(INSTANCE_FEATURE_IDS).toContain('stacker-news');
  });

  it('buckets the comms group as FaceTime Audio, iMessage, Signal, X and Stacker News', () => {
    expect(INSTANCE_FEATURE_GROUP_IDS).toContain('comms');
    const members = INSTANCE_FEATURES.filter((feature) => feature.group === 'comms').map((feature) => feature.id);
    expect(members.sort()).toEqual(['facetime', 'imessage', 'signal', 'stacker-news', 'x']);
  });

  it('defaults iMessage, Signal, X and Stacker News to enabled with no detector, like the existing manual toggles', () => {
    for (const id of ['imessage', 'signal', 'x', 'stacker-news']) {
      expect(INSTANCE_FEATURES.find((feature) => feature.id === id)).toMatchObject({
        defaultEnabled: true,
        group: 'comms',
      });
    }
  });
});

describe('countConfiguredInstances', () => {
  it('counts the declared instances', () => {
    expect(countConfiguredInstances({ instances: {} })).toBe(0);
    expect(countConfiguredInstances({ instances: { a: {}, b: {} } })).toBe(2);
  });

  // Every one of these would otherwise produce a CONFIDENT wrong answer that
  // silently shows or hides navigation, so each must read as detection failure.
  it('throws on a shape it cannot trust rather than guessing a count', () => {
    // The dangerous one: Object.keys('bad') is ['0','1','2'] — three "instances".
    expect(() => countConfiguredInstances({ instances: 'bad' })).toThrow(/Malformed/);
    // These would each report a confident zero.
    expect(() => countConfiguredInstances({ instances: [] })).toThrow(/Malformed/);
    expect(() => countConfiguredInstances({ instances: null })).toThrow(/Malformed/);
    expect(() => countConfiguredInstances({})).toThrow(/Malformed/);
    expect(() => countConfiguredInstances(null)).toThrow(/Malformed/);
  });

  it('names the file in the error so a corrupt config is findable', () => {
    expect(() => countConfiguredInstances({ instances: [] }, 'jira.json')).toThrow(/jira\.json/);
  });
});

describe('resolveInstanceFeature', () => {
  it('resolves defaults, explicit overrides, malformed flags, and unknown ids', () => {
    expect(resolveInstanceFeature('health', {})).toMatchObject({ id: 'health', enabled: true, source: 'default' });
    expect(resolveInstanceFeature('health', { instanceFeatures: { health: { enabled: false } } })).toMatchObject({
      id: 'health',
      enabled: false,
      source: 'explicit',
    });
    expect(resolveInstanceFeature('health', { instanceFeatures: { health: { enabled: 'false' } } })).toMatchObject({
      id: 'health',
      enabled: false,
      source: 'explicit',
    });
    expect(resolveInstanceFeature('health', {}, { corrupt: true })).toMatchObject({
      id: 'health',
      enabled: false,
      source: 'default',
    });
    expect(resolveInstanceFeature('nonexistent', {})).toEqual({
      id: 'nonexistent',
      enabled: false,
      source: 'default',
    });
  });
});

describe('shouldWarmInstanceFeature', () => {
  it('warms untouched detector-backed features without probing and skips them when explicitly disabled', () => {
    for (const id of ['iterm', 'rigging', 'jira', 'datadog', 'facetime']) {
      expect(DETECTOR_FEATURE_IDS).toContain(id);
      expect(shouldWarmInstanceFeature(id, {}), `${id} untouched`).toBe(true);
      expect(
        shouldWarmInstanceFeature(id, { instanceFeatures: { [id]: { enabled: false } } }),
        `${id} explicitly off`,
      ).toBe(false);
    }
  });

  it('skips untouched off-by-default features without detectors, respects group-off, and fails open on corrupt settings', () => {
    expect(shouldWarmInstanceFeature('eidoverse', {})).toBe(false);
    expect(shouldWarmInstanceFeature('docker-containment', {})).toBe(false);
    expect(shouldWarmInstanceFeature('docker-containment', { instanceFeatures: { 'docker-containment': { enabled: true } } })).toBe(true);

    const commsOff = { instanceFeatureGroups: { comms: { enabled: false } } };
    expect(shouldWarmInstanceFeature('imessage', commsOff)).toBe(false);
    expect(shouldWarmInstanceFeature('facetime', commsOff)).toBe(false);
    expect(shouldWarmInstanceFeature('imessage', {
      ...commsOff,
      instanceFeatures: { imessage: { enabled: true } },
    })).toBe(true);

    expect(shouldWarmInstanceFeature('docker-containment', {}, { corrupt: true })).toBe(true);
    expect(shouldWarmInstanceFeature('rigging', { instanceFeatures: { rigging: { enabled: false } } }, { corrupt: true })).toBe(true);
  });
});
