import { describe, it, expect } from 'vitest';
import {
  POST_TOPICS,
  TOPIC_IDS,
  resolveTopicForDrillType,
  getTopic,
  isTopicEnabled,
  isMentalMathEnabled,
  isCognitiveEnabled,
  isBenchmarkEnabled,
  isSkillReviewEnabled,
  isMemoryItemEnabled,
} from './postTopics.js';
import { LLM_DRILL_TYPES, MATH_DRILL_TYPES, MEMORY_DRILL_TYPES, COGNITIVE_DRILL_TYPES, MORSE_DRILL_TYPES } from './postValidation.js';

describe('POST_TOPICS registry (issue #3252)', () => {
  it('has unique ids and a well-formed entry per topic', () => {
    expect(new Set(TOPIC_IDS).size).toBe(TOPIC_IDS.length);
    for (const t of POST_TOPICS) {
      expect(typeof t.id).toBe('string');
      expect(typeof t.label).toBe('string');
      expect(['session', 'standalone']).toContain(t.surface);
      expect(Array.isArray(t.drillTypes)).toBe(true);
      expect(t.drillTypes.length).toBeGreaterThan(0);
    }
  });

  it('never maps one drill type to two topics', () => {
    const all = POST_TOPICS.flatMap(t => t.drillTypes);
    expect(new Set(all).size).toBe(all.length);
  });

  it('keeps Morse standalone while Memory participates in composed sessions', () => {
    expect(getTopic('memory').surface).toBe('session');
    expect(getTopic('morse').surface).toBe('standalone');
    // Morse never posts a scored POST task, so it carries no coarse module.
    expect(getTopic('morse').module).toBeNull();
  });

  // The registry partitions the SAME drill types the config schema validates. If
  // it drifts, a drill type would either be ungated (no topic owns it) or the
  // Practice Plan would render a toggle the schema then rejects on save.
  it("each module's topics partition exactly that module's schema drill types", () => {
    const typesForModule = (module) => POST_TOPICS
      .filter(t => t.module === module)
      .flatMap(t => t.drillTypes)
      .sort();
    expect(typesForModule('llm-drills')).toEqual([...LLM_DRILL_TYPES].sort());
    expect(typesForModule('cognitive')).toEqual([...COGNITIVE_DRILL_TYPES].sort());
    expect(typesForModule('memory')).toEqual([...MEMORY_DRILL_TYPES].sort());
    expect(typesForModule('mental-math')).toEqual([...MATH_DRILL_TYPES].sort());
    // Morse carries a null module and its own drill-type list.
    expect(getTopic('morse').drillTypes).toEqual(MORSE_DRILL_TYPES);
  });
});

describe('resolveTopicForDrillType', () => {
  it('resolves each of the four llm-drills topics distinctly', () => {
    expect(resolveTopicForDrillType('bridge-word').id).toBe('wordplay');
    expect(resolveTopicForDrillType('wit-comeback').id).toBe('verbal');
    expect(resolveTopicForDrillType('what-if').id).toBe('imagination');
  });

  it('resolves standalone drill types', () => {
    expect(resolveTopicForDrillType('memory-element-flash').id).toBe('memory');
    expect(resolveTopicForDrillType('morse-copy').id).toBe('morse');
  });

  it('returns null for an unmapped type so callers can treat it as un-gated', () => {
    expect(resolveTopicForDrillType('some-future-drill')).toBeNull();
    expect(resolveTopicForDrillType(undefined)).toBeNull();
  });
});

describe('isTopicEnabled — absent = enabled (no migration)', () => {
  it('treats a legacy config with no topics key as everything enabled', () => {
    for (const id of TOPIC_IDS) expect(isTopicEnabled({}, id)).toBe(true);
    expect(isTopicEnabled(null, 'wordplay')).toBe(true);
    expect(isTopicEnabled(undefined, 'morse')).toBe(true);
  });

  it('only an explicit false disables', () => {
    expect(isTopicEnabled({ topics: { wordplay: {} } }, 'wordplay')).toBe(true);
    expect(isTopicEnabled({ topics: { wordplay: { enabled: true } } }, 'wordplay')).toBe(true);
    expect(isTopicEnabled({ topics: { wordplay: { enabled: false } } }, 'wordplay')).toBe(false);
  });

  it('leaves sibling topics untouched', () => {
    const config = { topics: { verbal: { enabled: false } } };
    expect(isTopicEnabled(config, 'verbal')).toBe(false);
    expect(isTopicEnabled(config, 'wordplay')).toBe(true);
  });

  it('treats an unknown topic id as enabled (forward-compat)', () => {
    expect(isTopicEnabled({ topics: {} }, 'not-a-topic')).toBe(true);
  });
});

describe('isBenchmarkEnabled', () => {
  it('enables benchmarks under legacy, absent, or both-enabled configs', () => {
    expect(isBenchmarkEnabled(undefined)).toBe(true);
    expect(isBenchmarkEnabled(null)).toBe(true);
    expect(isBenchmarkEnabled({})).toBe(true);
    expect(isBenchmarkEnabled({ topics: { math: { enabled: true }, cognitive: { enabled: true } } })).toBe(true);
    expect(isBenchmarkEnabled({ topics: { memory: { enabled: false }, learn: { enabled: false } } })).toBe(true);
  });

  it('disables benchmarks when math, cognitive, mentalMath, or cognitive module flags are disabled', () => {
    expect(isBenchmarkEnabled({ topics: { math: { enabled: false } } })).toBe(false);
    expect(isBenchmarkEnabled({ topics: { cognitive: { enabled: false } } })).toBe(false);
    expect(isBenchmarkEnabled({ topics: { math: { enabled: false }, cognitive: { enabled: false } } })).toBe(false);
    expect(isBenchmarkEnabled({ mentalMath: { enabled: false } })).toBe(false);
    expect(isBenchmarkEnabled({ cognitive: { enabled: false } })).toBe(false);
    expect(isBenchmarkEnabled({ mentalMath: { enabled: false }, cognitive: { enabled: true } })).toBe(false);
    expect(isBenchmarkEnabled({ mentalMath: { enabled: true }, cognitive: { enabled: false } })).toBe(false);
    expect(isBenchmarkEnabled({ mentalMath: { enabled: true }, cognitive: { enabled: true } })).toBe(true);
  });
});

describe('isMentalMathEnabled / isCognitiveEnabled', () => {
  it('require both topic and module enabled flags with absent = enabled', () => {
    expect(isMentalMathEnabled(undefined)).toBe(true);
    expect(isMentalMathEnabled({})).toBe(true);
    expect(isMentalMathEnabled({ topics: { math: { enabled: false } } })).toBe(false);
    expect(isMentalMathEnabled({ mentalMath: { enabled: false } })).toBe(false);
    expect(isMentalMathEnabled({ topics: { math: { enabled: true } }, mentalMath: { enabled: true } })).toBe(true);

    expect(isCognitiveEnabled(undefined)).toBe(true);
    expect(isCognitiveEnabled({})).toBe(true);
    expect(isCognitiveEnabled({ topics: { cognitive: { enabled: false } } })).toBe(false);
    expect(isCognitiveEnabled({ cognitive: { enabled: false } })).toBe(false);
    expect(isCognitiveEnabled({ topics: { cognitive: { enabled: true } }, cognitive: { enabled: true } })).toBe(true);
  });
});

describe('isSkillReviewEnabled', () => {
  it('preserves absent = enabled under empty or nullish configs', () => {
    expect(isSkillReviewEnabled(undefined, { drillType: 'multiplication', kind: 'multiplication' })).toBe(true);
    expect(isSkillReviewEnabled(null, { drillType: 'n-back', kind: 'cognitive' })).toBe(true);
    expect(isSkillReviewEnabled({}, { drillType: 'multiplication', kind: 'multiplication' })).toBe(true);
    expect(isSkillReviewEnabled({}, { drillType: 'n-back', kind: 'cognitive' })).toBe(true);
  });

  it('gates by topic, module, and per-drill flags for mentalMath and cognitive entries', () => {
    const mulEntry = { skillId: 'multiplication:L0', kind: 'multiplication', drillType: 'multiplication' };
    const powEntry = { skillId: 'powers:L0', kind: 'powers', drillType: 'powers' };
    const nBackEntry = { skillId: 'cognitive:n-back:L0', kind: 'cognitive', drillType: 'n-back' };
    const stroopEntry = { skillId: 'cognitive:stroop:L0', kind: 'cognitive', drillType: 'stroop' };

    expect(isSkillReviewEnabled({ topics: { math: { enabled: false } } }, mulEntry)).toBe(false);
    expect(isSkillReviewEnabled({ mentalMath: { enabled: false } }, mulEntry)).toBe(false);
    expect(isSkillReviewEnabled({ mentalMath: { enabled: false } }, nBackEntry)).toBe(true);

    expect(isSkillReviewEnabled({ topics: { cognitive: { enabled: false } } }, nBackEntry)).toBe(false);
    expect(isSkillReviewEnabled({ cognitive: { enabled: false } }, nBackEntry)).toBe(false);
    expect(isSkillReviewEnabled({ cognitive: { enabled: false } }, mulEntry)).toBe(true);

    const perDrillConfig = {
      mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: false }, powers: { enabled: true } } },
      cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: false }, stroop: { enabled: true } } },
    };
    expect(isSkillReviewEnabled(perDrillConfig, mulEntry)).toBe(false);
    expect(isSkillReviewEnabled(perDrillConfig, powEntry)).toBe(true);
    expect(isSkillReviewEnabled(perDrillConfig, nBackEntry)).toBe(false);
    expect(isSkillReviewEnabled(perDrillConfig, stroopEntry)).toBe(true);
  });

  it('supports legacy kind fallbacks when drillType is absent', () => {
    expect(isSkillReviewEnabled({ mentalMath: { drillTypes: { multiplication: { enabled: false } } } }, { kind: 'multiplication' })).toBe(false);
    expect(isSkillReviewEnabled({ mentalMath: { drillTypes: { powers: { enabled: false } } } }, { kind: 'powers' })).toBe(false);
    expect(isSkillReviewEnabled({ mentalMath: { drillTypes: { 'applied-numeracy': { enabled: false } } } }, { kind: 'applied-numeracy' })).toBe(false);
    expect(isSkillReviewEnabled({ mentalMath: { enabled: false } }, { kind: 'math-ladder' })).toBe(false);
    expect(isSkillReviewEnabled({ topics: { math: { enabled: false } } }, { kind: 'math-ladder' })).toBe(false);
    expect(isSkillReviewEnabled({ mentalMath: { enabled: true } }, { kind: 'math-ladder' })).toBe(true);
    expect(isSkillReviewEnabled({ cognitive: { enabled: false } }, { kind: 'cognitive' })).toBe(false);
    expect(isSkillReviewEnabled({ topics: { cognitive: { enabled: false } } }, { kind: 'cognitive' })).toBe(false);
    expect(isSkillReviewEnabled({ cognitive: { enabled: true } }, { kind: 'cognitive' })).toBe(true);
  });

  it('fails open for unmapped or unknown drill types and malformed entries', () => {
    const strictConfig = {
      topics: { math: { enabled: false }, cognitive: { enabled: false } },
      mentalMath: { enabled: false },
      cognitive: { enabled: false },
    };
    expect(isSkillReviewEnabled(strictConfig, { drillType: 'future-drill', kind: 'cognitive' })).toBe(true);
    expect(isSkillReviewEnabled(strictConfig, { kind: 'unknown-legacy-kind' })).toBe(true);
    expect(isSkillReviewEnabled(strictConfig, {})).toBe(true);
    expect(isSkillReviewEnabled(strictConfig, null)).toBe(true);
  });
});

describe('isMemoryItemEnabled', () => {
  it('enables every item under a legacy config', () => {
    expect(isMemoryItemEnabled({}, 'elements-song')).toBe(true);
    expect(isMemoryItemEnabled({ memory: {} }, 'raven')).toBe(true);
  });

  it('honors a per-item opt-out without touching siblings', () => {
    const config = { memory: { items: { 'elements-song': { enabled: false } } } };
    expect(isMemoryItemEnabled(config, 'elements-song')).toBe(false);
    expect(isMemoryItemEnabled(config, 'raven')).toBe(true);
  });

  it('a disabled memory TOPIC disables every item under it', () => {
    const config = { topics: { memory: { enabled: false } } };
    expect(isMemoryItemEnabled(config, 'raven')).toBe(false);
  });

  it('never filters an absent item id', () => {
    expect(isMemoryItemEnabled({ memory: { items: { x: { enabled: false } } } }, null)).toBe(true);
  });
});
