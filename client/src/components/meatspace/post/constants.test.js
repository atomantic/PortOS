import { describe, it, expect } from 'vitest';
import {
  computeDomainAverages, domainLabel, computeGoalProgress,
  POST_TOPICS, TOPIC_IDS, TOPIC_UI, DOMAINS, DRILL_TO_DOMAIN, composedSessionDrillTypes,
  appliedNumeracyAnswerCorrect,
  effectiveCognitiveDrillConfig,
  isMemorySpotCheckDue,
  isMemoryItemDue,
} from './constants';

describe('domainLabel', () => {
  it('maps known domain keys to their human label', () => {
    expect(domainLabel('math')).toBe('Mental Math');
    expect(domainLabel('verbal')).toBe('Verbal Agility');
  });

  it('labels the catch-all bucket "Other"', () => {
    expect(domainLabel('other')).toBe('Other');
  });

  it('falls back to the raw key for unknown domains', () => {
    expect(domainLabel('mystery')).toBe('mystery');
  });
});

describe('appliedNumeracyAnswerCorrect', () => {
  const unitQuestion = {
    expected: 1500,
    unit: 'm',
    unitOptions: { m: 1, km: 1000 },
    unitAliases: { meters: 'm', kilometers: 'km' },
  };

  // Must stay in step with correctAppliedAnswer in server/lib/post/postAppliedNumeracy.js:
  // this mirror drives the in-session feedback the server later re-scores.
  it('accepts a compatible equivalent unit and reads a bare number as the requested unit', () => {
    expect(appliedNumeracyAnswerCorrect('1.5 km', unitQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('1500', unitQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('1.5', unitQuestion)).toBe(false);
    expect(appliedNumeracyAnswerCorrect('1500 bananas', unitQuestion)).toBe(false);
  });

  it('accepts an equivalent fraction and rejects a zero denominator', () => {
    expect(appliedNumeracyAnswerCorrect('2/4', { expected: 0.5 })).toBe(true);
    expect(appliedNumeracyAnswerCorrect('2/0', { expected: 0.5 })).toBe(false);
  });

  it('honors absolute tolerance on repeating-decimal ratio questions', () => {
    const oneThirdQuestion = { expected: 1 / 3, tolerance: { absolute: 0.005 } };
    expect(appliedNumeracyAnswerCorrect('1/3', oneThirdQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('2/6', oneThirdQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('0.333', oneThirdQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('0.33', oneThirdQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('.333', oneThirdQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('0.3', oneThirdQuestion)).toBe(false);
    expect(appliedNumeracyAnswerCorrect('0.34', oneThirdQuestion)).toBe(false);

    const fourNinthsQuestion = { expected: 4 / 9, tolerance: { absolute: 0.005 } };
    expect(appliedNumeracyAnswerCorrect('4/9', fourNinthsQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('0.444', fourNinthsQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('0.44', fourNinthsQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('3/7', fourNinthsQuestion)).toBe(false);
    expect(appliedNumeracyAnswerCorrect('0.43', fourNinthsQuestion)).toBe(false);
  });

  it('ignores a redundant noun on a question that has no unit of its own', () => {
    expect(appliedNumeracyAnswerCorrect('72 cards', { expected: 72 })).toBe(true);
    expect(appliedNumeracyAnswerCorrect('71 cards', { expected: 72 })).toBe(false);
  });

  it('accepts thousands-grouped numbers and leading-dot decimals while rejecting malformed patterns', () => {
    expect(appliedNumeracyAnswerCorrect('1,500', unitQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('1,500 m', unitQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('1,500 meters', unitQuestion)).toBe(true);
    expect(appliedNumeracyAnswerCorrect('1,250.5', { expected: 1250.5 })).toBe(true);
    expect(appliedNumeracyAnswerCorrect('-1,250.5', { expected: -1250.5 })).toBe(true);
    expect(appliedNumeracyAnswerCorrect('.25', { expected: 0.25 })).toBe(true);
    expect(appliedNumeracyAnswerCorrect('-.5', { expected: -0.5 })).toBe(true);
    expect(appliedNumeracyAnswerCorrect('.5 km', { expected: 500, unit: 'm', unitOptions: { m: 1, km: 1000 } })).toBe(true);

    for (const invalid of ['1,5', ',500', '1,,500', '1,5000', '1234,567', '0,25', '0,250', '.', '-.', '1,500.']) {
      expect(appliedNumeracyAnswerCorrect(invalid, unitQuestion), invalid).toBe(false);
      expect(appliedNumeracyAnswerCorrect(invalid, { expected: 0.25 }), invalid).toBe(false);
    }
  });
});

describe('computeDomainAverages', () => {
  it('derives the domain from the drill TYPE, not the coarse module segment', () => {
    // pun-wordplay lives under the `wordplay` domain even though its coarse
    // module is `llm-drills`; multiplication is `math`.
    const result = computeDomainAverages({
      'mental-math:multiplication': 90,
      'llm-drills:pun-wordplay': 60,
    });
    const byKey = Object.fromEntries(result.map(d => [d.key, d]));
    expect(byKey.math.score).toBe(90);
    expect(byKey.math.label).toBe('Mental Math');
    expect(byKey.wordplay.score).toBe(60);
    expect(byKey.wordplay.label).toBe('Wordplay');
  });

  it('averages multiple drills within the same domain (rounded)', () => {
    // pun-wordplay + word-association are both `wordplay`: mean(60, 71) = 65.5 → 66
    const result = computeDomainAverages({
      'llm-drills:pun-wordplay': 60,
      'llm-drills:word-association': 71,
    });
    expect(result).toEqual([{ key: 'wordplay', label: 'Wordplay', score: 66 }]);
  });

  it('sorts strongest domain first', () => {
    const result = computeDomainAverages({
      'mental-math:multiplication': 40,
      'llm-drills:pun-wordplay': 90,
      'llm-drills:story-recall': 70,
    });
    expect(result.map(d => d.key)).toEqual(['wordplay', 'verbal', 'math']);
  });

  it('buckets unmapped drill types under "other"', () => {
    const result = computeDomainAverages({ 'legacy:removed-drill': 50 });
    expect(result).toEqual([{ key: 'other', label: 'Other', score: 50 }]);
  });

  it('returns an empty list for empty stats', () => {
    expect(computeDomainAverages({})).toEqual([]);
    expect(computeDomainAverages()).toEqual([]);
  });
});

describe('computeGoalProgress (issue #2100)', () => {
  it('reports progress for each set goal whose metric is known', () => {
    const rows = computeGoalProgress(
      { dailyMinutes: 20, weeklySessions: 5, streakTarget: 10 },
      { todayMinutes: 14, weekSessions: 5, currentStreak: 6 },
    );
    const byKey = Object.fromEntries(rows.map(r => [r.key, r]));
    expect(byKey.dailyMinutes.pct).toBe(70);
    expect(byKey.dailyMinutes.met).toBe(false);
    expect(byKey.weeklySessions.met).toBe(true);
    expect(byKey.weeklySessions.pct).toBe(100);
    expect(byKey.streakTarget.current).toBe(6);
  });

  it('skips goals whose metric is unavailable (e.g. Morse WPM with no data)', () => {
    const rows = computeGoalProgress(
      { morseWpmTarget: 15, streakTarget: 5 },
      { currentStreak: 3 }, // no morseWpm
    );
    expect(rows.map(r => r.key)).toEqual(['streakTarget']);
  });

  it('clamps pct to 100 when the target is exceeded', () => {
    const rows = computeGoalProgress({ streakTarget: 5 }, { currentStreak: 12 });
    expect(rows[0].pct).toBe(100);
    expect(rows[0].met).toBe(true);
  });

  it('returns no rows for absent goals', () => {
    expect(computeGoalProgress({}, { currentStreak: 5 })).toEqual([]);
    expect(computeGoalProgress(undefined, {})).toEqual([]);
  });
});

// TOPIC_UI is client-only (icons/colors have no server meaning), but a topic
// added to the server registry with no UI row would render unstyled and, for a
// domain, lose its per-domain time budget.
describe('TOPIC_UI covers the server topic registry', () => {
  it('declares an icon row for every topic', () => {
    expect(Object.keys(TOPIC_UI).sort()).toEqual([...TOPIC_IDS].sort());
    for (const id of TOPIC_IDS) expect(TOPIC_UI[id].icon, id).toBeTruthy();
  });
});

// Practice-topic registry (issue #3252). DOMAINS is now DERIVED from POST_TOPICS
// rather than hand-maintained, so these lock in that the derivation reproduces
// exactly what the launcher has always composed from.
describe('POST_TOPICS → DOMAINS derivation (issue #3252)', () => {
  it('derives exactly the seven scored domains, in order — Morse is not a domain', () => {
    expect(Object.keys(DOMAINS)).toEqual(['math', 'memory', 'learn', 'wordplay', 'verbal', 'imagination', 'cognitive']);
    expect(DOMAINS.morse).toBeUndefined();
  });

  it('keeps each domain\'s presentation fields', () => {
    for (const [key, domain] of Object.entries(DOMAINS)) {
      expect(domain.label, key).toBeTruthy();
      expect(domain.icon, key).toBeTruthy();
      expect(domain.color, key).toMatch(/^text-/);
      expect(domain.timeBudgetSec, key).toBeGreaterThan(0);
    }
  });

  it('includes the completed multi-blank recall drill in the session picker', () => {
    expect(POST_TOPICS.find(t => t.id === 'memory').drillTypes).toContain('memory-fill-blank');
    expect(DOMAINS.memory.drillTypes).toEqual(['memory-fill-blank', 'memory-sequence', 'memory-element-flash']);
    expect(DRILL_TO_DOMAIN['memory-fill-blank']).toBe('memory');
  });

  it('maps every domain drill type back to its domain', () => {
    for (const [key, domain] of Object.entries(DOMAINS)) {
      for (const type of domain.drillTypes) expect(DRILL_TO_DOMAIN[type]).toBe(key);
    }
  });
});

describe('composedSessionDrillTypes (issue #3252)', () => {
  const config = {
    mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true }, powers: { enabled: false } } },
    llmDrills: { enabled: true, drillTypes: { 'pun-wordplay': { enabled: true }, 'wit-comeback': {} } },
    cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true } } },
  };

  it('groups the drills a composed session would run, by topic', () => {
    expect(composedSessionDrillTypes(config)).toEqual({
      math: ['multiplication'],
      // `wit-comeback` has no `enabled` field — LLM drills are opt-OUT, so it runs.
      wordplay: ['pun-wordplay'],
      verbal: ['wit-comeback'],
      cognitive: ['n-back'],
    });
  });

  it('math drills are opt-IN: an entry with no `enabled` field does not run', () => {
    const out = composedSessionDrillTypes({ mentalMath: { drillTypes: { multiplication: {} } } });
    expect(out.math).toBeUndefined();
  });

  it('drops a topic the user switched off, keeping its module siblings', () => {
    const out = composedSessionDrillTypes({ ...config, topics: { verbal: { enabled: false } } });
    expect(out.wordplay).toEqual(['pun-wordplay']);
    expect(out.verbal).toBeUndefined();
  });

  it('still honors the coarse sessionModules filter', () => {
    const out = composedSessionDrillTypes({ ...config, sessionModules: ['mental-math'] });
    expect(Object.keys(out)).toEqual(['math']);
  });

  it('includes session-enabled memory but never standalone Morse', () => {
    const out = composedSessionDrillTypes({
      ...config,
      memory: { enabled: true, drillTypes: { 'memory-sequence': { enabled: true } } },
      morse: { enabled: true },
    });
    expect(out.memory).toEqual(['memory-sequence']);
    expect(out.morse).toBeUndefined();
  });

  it('previews only memory drills runnable with the enabled item pool', () => {
    const memoryConfig = {
      memory: {
        enabled: true,
        drillTypes: {
          'memory-fill-blank': { enabled: true },
          'memory-sequence': { enabled: true },
          'memory-element-flash': { enabled: true },
        },
        items: { 'elements-song': { enabled: false } },
      },
    };

    expect(composedSessionDrillTypes(memoryConfig, [
      { id: 'elements-song', content: { lines: [{ text: 'Hydrogen' }, { text: 'Helium' }] } },
      { id: 'example-memory', content: { lines: [{ text: 'First example line' }, { text: 'Second' }] } },
    ])).toEqual({ memory: ['memory-fill-blank', 'memory-sequence'] });
    // Lines too short to hide a word from would generate a drill with no questions.
    expect(composedSessionDrillTypes(memoryConfig, [
      { id: 'example-memory', content: { lines: [{ text: 'First' }, { text: 'Second' }] } },
    ])).toEqual({ memory: ['memory-sequence'] });
    expect(composedSessionDrillTypes(memoryConfig, [])).toEqual({});
  });

  it('omits Sequence Recall when enabled items have fewer than two usable lines', () => {
    const config = {
      memory: { enabled: true, drillTypes: { 'memory-sequence': { enabled: true } } },
    };
    expect(composedSessionDrillTypes(config, [
      { id: 'one-line', content: { lines: [{ text: 'Only line' }] } },
    ])).toEqual({});
  });
});

// Mirrors the server's progressive override in `resolveDrillConfig`
// (server/services/meatspace/meatspacePost.js). Anything that DESCRIBES a cognitive drill
// to the user has to resolve through this, or it explains the stored knobs while
// a different rung actually runs.
describe('effectiveCognitiveDrillConfig', () => {
  it('lets the ladder rung win over the stored knobs while progressive (the default)', () => {
    expect(effectiveCognitiveDrillConfig({ n: 1, length: 20 }, { config: { n: 3, stimulusMs: 2000 } }))
      .toEqual({ n: 3, length: 20, stimulusMs: 2000 });
  });

  it('keeps the stored knobs when progressive is explicitly off', () => {
    expect(effectiveCognitiveDrillConfig({ n: 1, progressive: false }, { config: { n: 3 } }))
      .toEqual({ n: 1, progressive: false });
  });

  it('flips digit-span recall direction with the rung, not the stored value', () => {
    expect(effectiveCognitiveDrillConfig(
      { direction: 'forward' },
      { config: { direction: 'backward', startLength: 4, maxLength: 6 } },
    ).direction).toBe('backward');
  });

  it('falls back to the stored config when the rung has not loaded or the type has no ladder', () => {
    expect(effectiveCognitiveDrillConfig({ mode: 'choice' }, null)).toEqual({ mode: 'choice' });
    expect(effectiveCognitiveDrillConfig({ mode: 'choice' }, {})).toEqual({ mode: 'choice' });
  });

  it('tolerates a missing stored config', () => {
    expect(effectiveCognitiveDrillConfig(undefined, null)).toEqual({});
  });
});

describe('isMemorySpotCheckDue / isMemoryItemDue', () => {
  it('derives the next recurring due date for legacy verified items while preserving spotCheckCompletedAt', () => {
    const legacyVerified = {
      mastery: {
        retention: {
          status: 'mastered',
          masteredAt: '2026-05-01T00:00:00.000Z',
          spotCheckAt: '2026-06-01T00:00:00.000Z',
          spotCheckCompletedAt: '2026-06-01T00:00:00.000Z',
        },
      },
      schedule: { intervalDays: 31, nextReview: '2026-06-01T00:00:00.000Z' },
    };

    expect(isMemorySpotCheckDue(legacyVerified, Date.parse('2026-06-01T00:00:00.000Z'))).toBe(false);
    expect(isMemorySpotCheckDue(legacyVerified, Date.parse('2026-08-01T00:00:00.000Z'))).toBe(false);
    expect(isMemorySpotCheckDue(legacyVerified, Date.parse('2026-08-02T00:00:00.000Z'))).toBe(true);
    expect(isMemoryItemDue(legacyVerified, Date.parse('2026-08-02T00:00:00.000Z'))).toBe(true);
    expect(legacyVerified.mastery.retention.spotCheckCompletedAt).toBe('2026-06-01T00:00:00.000Z');
  });
});

// @vitest-environment node
