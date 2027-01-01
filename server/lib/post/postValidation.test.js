import { describe, it, expect } from 'vitest';
import {
  postLlmScoreRequestSchema,
  postConfigUpdateSchema,
  postSessionSubmitSchema,
  postDrillRequestSchema,
  trainingEntrySchema,
  trainingRunSubmitSchema,
  memoryItemCreateSchema,
  memoryItemUpdateSchema,
  memoryScheduleSchema,
  memoryPracticeSchema,
  LLM_DRILL_TYPES,
  POST_MODULES,
  POST_SUPPORTED_MEMORY_TYPES,
  POST_QUICK_DURATION_MINUTES,
  postQuickSessionPlanSchema,
  postBenchmarkSchema,
  postConditionsSchema,
  postRhetoricEvaluationRequestSchema,
} from './postValidation.js';
import { RHETORIC_RUBRICS } from './postRhetoric.js';
import { getTopic, POST_TOPICS } from './postTopics.js';

describe('postBenchmarkSchema', () => {
  it('accepts versioned benchmark metadata', () => {
    expect(postBenchmarkSchema.parse({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v1',
      formId: 'a',
    })).toEqual({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v1',
      formId: 'a',
    });
  });

  it('keeps benchmark metadata optional for legacy sessions', () => {
    expect(postSessionSubmitSchema.parse({
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math',
        type: 'doubling-chain',
        questions: [{ prompt: '2 x 2', expected: 4, answered: 4, responseMs: 100 }],
        totalMs: 100,
      }],
    }).benchmark).toBeUndefined();
  });
});

// Structured session conditions (issue #4442) — fixed enums instead of the
// legacy free-text `tags` map, so values are filterable/comparable.
describe('postConditionsSchema', () => {
  it('accepts every field set', () => {
    expect(postConditionsSchema.parse({
      sleepQuality: 'good',
      caffeine: 'moderate',
      stress: 'low',
      note: 'felt sharp today',
    })).toEqual({
      sleepQuality: 'good',
      caffeine: 'moderate',
      stress: 'low',
      note: 'felt sharp today',
    });
  });

  it('accepts an empty object — every field is optional', () => {
    expect(postConditionsSchema.parse({})).toEqual({});
  });

  it('rejects a value outside the fixed enum', () => {
    expect(() => postConditionsSchema.parse({ sleepQuality: 'terrible' })).toThrow();
    expect(() => postConditionsSchema.parse({ caffeine: '1 cup' })).toThrow();
    expect(() => postConditionsSchema.parse({ stress: 'extreme' })).toThrow();
  });

  it('trims the note and rejects one over 500 chars', () => {
    expect(postConditionsSchema.parse({ note: '  short  ' }).note).toBe('short');
    expect(() => postConditionsSchema.parse({ note: 'x'.repeat(501) })).toThrow();
  });

  it('flows through postSessionSubmitSchema as an optional field', () => {
    const parsed = postSessionSubmitSchema.parse({
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math',
        type: 'doubling-chain',
        questions: [{ prompt: '2 x 2', expected: 4, answered: 4, responseMs: 100 }],
        totalMs: 100,
      }],
      conditions: { sleepQuality: 'poor', stress: 'high' },
    });
    expect(parsed.conditions).toEqual({ sleepQuality: 'poor', stress: 'high' });
  });

  it('legacy tags and structured conditions coexist independently', () => {
    const parsed = postSessionSubmitSchema.parse({
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math',
        type: 'doubling-chain',
        questions: [{ prompt: '2 x 2', expected: 4, answered: 4, responseMs: 100 }],
        totalMs: 100,
      }],
      tags: { sleep: 'ok-ish, hand-typed' },
      conditions: { sleepQuality: 'fair' },
    });
    expect(parsed.tags).toEqual({ sleep: 'ok-ish, hand-typed' });
    expect(parsed.conditions).toEqual({ sleepQuality: 'fair' });
  });
});

describe('postConfigUpdateSchema llmDrills', () => {
  // Regression: the config UI (PostDrillConfig.jsx) exposed only 5 of the 14
  // LLM drill types. All 14 are generatable server-side and must be persistable
  // via PUT /post/config, so the schema must accept a per-type config for each.
  it('accepts a config entry for every LLM drill type', () => {
    const drillTypes = Object.fromEntries(
      LLM_DRILL_TYPES.map(type => [type, { enabled: true, count: 3, timeLimitSec: 120 }])
    );
    const parsed = postConfigUpdateSchema.parse({
      llmDrills: { enabled: true, providerId: null, model: null, drillTypes }
    });
    expect(Object.keys(parsed.llmDrills.drillTypes)).toHaveLength(14);
    expect(Object.keys(parsed.llmDrills.drillTypes).sort()).toEqual([...LLM_DRILL_TYPES].sort());
  });

  it('rejects an unknown LLM drill type key', () => {
    expect(() => postConfigUpdateSchema.parse({
      llmDrills: { drillTypes: { 'not-a-drill': { enabled: true } } }
    })).toThrow();
  });

  it('accepts the opt-in adaptive difficulty toggle', () => {
    expect(postConfigUpdateSchema.parse({ adaptive: { enabled: true } }).adaptive).toEqual({ enabled: true });
    expect(postConfigUpdateSchema.parse({ adaptive: { enabled: false } }).adaptive).toEqual({ enabled: false });
    // Additive + optional — a config with no adaptive key stays valid.
    expect(postConfigUpdateSchema.parse({}).adaptive).toBeUndefined();
  });

  it('accepts the opt-in daily reminder block with a well-formed HH:MM time', () => {
    const parsed = postConfigUpdateSchema.parse({ reminder: { enabled: true, time: '09:30' } });
    expect(parsed.reminder).toEqual({ enabled: true, time: '09:30' });
    // Additive + optional — a config with no reminder key stays valid.
    expect(postConfigUpdateSchema.parse({}).reminder).toBeUndefined();
  });

  it('rejects a malformed reminder time', () => {
    expect(() => postConfigUpdateSchema.parse({ reminder: { enabled: true, time: '9:30' } })).toThrow();
    expect(() => postConfigUpdateSchema.parse({ reminder: { enabled: true, time: '25:00' } })).toThrow();
    expect(() => postConfigUpdateSchema.parse({ reminder: { enabled: true, time: 'nine am' } })).toThrow();
  });

  // Regression: the native <input type="time"> can be cleared to '' by the
  // user (backspace/keyboard). Without this, an empty time rejected the WHOLE
  // config PUT — including unrelated mentalMath/adaptive/cognitive/llmDrills
  // edits sent in the same request — instead of just leaving the reminder
  // time unchanged.
  it('treats an empty reminder time as absent rather than rejecting the whole request', () => {
    const parsed = postConfigUpdateSchema.parse({
      adaptive: { enabled: true },
      reminder: { enabled: true, time: '' }
    });
    expect(parsed.reminder).toEqual({ enabled: true });
    expect(parsed.adaptive).toEqual({ enabled: true });
  });
});

describe('rhetoric evaluator configuration', () => {
  it('accepts an explicit provider, model, and effort without making the block required', () => {
    const parsed = postConfigUpdateSchema.parse({
      rhetoricEvaluator: { enabled: true, providerId: 'example-provider', model: 'example-model', effort: 'high' },
    });
    expect(parsed.rhetoricEvaluator).toEqual({
      enabled: true, providerId: 'example-provider', model: 'example-model', effort: 'high',
    });
    expect(postConfigUpdateSchema.parse({}).rhetoricEvaluator).toBeUndefined();
  });

  it('accepts an empty effort sentinel as absent', () => {
    expect(postConfigUpdateSchema.parse({ rhetoricEvaluator: { effort: '' } }).rhetoricEvaluator).toEqual({});
  });

  it('bounds one background evaluation request', () => {
    const parsed = postRhetoricEvaluationRequestSchema.parse({
      attemptId: 'round-1:1',
      mode: 'meter',
      prompt: 'Write a line about an empty station.',
      response: 'The last train sighs softly through the rain.',
      providerId: 'example-provider',
      model: 'example-model',
      effort: 'high',
    });
    expect(parsed.mode).toBe('meter');
    expect(() => postRhetoricEvaluationRequestSchema.parse({ ...parsed, mode: 'not-a-mode' })).toThrow();
  });
});

describe('postConfigUpdateSchema cognitive compatibility', () => {
  it('accepts a legacy six-drill map after newer cognitive types are added', () => {
    const legacyTypes = ['n-back', 'digit-span', 'stroop', 'schulte-table', 'mental-rotation', 'reaction-time'];
    const drillTypes = Object.fromEntries(legacyTypes.map(type => [type, { enabled: true }]));
    const parsed = postConfigUpdateSchema.parse({ cognitive: { enabled: true, drillTypes } });
    expect(Object.keys(parsed.cognitive.drillTypes)).toEqual(legacyTypes);
  });
});

describe('Applied Numeracy validation', () => {
  it('accepts the persisted replay key and complexity configuration', () => {
    const parsed = postConfigUpdateSchema.parse({
      mentalMath: {
        drillTypes: Object.fromEntries(
          getTopic('math').drillTypes.map(type => [type, type === 'applied-numeracy'
            ? { enabled: true, count: 5, difficulty: 3, family: 'unit', seed: 4443, timeLimitSec: 150 }
            : { enabled: true, count: 5, timeLimitSec: 120 }])
        ),
      },
    });
    expect(parsed.mentalMath.drillTypes['applied-numeracy']).toMatchObject({ difficulty: 3, family: 'unit', seed: 4443 });
  });

  it('rejects an out-of-range seed, difficulty, or family', () => {
    const withApplied = (entry) => ({
      mentalMath: { drillTypes: Object.fromEntries(getTopic('math').drillTypes.map(type => [type, type === 'applied-numeracy' ? entry : { enabled: true }])) },
    });
    expect(() => postConfigUpdateSchema.parse(withApplied({ seed: -1 }))).toThrow();
    expect(() => postConfigUpdateSchema.parse(withApplied({ difficulty: 4 }))).toThrow();
    expect(() => postConfigUpdateSchema.parse(withApplied({ family: 'tax' }))).toThrow();
  });
});

describe('Morse drill types stay scoped to the training log', () => {
  // Regression: MORSE_DRILL_TYPES must never be spliced into the shared
  // DRILL_TYPES array — that array also backs the *scored* session submit
  // schema (postSessionSubmitSchema.tasks[].type) and server-side drill
  // generation (postDrillRequestSchema.type). meatspacePost.js's scoring
  // dispatch only special-cases LLM/MEMORY/COGNITIVE types and falls through
  // everything else to the math-expression scorer — a Morse type would pass
  // validation there but silently mis-score as a failed math drill instead of
  // being rejected. Morse only ever posts through trainingEntrySchema.
  it('rejects a Morse type on the scored-session task schema', () => {
    expect(() => postSessionSubmitSchema.parse({
      modules: ['morse'],
      tasks: [{ module: 'morse', type: 'morse-copy', totalMs: 1000 }]
    })).toThrow();
  });

  it('rejects a Morse type on the server-side drill-generation request schema', () => {
    expect(() => postDrillRequestSchema.parse({ type: 'morse-copy' })).toThrow();
  });

  it('accepts every Morse drill type on the training-log entry schema', () => {
    for (const drillType of ['morse-copy', 'morse-head-copy', 'morse-send']) {
      const parsed = trainingEntrySchema.parse({
        module: 'morse', drillType, questionCount: 10, correctCount: 8, totalMs: 5000
      });
      expect(parsed.drillType).toBe(drillType);
    }
  });
});

describe('Rhetoric drill types stay scoped to the training log', () => {
  it('accepts each standalone rhetoric exercise without making it a generatable POST drill', () => {
    for (const drillType of ['rhetoric-meter', 'rhetoric-diacope', 'rhetoric-chiasmus', 'rhetoric-progressia', 'rhetoric-brainstorm']) {
      const parsed = trainingEntrySchema.parse({
        module: 'rhetoric', drillType, questionCount: 5, correctCount: 4, totalMs: 60000,
      });
      expect(parsed.drillType).toBe(drillType);
      expect(() => postDrillRequestSchema.parse({ type: drillType })).toThrow();
    }
  });
});

describe('trainingEntrySchema wordplay drill types (issue #2097)', () => {
  // Regression: the standalone Wordplay tab (WordplayTrainer.jsx) never
  // persisted practice — fixed by submitting these four LLM drill types
  // through trainingEntrySchema, same as the in-session runner already does.
  // They flow in via DRILL_TYPES (LLM_DRILL_TYPES ⊂ DRILL_TYPES), not the
  // Morse-only union member, so this locks that acceptance in place.
  it('accepts every wordplay drill type on the training-log entry schema', () => {
    for (const drillType of ['compound-chain', 'bridge-word', 'double-meaning', 'idiom-twist']) {
      const parsed = trainingEntrySchema.parse({
        module: 'llm-drills', drillType, questionCount: 5, correctCount: 4, totalMs: 60000
      });
      expect(parsed.drillType).toBe(drillType);
    }
  });

  it('still rejects an unknown drill type', () => {
    expect(() => trainingEntrySchema.parse({
      module: 'llm-drills', drillType: 'not-a-real-drill', questionCount: 5, correctCount: 4, totalMs: 60000
    })).toThrow();
  });
});

describe('trainingEntrySchema per-question breakdown (issue #2114)', () => {
  // Follow-up to #2097: the training log previously kept only round-level
  // aggregates. `questions` is optional/additive so legacy entries with no
  // breakdown stay valid.
  it('accepts a training entry with no questions field (back-compat)', () => {
    const parsed = trainingEntrySchema.parse({
      module: 'llm-drills', drillType: 'compound-chain', questionCount: 5, correctCount: 4, totalMs: 60000
    });
    expect(parsed.questions).toBeUndefined();
  });

  it('accepts and preserves a per-question breakdown for a wordplay entry', () => {
    const parsed = trainingEntrySchema.parse({
      module: 'llm-drills',
      drillType: 'bridge-word',
      questionCount: 2,
      correctCount: 1,
      totalMs: 45000,
      questions: [
        { prompt: 'news___', response: 'paper', responseMs: 4200, score: 85, feedback: 'Nice.', correct: true },
        { items: ['firehouse', 'firewall'], responseMs: 5100, score: 40, feedback: 'Partial credit.', correct: false },
      ],
    });
    expect(parsed.questions).toHaveLength(2);
    expect(parsed.questions[0]).toMatchObject({ prompt: 'news___', response: 'paper', score: 85, correct: true });
    expect(parsed.questions[1]).toMatchObject({ items: ['firehouse', 'firewall'], score: 40, correct: false });
  });

  it('rejects a question entry with an out-of-range score', () => {
    expect(() => trainingEntrySchema.parse({
      module: 'llm-drills', drillType: 'bridge-word', questionCount: 1, correctCount: 0, totalMs: 1000,
      questions: [{ prompt: 'x', score: 150 }],
    })).toThrow();
  });

  it('accepts a rhetoric question with a validated evaluator report', () => {
    const parsed = trainingEntrySchema.parse({
      module: 'rhetoric',
      drillType: 'rhetoric-meter',
      questionCount: 1,
      correctCount: 1,
      totalMs: 1000,
      questions: [{
        id: 'round-1:1',
        prompt: 'Write a line about an empty station.',
        response: 'The last train sighs softly through the rain.',
        responseMs: 900,
        selfRating: 5,
        score: 100,
        correct: true,
        evaluation: {
          overallScore: 84,
          dimensions: RHETORIC_RUBRICS.meter.map(({ id }) => ({ id, score: 84, feedback: 'Specific evidence.' })),
          summary: 'A strong attempt.',
          provenance: { rubricVersion: 'rhetoric-evaluator-v1', providerId: 'example-provider', model: 'example-model', effort: 'high' },
        },
      }],
    });
    expect(parsed.questions[0].evaluation.provenance.model).toBe('example-model');
  });
});

describe('questionResultSchema chunkId/element (issue #2016)', () => {
  // Regression: memory-sequence/memory-element-flash answers must carry
  // chunkId/element through postSessionSubmitSchema so submitPostSession can
  // merge chunk/element mastery (mergeMasteryFromSession) — Zod's default
  // strip mode would otherwise silently drop these fields.
  it('accepts and preserves chunkId on a memory-sequence question', () => {
    const parsed = postSessionSubmitSchema.parse({
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-sequence',
        memoryItemId: 'song-1',
        questions: [{ prompt: 'line one', expected: 'line two', answered: 'line two', correct: true, responseMs: 500, chunkId: 'verse-1' }],
        totalMs: 500
      }]
    });
    expect(parsed.tasks[0].questions[0].chunkId).toBe('verse-1');
  });

  it('accepts and preserves element on a memory-element-flash question', () => {
    const parsed = postSessionSubmitSchema.parse({
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-element-flash',
        memoryItemId: 'elements-song',
        questions: [{ prompt: 'H', expected: 'Hydrogen', answered: 'Hydrogen', correct: true, responseMs: 300, element: 'H' }],
        totalMs: 300
      }]
    });
    expect(parsed.tasks[0].questions[0].element).toBe('H');
  });

  it('accepts a question with neither chunkId nor element (math/LLM/cognitive drills)', () => {
    const parsed = postSessionSubmitSchema.parse({
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math',
        type: 'doubling-chain',
        questions: [{ prompt: '2 x 2', expected: 4, answered: 4, responseMs: 200 }],
        totalMs: 200
      }]
    });
    expect(parsed.tasks[0].questions[0].chunkId).toBeUndefined();
    expect(parsed.tasks[0].questions[0].element).toBeUndefined();
  });

  it('preserves optional unseen flag on both scored sessions and training runs', () => {
    const scored = postSessionSubmitSchema.parse({
      modules: ['learn'],
      tasks: [{
        module: 'learn',
        type: 'learn-cards',
        questions: [
          { prompt: 'Card 1', expected: 'Alpha', answered: 'Alpha', correct: true, responseMs: 400, cardId: 'c1' },
          { prompt: 'Card 2', expected: 'Beta', answered: null, correct: false, responseMs: 0, cardId: 'c2', unseen: true },
        ],
        totalMs: 400,
      }],
    });
    expect(scored.tasks[0].questions[0].unseen).toBeUndefined();
    expect(scored.tasks[0].questions[1].unseen).toBe(true);

    const training = trainingRunSubmitSchema.parse({
      id: '11111111-1111-4111-8111-111111111111',
      attempts: [{
        id: 'attempt-1',
        module: 'memory',
        drillType: 'memory-sequence',
        memoryItemId: 'song-1',
        questionCount: 2,
        correctCount: 1,
        latencyMs: 500,
        questions: [
          { prompt: 'line one', expected: 'line two', answered: 'line two', correct: true, responseMs: 500, chunkId: 'v1' },
          { prompt: 'line two', expected: 'line three', answered: null, correct: false, responseMs: 0, chunkId: 'v2', unseen: true },
        ],
      }],
    });
    expect(training.attempts[0].questions[0].unseen).toBeUndefined();
    expect(training.attempts[0].questions[1].unseen).toBe(true);
  });

  // Both keys index plain-object mastery maps; `__proto__` would write the
  // mastery update onto Object.prototype.
  it.each(['__proto__', 'constructor', 'prototype'])('rejects %s as a mastery chunk or element key', (key) => {
    const session = (question) => ({
      modules: ['memory'],
      tasks: [{ module: 'memory', type: 'memory-sequence', memoryItemId: 'song-1', questions: [{ prompt: 'a', expected: 'b', answered: 'b', correct: true, responseMs: 1, ...question }], totalMs: 1 }],
    });
    expect(postSessionSubmitSchema.safeParse(session({ chunkId: key })).success).toBe(false);
    expect(postSessionSubmitSchema.safeParse(session({ element: key })).success).toBe(false);
    // Each fill-blank answer's element is merged as its own mastery key.
    expect(postSessionSubmitSchema.safeParse(session({ answered: [{ index: 0, value: 'b', element: key }] })).success).toBe(false);
    expect(memoryPracticeSchema.safeParse({ mode: 'sequence', chunkId: key, results: [{ correct: true }] }).success).toBe(false);
    expect(memoryPracticeSchema.safeParse({ mode: 'element-flash', results: [{ correct: true, element: key }] }).success).toBe(false);
    expect(memoryPracticeSchema.safeParse({ mode: 'sequence', chunkId: 'verse-1', results: [{ correct: true, chunkId: 'verse-1' }] }).success).toBe(true);
    // An item saved with such a chunk id could never be practiced.
    const item = (id) => ({ title: 'Song', type: 'song', lines: ['a'], chunks: [{ id, lineRange: [0, 0], label: 'Verse' }] });
    expect(memoryItemCreateSchema.safeParse(item(key)).success).toBe(false);
    expect(memoryItemCreateSchema.safeParse(item('verse-1')).success).toBe(true);
  });

  it('accepts a null chunkId (question with no matching chunk)', () => {
    const parsed = postSessionSubmitSchema.parse({
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-sequence',
        memoryItemId: 'song-1',
        questions: [{ prompt: 'line one', expected: 'line two', answered: null, correct: false, responseMs: 500, chunkId: null }],
        totalMs: 500
      }]
    });
    expect(parsed.tasks[0].questions[0].chunkId).toBeNull();
  });

  it('accepts and preserves indexed multi-blank responses', () => {
    const parsed = postSessionSubmitSchema.parse({
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-fill-blank',
        questions: [{
          prompt: 'The ____ ____',
          expected: 'quick',
          answered: [
            { index: 1, value: 'quick', expected: 'quick', correct: true },
            { index: 2, value: 'slow', expected: 'fox', correct: false },
          ],
          correct: false,
          responseMs: 800,
        }],
        totalMs: 800,
      }],
    });
    expect(parsed.tasks[0].questions[0].answered).toHaveLength(2);
    expect(parsed.tasks[0].questions[0].answered[1].index).toBe(2);
  });
});

describe('postSessionSubmitSchema Schulte evidence metrics', () => {
  it('preserves server-recomputed attempt and error counts on the task shape', () => {
    const parsed = postSessionSubmitSchema.parse({
      modules: ['cognitive'],
      tasks: [{
        module: 'cognitive',
        type: 'schulte-table',
        questions: [{ prompt: '1', index: 0, expected: 1, answered: 2, correct: false, responseMs: 300 }],
        attemptCount: 2,
        errorCount: 1,
        totalMs: 300,
      }],
    });
    expect(parsed.tasks[0]).toMatchObject({ attemptCount: 2, errorCount: 1 });
  });
});

describe('postSessionSubmitSchema.modules — enum of known modules (issue #2099, fix #6)', () => {
  // Regression: `modules` (session-level) and each task's `module` were both
  // z.array(z.string())/z.string() — any typo'd string passed validation and
  // then silently created a phantom bucket in getPostStats().byModule, keyed
  // off task.module. Now both must be one of POST_MODULES.
  it('accepts every known module', () => {
    for (const module of POST_MODULES) {
      const parsed = postSessionSubmitSchema.parse({
        modules: [module],
        tasks: [{ module, type: 'doubling-chain', totalMs: 100 }]
      });
      expect(parsed.modules).toEqual([module]);
    }
  });

  it('rejects an unknown module string on the session-level modules array', () => {
    expect(() => postSessionSubmitSchema.parse({
      modules: ['mentalmath'], // typo — missing the hyphen
      tasks: [{ module: 'mental-math', type: 'doubling-chain', totalMs: 100 }]
    })).toThrow();
  });

  it('rejects an unknown module string on a task — the actual byModule phantom-bucket vector', () => {
    expect(() => postSessionSubmitSchema.parse({
      modules: ['mental-math'],
      tasks: [{ module: 'mentalmath', type: 'doubling-chain', totalMs: 100 }]
    })).toThrow();
  });

  it('rejects an unknown module on postConfigUpdateSchema.sessionModules', () => {
    expect(() => postConfigUpdateSchema.parse({ sessionModules: ['not-a-module'] })).toThrow();
    expect(postConfigUpdateSchema.parse({ sessionModules: ['memory'] }).sessionModules).toEqual(['memory']);
  });
});

describe('postConfigUpdateSchema goals (issue #2100)', () => {
  it('accepts a full goals block within bounds', () => {
    const parsed = postConfigUpdateSchema.parse({
      goals: { dailyMinutes: 20, weeklySessions: 5, streakTarget: 30, morseWpmTarget: 15 },
    });
    expect(parsed.goals).toEqual({ dailyMinutes: 20, weeklySessions: 5, streakTarget: 30, morseWpmTarget: 15 });
  });

  it('accepts a partial goals block (any subset of targets)', () => {
    expect(postConfigUpdateSchema.parse({ goals: { streakTarget: 10 } }).goals).toEqual({ streakTarget: 10 });
    expect(postConfigUpdateSchema.parse({ goals: {} }).goals).toEqual({});
  });

  it('stays valid for a legacy config with no goals key', () => {
    // Back-compat: a config that predates goals must not 400.
    expect(() => postConfigUpdateSchema.parse({ sessionModules: ['mental-math'] })).not.toThrow();
    expect(postConfigUpdateSchema.parse({ mentalMath: { enabled: true } }).goals).toBeUndefined();
  });

  it('rejects out-of-bounds or wrong-typed goal values', () => {
    expect(() => postConfigUpdateSchema.parse({ goals: { dailyMinutes: 0 } })).toThrow();
    expect(() => postConfigUpdateSchema.parse({ goals: { dailyMinutes: 5000 } })).toThrow();
    expect(() => postConfigUpdateSchema.parse({ goals: { streakTarget: 1.5 } })).toThrow();
    expect(() => postConfigUpdateSchema.parse({ goals: { morseWpmTarget: 200 } })).toThrow();
    expect(() => postConfigUpdateSchema.parse({ goals: { weeklySessions: 'lots' } })).toThrow();
  });
});

describe('Quick POST session budget validation', () => {
  it('accepts and preserves every supported persisted duration preset', () => {
    for (const quickDurationMin of POST_QUICK_DURATION_MINUTES) {
      expect(postConfigUpdateSchema.parse({ quickDurationMin }).quickDurationMin).toBe(quickDurationMin);
    }
    expect(() => postConfigUpdateSchema.parse({ quickDurationMin: 7 })).toThrow();
  });

  it('accepts the preview metadata persisted with a composed session', () => {
    const plan = postQuickSessionPlanSchema.parse({
      targetDurationSec: 300,
      estimatedDurationSec: 270,
      toleranceSec: 30,
      omittedDomains: ['imagination'],
      omittedReviews: ['Old powers'],
      selectedTypes: ['multiplication', 'n-back'],
    });
    expect(plan.targetDurationSec).toBe(300);
    expect(postSessionSubmitSchema.parse({
      modules: ['mental-math'],
      tasks: [{ module: 'mental-math', type: 'doubling-chain', totalMs: 100 }],
      startedAt: '2026-08-17T12:00:00.000Z',
      plan,
    }).plan).toEqual(plan);
  });
});

describe('POST_SUPPORTED_MEMORY_TYPES (issue #2099, fix #1)', () => {
  // Regression: memory-fill-blank used to be absent, which forced its score
  // to 0 and skipped schedule/mastery advancement in submitPostSession.
  it('includes memory-fill-blank alongside memory-sequence and memory-element-flash', () => {
    expect(POST_SUPPORTED_MEMORY_TYPES).toEqual(
      expect.arrayContaining(['memory-fill-blank', 'memory-sequence', 'memory-element-flash'])
    );
  });
});

describe('postLlmScoreRequestSchema', () => {
  // Regression: Zod's default strip mode dropped `questionIndex` from each
  // response, so the server scorer fell back to the response-array index
  // (always 0 for single-response submits) and every answer was scored against
  // the FIRST prompt of the drill. Affected bridge-word, idiom-twist,
  // double-meaning, etc.
  it('preserves questionIndex on each response', () => {
    const parsed = postLlmScoreRequestSchema.parse({
      type: 'bridge-word',
      drillData: { puzzles: [{ answer: 'a' }, { answer: 'b' }] },
      responses: [{ questionIndex: 1, response: 'b', responseMs: 1000 }],
      timeLimitMs: 120000
    });
    expect(parsed.responses[0].questionIndex).toBe(1);
  });

  it('accepts responses without questionIndex (back-compat)', () => {
    const parsed = postLlmScoreRequestSchema.parse({
      type: 'idiom-twist',
      drillData: { challenges: [{ idiom: 'Break the ice', domain: 'Programming' }] },
      responses: [{ response: 'twist', responseMs: 1000 }],
      timeLimitMs: 60000
    });
    expect(parsed.responses[0].questionIndex).toBeUndefined();
  });

  it('rejects negative questionIndex', () => {
    expect(() => postLlmScoreRequestSchema.parse({
      type: 'bridge-word',
      drillData: {},
      responses: [{ questionIndex: -1, responseMs: 0 }],
      timeLimitMs: 60000
    })).toThrow();
  });

  it('rejects semantic drill requests above the one-batch item limit', () => {
    const hundredItems = Array.from({ length: 100 }, (_, index) => `item-${index}`);
    const request = {
      type: 'verbal-fluency',
      drillData: { categories: [{ category: 'Animals', minExpected: 5 }, { category: 'Plants', minExpected: 5 }] },
      responses: [
        { items: hundredItems, responseMs: 1000 },
        { items: hundredItems, responseMs: 1000 },
      ],
      timeLimitMs: 60000,
    };

    expect(postLlmScoreRequestSchema.parse(request).responses).toHaveLength(2);
    expect(() => postLlmScoreRequestSchema.parse({
      ...request,
      responses: [...request.responses, { questionIndex: 0, items: ['overflow'], responseMs: 1000 }],
    })).toThrow(/at most 200 items/i);
  });
});

describe('postSessionSubmitSchema LLM evaluation contract', () => {
  const provenance = {
    generator: {
      schemaVersion: '1', promptVersion: '1', providerId: 'provider-a', model: 'model-a', apiKey: 'strip-me',
    },
    scorer: {
      kind: 'llm', rubricVersion: '1', providerId: 'provider-a', model: 'model-a', authHeader: 'strip-me',
    },
  };

  const task = (evaluation) => ({
    module: 'llm-drills',
    type: 'word-association',
    score: 80,
    responses: [{ response: 'ocean blue', responseMs: 1000, llmScore: 80, llmFeedback: 'Relevant' }],
    evaluation,
    totalMs: 1000,
  });

  it('preserves the producer shape and strips undeclared provenance secrets', () => {
    const parsed = postSessionSubmitSchema.parse({
      modules: ['llm-drills'],
      tasks: [task({
        overallScore: 80,
        scores: [{ score: 80, feedback: 'Relevant' }],
        summary: 'Good response',
        provenance,
      })],
    });

    expect(parsed.tasks[0].evaluation).toEqual({
      overallScore: 80,
      scores: [{ score: 80, feedback: 'Relevant' }],
      summary: 'Good response',
      provenance: {
        generator: { schemaVersion: '1', promptVersion: '1', providerId: 'provider-a', model: 'model-a' },
        scorer: { kind: 'llm', rubricVersion: '1', providerId: 'provider-a', model: 'model-a' },
      },
    });
    expect(JSON.stringify(parsed.tasks[0].evaluation)).not.toContain('strip-me');
  });

  it('normalizes historical evaluation fields with an explicit legacy sentinel', () => {
    const parsed = postSessionSubmitSchema.parse({
      modules: ['llm-drills'],
      tasks: [task({ score: 70, breakdown: [{ score: 70, feedback: 'Historical feedback' }] })],
    });

    expect(parsed.tasks[0].evaluation).toMatchObject({
      overallScore: 70,
      scores: [{ score: 70, feedback: 'Historical feedback' }],
      provenance: {
        generator: { schemaVersion: 'legacy', promptVersion: 'legacy', providerId: 'legacy', model: 'legacy' },
        scorer: { kind: 'legacy', rubricVersion: 'legacy', providerId: 'legacy', model: 'legacy' },
      },
    });
  });

  it('rejects missing, malformed, and wrong-count evaluations', () => {
    expect(() => postSessionSubmitSchema.parse({
      modules: ['llm-drills'], tasks: [task(undefined)],
    })).toThrow(/evaluation/i);

    expect(() => postSessionSubmitSchema.parse({
      modules: ['llm-drills'],
      tasks: [task({ overallScore: '80', scores: [], summary: 'Wrong type', provenance })],
    })).toThrow();

    expect(() => postSessionSubmitSchema.parse({
      modules: ['llm-drills'],
      tasks: [task({ overallScore: 80, scores: [], summary: 'Truncated', provenance })],
    })).toThrow(/score count/i);
  });
});

// =============================================================================
// drillTypeConfigSchema numeric bounds (via postDrillRequestSchema.config)
// (issue #2102 notes)
// =============================================================================

describe('drillTypeConfigSchema numeric bounds', () => {
  it('accepts math-drill knobs within their documented bounds', () => {
    const parsed = postDrillRequestSchema.parse({
      type: 'serial-subtraction',
      config: { steps: 50, subtrahend: 100, maxDigits: 4, tolerancePct: 50 },
    });
    expect(parsed.config).toMatchObject({ steps: 50, subtrahend: 100, maxDigits: 4, tolerancePct: 50 });
  });

  it('preserves the server-computed Powers ladder level and technique', () => {
    const parsed = postDrillRequestSchema.parse({
      type: 'powers',
      config: { progressive: true, level: 4, technique: 'split-exponent' },
    });
    expect(parsed.config).toMatchObject({ progressive: true, level: 4, technique: 'split-exponent' });
  });

  it('rejects steps above the max (50) and below the min (1)', () => {
    expect(() => postDrillRequestSchema.parse({ type: 'serial-subtraction', config: { steps: 51 } })).toThrow();
    expect(() => postDrillRequestSchema.parse({ type: 'serial-subtraction', config: { steps: 0 } })).toThrow();
  });

  it('rejects maxDigits outside 1-4', () => {
    expect(() => postDrillRequestSchema.parse({ type: 'multiplication', config: { maxDigits: 5 } })).toThrow();
    expect(() => postDrillRequestSchema.parse({ type: 'multiplication', config: { maxDigits: 0 } })).toThrow();
  });

  it('rejects tolerancePct outside 1-50', () => {
    expect(() => postDrillRequestSchema.parse({ type: 'estimation', config: { tolerancePct: 0 } })).toThrow();
    expect(() => postDrillRequestSchema.parse({ type: 'estimation', config: { tolerancePct: 51 } })).toThrow();
  });

  it('accepts cognitive-drill knobs within bounds', () => {
    const parsed = postDrillRequestSchema.parse({
      type: 'mental-rotation',
      config: { n: 3, length: 60, size: 7, choices: 4, incongruentPct: 90, rotationComplexity: 3, optionCount: 4 },
    });
    expect(parsed.config).toMatchObject({
      n: 3,
      length: 60,
      size: 7,
      choices: 4,
      incongruentPct: 90,
      rotationComplexity: 3,
      optionCount: 4,
    });
  });

  it('accepts seeded executive-control difficulty knobs', () => {
    const parsed = postDrillRequestSchema.parse({
      type: 'task-switching',
      config: {
        seed: 'example-seed', ruleCount: 3, switchRatePct: 65,
        cueStimulusIntervalMs: 350, incongruentPct: 80, responseDeadlineMs: 1600,
        noGoPct: 40, lureSimilarity: 'high', congruentPct: 40,
        flankerDistance: 1, flankerStrength: 3,
      },
    });
    expect(parsed.config).toMatchObject({ seed: 'example-seed', ruleCount: 3, switchRatePct: 65, lureSimilarity: 'high', flankerStrength: 3 });
  });

  it('accepts the full Go/No-Go and Flanker generator ranges', () => {
    const goNoGo = postDrillRequestSchema.parse({
      type: 'go-no-go',
      config: { count: 60, stimulusMs: 100, responseDeadlineMs: 500 },
    });
    const flanker = postDrillRequestSchema.parse({
      type: 'flanker',
      config: { count: 60, responseDeadlineMs: 500 },
    });
    expect(goNoGo.config).toMatchObject({ count: 60, stimulusMs: 100 });
    expect(flanker.config.count).toBe(60);
  });

  it('rejects out-of-range executive-control knobs', () => {
    expect(() => postDrillRequestSchema.parse({ type: 'task-switching', config: { ruleCount: 4 } })).toThrow();
    expect(() => postDrillRequestSchema.parse({ type: 'go-no-go', config: { noGoPct: 0 } })).toThrow();
    expect(() => postDrillRequestSchema.parse({ type: 'flanker', config: { flankerStrength: 4 } })).toThrow();
  });

  it('rejects out-of-range interference and rotation complexity knobs', () => {
    expect(() => postDrillRequestSchema.parse({ type: 'stroop', config: { incongruentPct: 101 } })).toThrow();
    expect(() => postDrillRequestSchema.parse({ type: 'mental-rotation', config: { rotationComplexity: 4 } })).toThrow();
    expect(() => postDrillRequestSchema.parse({ type: 'mental-rotation', config: { optionCount: 1 } })).toThrow();
  });

  it('rejects an out-of-range n-back n (must be 1-3)', () => {
    expect(() => postDrillRequestSchema.parse({ type: 'n-back', config: { n: 4 } })).toThrow();
    expect(() => postDrillRequestSchema.parse({ type: 'n-back', config: { n: 0 } })).toThrow();
  });

  it('rejects an out-of-range schulte-table size (must be 3-7)', () => {
    expect(() => postDrillRequestSchema.parse({ type: 'schulte-table', config: { size: 8 } })).toThrow();
    expect(() => postDrillRequestSchema.parse({ type: 'schulte-table', config: { size: 2 } })).toThrow();
  });
});

// =============================================================================
// memoryScheduleSchema / memoryItemCreateSchema ease bounds (issue #2102 notes)
// =============================================================================

describe('memoryScheduleSchema ease bounds', () => {
  it('accepts ease within the SM-2 bounds [1.3, 5]', () => {
    expect(memoryScheduleSchema.parse({ ease: 1.3, intervalDays: 0, nextReview: '2026-07-01T00:00:00.000Z' }).ease).toBe(1.3);
    expect(memoryScheduleSchema.parse({ ease: 5, intervalDays: 10, nextReview: '2026-07-01T00:00:00.000Z' }).ease).toBe(5);
  });

  it('rejects ease below 1.3 or above 5', () => {
    expect(() => memoryScheduleSchema.parse({ ease: 1.2, intervalDays: 0, nextReview: '2026-07-01T00:00:00.000Z' })).toThrow();
    expect(() => memoryScheduleSchema.parse({ ease: 5.1, intervalDays: 0, nextReview: '2026-07-01T00:00:00.000Z' })).toThrow();
  });

  it('rejects a negative intervalDays', () => {
    expect(() => memoryScheduleSchema.parse({ ease: 2.5, intervalDays: -1, nextReview: '2026-07-01T00:00:00.000Z' })).toThrow();
  });
});

describe('memoryItemCreateSchema', () => {
  it('accepts a well-formed create request with an embedded schedule', () => {
    const parsed = memoryItemCreateSchema.parse({
      title: 'My Poem',
      type: 'poem',
      lines: ['line one', 'line two'],
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-07-01T00:00:00.000Z' },
    });
    expect(parsed.schedule.ease).toBe(2.5);
    expect(parsed.type).toBe('poem');
  });

  it('rejects an out-of-bounds embedded schedule ease (schema parity with memoryScheduleSchema)', () => {
    expect(() => memoryItemCreateSchema.parse({
      title: 'My Poem',
      lines: ['line one'],
      schedule: { ease: 10, intervalDays: 1, nextReview: '2026-07-01T00:00:00.000Z' },
    })).toThrow();
  });

  it('rejects an empty lines array', () => {
    expect(() => memoryItemCreateSchema.parse({ title: 'Empty', lines: [] })).toThrow();
  });

  it('rejects an unknown item type', () => {
    expect(() => memoryItemCreateSchema.parse({ title: 'X', type: 'novel', lines: ['a'] })).toThrow();
  });

  it('defaults type to "text" when omitted', () => {
    expect(memoryItemCreateSchema.parse({ title: 'X', lines: ['a'] }).type).toBe('text');
  });
});

describe('memoryItemUpdateSchema chunk credit parity', () => {
  it('accepts both legacy 0/1 and fractional [0, 1] credit values in chunks.recent and chunks.correct', () => {
    const parsed = memoryItemUpdateSchema.parse({
      mastery: {
        chunks: {
          'verse-1': { correct: 2.55, attempts: 3, recent: [0.85, 1, 0, 0.85] },
        },
      },
    });
    expect(parsed.mastery.chunks['verse-1'].correct).toBe(2.55);
    expect(parsed.mastery.chunks['verse-1'].recent).toEqual([0.85, 1, 0, 0.85]);
  });

  it('rejects out-of-range credit values in chunks.recent or negative chunks.correct', () => {
    expect(() => memoryItemUpdateSchema.parse({
      mastery: { chunks: { 'verse-1': { correct: 1, attempts: 1, recent: [1.1] } } },
    })).toThrow();
    expect(() => memoryItemUpdateSchema.parse({
      mastery: { chunks: { 'verse-1': { correct: 1, attempts: 1, recent: [-0.1] } } },
    })).toThrow();
    expect(() => memoryItemUpdateSchema.parse({
      mastery: { chunks: { 'verse-1': { correct: -0.5, attempts: 1 } } },
    })).toThrow();
  });
});

// =============================================================================
// memoryPracticeSchema mode enums (issue #2102 notes)
// =============================================================================

describe('memoryPracticeSchema mode enums', () => {
  it('accepts every documented practice mode', () => {
    for (const mode of ['fill-blank', 'sequence', 'element-flash', 'learn', 'speed-run']) {
      const parsed = memoryPracticeSchema.parse({ mode, results: [{ correct: true }] });
      expect(parsed.mode).toBe(mode);
    }
  });

  it('rejects an unknown practice mode', () => {
    expect(() => memoryPracticeSchema.parse({ mode: 'not-a-mode', results: [{ correct: true }] })).toThrow();
  });

  it('rejects an empty results array', () => {
    expect(() => memoryPracticeSchema.parse({ mode: 'fill-blank', results: [] })).toThrow();
  });

  it('accepts a nullable chunkId and optional totalMs', () => {
    const parsed = memoryPracticeSchema.parse({
      mode: 'sequence', chunkId: null, results: [{ correct: false, expected: 'x', answered: 'y' }], totalMs: 4000,
    });
    expect(parsed.chunkId).toBeNull();
    expect(parsed.totalMs).toBe(4000);
  });

  it('accepts an empty result list for passive learn exposure', () => {
    expect(memoryPracticeSchema.parse({ mode: 'learn', results: [] }).results).toEqual([]);
    expect(memoryPracticeSchema.parse({ mode: 'element-study', results: [] }).results).toEqual([]);
  });

  it('validates typed speed-run protocol payloads while keeping legacy speed-run payloads valid', () => {
    // Legacy reveal-and-self-mark speed-run (no protocol, no lineIndex) stays valid so the service can treat it as exposure.
    expect(memoryPracticeSchema.safeParse({
      mode: 'speed-run',
      chunkId: null,
      results: [{ correct: true, expected: 'First line', answered: 'First line' }],
      totalMs: 3000,
    }).success).toBe(true);

    // Typed speed-run protocol v1 with canonical lineIndex, expected, and answered string.
    expect(memoryPracticeSchema.safeParse({
      mode: 'speed-run',
      protocol: 'typed-v1',
      chunkId: null,
      results: [
        { lineIndex: 0, correct: true, expected: 'First line', answered: 'first line' },
        { lineIndex: 1, correct: false, expected: 'Second line', answered: '' },
      ],
      totalMs: 5000,
    }).success).toBe(true);

    // Unknown protocol or protocol on non-speed-run mode rejected.
    expect(memoryPracticeSchema.safeParse({
      mode: 'speed-run',
      protocol: 'typed-v99',
      results: [{ lineIndex: 0, correct: true, expected: 'First line', answered: 'First line' }],
    }).success).toBe(false);
    expect(memoryPracticeSchema.safeParse({
      mode: 'sequence',
      protocol: 'typed-v1',
      results: [{ lineIndex: 0, correct: true, expected: 'First line', answered: 'First line' }],
    }).success).toBe(false);

    // Typed speed-run rejects top-level chunkId, missing lineIndex/expected/answered, hints, and retries.
    const validTyped = {
      mode: 'speed-run',
      protocol: 'typed-v1',
      chunkId: null,
      results: [{ lineIndex: 0, correct: true, expected: 'First line', answered: 'First line' }],
    };
    expect(memoryPracticeSchema.safeParse({ ...validTyped, chunkId: 'verse-1' }).success).toBe(false);
    expect(memoryPracticeSchema.safeParse({ ...validTyped, results: [{ correct: true, expected: 'First line', answered: 'First line' }] }).success).toBe(false);
    expect(memoryPracticeSchema.safeParse({ ...validTyped, results: [{ lineIndex: 0, correct: true, answered: 'First line' }] }).success).toBe(false);
    expect(memoryPracticeSchema.safeParse({ ...validTyped, results: [{ lineIndex: 0, correct: true, expected: 'First line' }] }).success).toBe(false);
    expect(memoryPracticeSchema.safeParse({ ...validTyped, results: [{ lineIndex: 0, correct: true, expected: 'First line', answered: 'First line', hintUsed: true }] }).success).toBe(false);
    expect(memoryPracticeSchema.safeParse({ ...validTyped, results: [{ lineIndex: 0, correct: true, expected: 'First line', answered: 'First line', retry: true }] }).success).toBe(false);
  });
});

describe('postSessionSubmitSchema client-generated id (issue #2098)', () => {
  const baseBody = () => ({
    modules: ['mental-math'],
    tasks: [{
      module: 'mental-math',
      type: 'doubling-chain',
      questions: [{ prompt: '2 x 2', expected: 4, answered: 4, responseMs: 200 }],
      totalMs: 200
    }]
  });

  it('accepts and preserves a valid uuid id (keys the idempotent upsert)', () => {
    const id = '123e4567-e89b-42d3-a456-426614174000';
    const parsed = postSessionSubmitSchema.parse({ ...baseBody(), id });
    expect(parsed.id).toBe(id);
  });

  it('accepts a body with no id (server assigns one — back-compat)', () => {
    const parsed = postSessionSubmitSchema.parse(baseBody());
    expect(parsed.id).toBeUndefined();
  });

  it('rejects a non-uuid id', () => {
    expect(() => postSessionSubmitSchema.parse({ ...baseBody(), id: 'not-a-uuid' })).toThrow();
  });
});

describe('trainingRunSubmitSchema executive-control evidence (#4445)', () => {
  it('preserves drill data and task-specific metrics for server rescoring', () => {
    const parsed = trainingRunSubmitSchema.parse({
      id: '33333333-3333-4333-8333-333333333333',
      attempts: [{
        id: 'attempt-1', module: 'cognitive', drillType: 'flanker',
        difficulty: { seed: 'flanker' },
        drillData: { type: 'flanker', config: { seed: 'flanker' }, trials: [] },
        questionCount: 1, correctCount: 1, latencyMs: 400,
        questions: [{ prompt: 'left-right', index: 0, answered: 'right', correct: true, responseMs: 400, congruent: false }],
        accuracy: 1, completion: 1, congruencyCostMs: null,
        incongruentAccuracy: 1, omissions: 0, commissionErrors: 0,
        latencyDistributionMs: [400],
      }],
    });
    expect(parsed.attempts[0]).toMatchObject({ drillType: 'flanker', accuracy: 1, incongruentAccuracy: 1, omissions: 0 });
    expect(parsed.attempts[0].drillData.config.seed).toBe('flanker');
    expect(parsed.attempts[0].questions[0].congruent).toBe(false);
  });

  it('accepts optional status (completed | lapsed) on session and training run submissions', () => {
    const parsedSession = postSessionSubmitSchema.parse({
      modules: ['mental-math'],
      tasks: [{ module: 'mental-math', type: 'multiplication', questions: [], totalMs: 0 }],
      status: 'lapsed',
    });
    expect(parsedSession.status).toBe('lapsed');

    const parsedTraining = trainingRunSubmitSchema.parse({
      id: '33333333-3333-4333-8333-333333333333',
      status: 'lapsed',
      attempts: [{
        id: 'attempt-lapsed', module: 'mental-math', drillType: 'multiplication',
        questionCount: 1, correctCount: 0, latencyMs: 0,
      }],
    });
    expect(parsedTraining.status).toBe('lapsed');

    expect(() => postSessionSubmitSchema.parse({
      modules: ['mental-math'],
      tasks: [{ module: 'mental-math', type: 'multiplication', questions: [], totalMs: 0 }],
      status: 'abandoned',
    })).toThrow();
    expect(() => trainingRunSubmitSchema.parse({
      id: '33333333-3333-4333-8333-333333333333',
      status: 'abandoned',
      attempts: [{
        id: 'attempt-bad', module: 'mental-math', drillType: 'multiplication',
        questionCount: 1, correctCount: 0, latencyMs: 0,
      }],
    })).toThrow();
  });
});

// Practice Plan config blocks (issue #3252). All three are additive: a config
// saved by the pre-#3252 UI must still validate byte-for-byte unchanged, which
// is what makes this shippable with no migration.
// Sourced from the topic registry so this test can't drift from the enums the
// schema actually validates against (postTopics.test.js asserts registry ↔ enum
// parity, so registry order IS the enum content).
const MATH_DRILL_TYPE_IDS = getTopic('math').drillTypes;
const LLM_DRILL_TYPE_IDS = ['wordplay', 'verbal', 'imagination'].flatMap(id => getTopic(id).drillTypes);
const COGNITIVE_DRILL_TYPE_IDS = getTopic('cognitive').drillTypes;

describe('postConfigUpdateSchema topics/memory/morse (issue #3252)', () => {
  it('accepts a topics map and preserves it', () => {
    const parsed = postConfigUpdateSchema.parse({
      topics: { wordplay: { enabled: true }, verbal: { enabled: false }, morse: {} }
    });
    expect(parsed.topics).toEqual({ wordplay: { enabled: true }, verbal: { enabled: false }, morse: {} });
  });

  it('rejects a topic id that is not in the registry', () => {
    expect(() => postConfigUpdateSchema.parse({ topics: { 'not-a-topic': { enabled: false } } })).toThrow();
  });

  it('accepts a memory block with drill types and per-item flags', () => {
    const parsed = postConfigUpdateSchema.parse({
      memory: {
        enabled: true,
        drillTypes: { 'memory-sequence': { enabled: false } },
        items: { 'elements-song': { enabled: false }, raven: { enabled: true } }
      }
    });
    expect(parsed.memory.items['elements-song']).toEqual({ enabled: false });
    expect(parsed.memory.drillTypes['memory-sequence']).toEqual({ enabled: false });
  });

  it('rejects a memory drill type that is not a memory drill', () => {
    expect(() => postConfigUpdateSchema.parse({ memory: { drillTypes: { 'n-back': { enabled: false } } } })).toThrow();
  });

  it('accepts a morse participation toggle', () => {
    expect(postConfigUpdateSchema.parse({ morse: { enabled: false } }).morse).toEqual({ enabled: false });
  });

  it('a memory patch may carry just the flag it changes (partialRecord, not exhaustive)', () => {
    const parsed = postConfigUpdateSchema.parse({ memory: { drillTypes: { 'memory-sequence': { enabled: false } } } });
    expect(Object.keys(parsed.memory.drillTypes)).toEqual(['memory-sequence']);
  });

  it('a legacy config with none of the three keys still validates unchanged', () => {
    // The pre-#3252 UI's exact save shape: enum-keyed `z.record` is exhaustive
    // in zod 4, so the module blocks carry a complete drillTypes map.
    const fullMap = (types, entry) => Object.fromEntries(types.map(t => [t, { ...entry }]));
    const legacy = {
      mentalMath: { enabled: true, drillTypes: fullMap(MATH_DRILL_TYPE_IDS, { enabled: true, timeLimitSec: 60 }) },
      llmDrills: { enabled: true, providerId: null, model: null, drillTypes: fullMap(LLM_DRILL_TYPE_IDS, { enabled: false, count: 5 }) },
      cognitive: { enabled: true, drillTypes: fullMap(COGNITIVE_DRILL_TYPE_IDS, { enabled: true, progressive: true }) },
      sessionModules: ['mental-math', 'cognitive'],
      goals: { dailyMinutes: 20 },
      scoring: { weights: { 'mental-math': 1 } },
      adaptive: { enabled: false },
      reminder: { enabled: true, time: '09:30' }
    };
    const parsed = postConfigUpdateSchema.parse(legacy);
    expect(parsed).toEqual(legacy);
    // No `topics` / `memory` / `morse` invented on the way through — absent
    // stays absent, and absent means enabled. That is the no-migration promise.
    expect(parsed.topics).toBeUndefined();
    expect(parsed.memory).toBeUndefined();
    expect(parsed.morse).toBeUndefined();
  });
});

// Regression guard for the class of bug where a client suite mocks its API
// wrapper and a `.strict()`/exhaustive-record rejection is therefore invisible:
// PracticePlan.test.jsx asserts its save patch against a MOCKED updatePostConfig,
// so nothing there would catch a body the real schema rejects. This test rebuilds
// that exact wire body from the topic registry and parses it for real — so a
// future topic or drill type that desyncs POST_TOPICS from the schema's enums
// fails here instead of 400-ing every save in production behind two green suites.
describe('Practice Plan save body ↔ postConfigUpdateSchema (issue #3252)', () => {
  // Mirrors PracticePlan.jsx's `modules` seeding + handleSave payload exactly.
  const practicePlanSaveBody = () => {
    const drillTypesFor = (module) => Object.fromEntries(
      POST_TOPICS.filter(t => t.module === module)
        .flatMap(t => t.drillTypes)
        .map(type => [type, { enabled: true }])
    );
    return {
      topics: Object.fromEntries(POST_TOPICS.map(t => [t.id, { enabled: true }])),
      mentalMath: { drillTypes: drillTypesFor('mental-math') },
      llmDrills: { drillTypes: drillTypesFor('llm-drills') },
      cognitive: { drillTypes: drillTypesFor('cognitive') },
      memory: { enabled: true, drillTypes: drillTypesFor('memory'), items: { 'elements-song': { enabled: false } } },
      morse: { enabled: true },
    };
  };

  it('the exact body the Practice Plan sends validates and survives round-trip', () => {
    const body = practicePlanSaveBody();
    const parsed = postConfigUpdateSchema.parse(body);
    expect(parsed).toEqual(body);
  });

  it('every enum-keyed drill-type record the body sends is complete', () => {
    // The current UI must offer every drill even though older clients and
    // incremental saves may submit only a subset of the server's registry.
    const body = practicePlanSaveBody();
    expect(Object.keys(body.mentalMath.drillTypes).sort()).toEqual([...MATH_DRILL_TYPE_IDS].sort());
    expect(Object.keys(body.llmDrills.drillTypes).sort()).toEqual([...LLM_DRILL_TYPE_IDS].sort());
    expect(Object.keys(body.cognitive.drillTypes).sort()).toEqual([...COGNITIVE_DRILL_TYPE_IDS].sort());
  });

  it('accepts a legacy plan body that predates a drill without inventing its settings', () => {
    const body = practicePlanSaveBody();
    delete body.llmDrills.drillTypes['bridge-word'];
    const parsed = postConfigUpdateSchema.parse(body);
    expect(parsed).toEqual(body);
    expect(parsed.llmDrills.drillTypes).not.toHaveProperty('bridge-word');
  });
});

describe('postConfigUpdateSchema cognitive pair constraints (#9460)', () => {
  const patch = (type, cfg) => ({ cognitive: { drillTypes: { [type]: cfg } } });
  const issues = (body) => {
    const r = postConfigUpdateSchema.safeParse(body);
    return r.success ? [] : r.error.issues.map(i => i.path.join('.'));
  };

  it.each([
    ['go-no-go', { progressive: false, stimulusMs: 2000, responseDeadlineMs: 500 }, 'cognitive.drillTypes.go-no-go.responseDeadlineMs'],
    ['digit-span', { progressive: false, startLength: 9, maxLength: 3 }, 'cognitive.drillTypes.digit-span.maxLength'],
    ['reaction-time', { minDelayMs: 5000, maxDelayMs: 300 }, 'cognitive.drillTypes.reaction-time.maxDelayMs'],
  ])('rejects an inverted %s pair with a field-level issue', (type, cfg, path) => {
    expect(issues(patch(type, cfg))).toEqual([path]);
  });

  it('accepts valid pairs, partial records, and ladder-managed (progressive) values', () => {
    expect(issues(patch('reaction-time', { minDelayMs: 500, maxDelayMs: 500 }))).toEqual([]);
    expect(issues(patch('digit-span', { maxLength: 3 }))).toEqual([]);
    expect(issues(patch('go-no-go', { stimulusMs: 2000, responseDeadlineMs: 500 }))).toEqual([]);
  });
});

describe('memory-sequence and general question long-line acceptance', () => {
  const longPassage = Array.from({ length: 201 }, (_, i) => `passageword${i}`).join(' '); // >200 words and >2,000 chars

  it('accepts generated long-line memory-sequence submissions on session, training, and practice schemas', () => {
    expect(longPassage.length).toBeGreaterThan(2000);

    const sessionParsed = postSessionSubmitSchema.safeParse({
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-sequence',
        memoryItemId: 'long-passage-item',
        questions: [{
          prompt: 'Opening line before the long passage',
          expected: longPassage,
          answered: longPassage,
          responseMs: 12000,
        }],
        totalMs: 12000,
      }],
    });
    expect(sessionParsed.success).toBe(true);
    expect(sessionParsed.data.tasks[0].questions[0].expected).toBe(longPassage);

    const trainingParsed = trainingRunSubmitSchema.safeParse({
      id: '33333333-3333-4333-8333-333333333333',
      attempts: [{
        id: 'attempt-seq-long',
        module: 'memory',
        drillType: 'memory-sequence',
        memoryItemId: 'long-passage-item',
        questionCount: 1,
        correctCount: 1,
        latencyMs: 12000,
        questions: [{
          prompt: 'Opening line before the long passage',
          expected: longPassage,
          answered: longPassage,
          responseMs: 12000,
        }],
      }],
    });
    expect(trainingParsed.success).toBe(true);
    expect(trainingParsed.data.attempts[0].questions[0].answered).toBe(longPassage);

    expect(memoryPracticeSchema.safeParse({
      mode: 'sequence',
      results: [{ correct: true, expected: longPassage, answered: longPassage }],
    }).success).toBe(true);
  });

  it('does not impose sequence-specific character caps on unrelated fill-blank or general questions', () => {
    const longFillBlank = postSessionSubmitSchema.safeParse({
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-fill-blank',
        memoryItemId: 'long-passage-item',
        questions: [{
          prompt: `${longPassage} ____`,
          expected: longPassage,
          answered: [{ index: 0, value: longPassage, expected: longPassage, correct: true }],
          responseMs: 2500,
        }],
        totalMs: 2500,
      }],
    });
    expect(longFillBlank.success).toBe(true);
  });
});
