import { describe, it, expect } from 'vitest';
import { MAX_ANALYSIS_INPUT_CHARS, MAX_IMPORT_DATA_CHARS, joinWritingSamples, joinWrittenSamples } from './digitalTwin/inputLimits.js';
import { traitsMd } from './digitalTwin/identityPortraitMarkdown.js';
import {
  runTestsInputSchema,
  runMultiTestsInputSchema,
  createPersonaInputSchema,
  updatePersonaInputSchema,
  setActivePersonaInputSchema,
  personaTraitAdjustmentsSchema,
  personaSchema,
  digitalTwinMetaSchema,
  digitalTwinSettingsSchema,
  testHistoryEntrySchema,
  valuesTestHistoryEntrySchema,
  importDataInputSchema,
  spokenWrittenStyleInputSchema,
  writingAnalysisInputSchema,
  analyzeAssessmentInputSchema
} from './digitalTwinValidation.js';

describe('digitalTwinMetaSchema', () => {
  it('adds no emoji value to a saved profile that has none', () => {
    const { traits } = digitalTwinMetaSchema.parse({ traits: { communicationProfile: { formality: 7 } } });
    expect(traits.communicationProfile).toEqual({ formality: 7 });
    expect(traitsMd(traits)).toEqual(['**Communication style**\n\n- Formality: 7/10']);
    expect(digitalTwinMetaSchema.parse({ traits: { communicationProfile: { emojiUsage: 'rare' } } }).traits.communicationProfile).toEqual({ emojiUsage: 'rare' });
  });

  it('accepts partial persisted metadata and preserves additive fields', () => {
    const meta = {
      documents: [{ id: 'example', filename: 'EXAMPLE.md', title: 'Example', category: 'core', version: null }],
      enrichment: {
        questionsAnswered: { favorite_books: 1 },
        listItems: { favorite_books: [{ title: 'Example book', note: 'Worth revisiting' }] },
        futureProgress: { skipped: [] }
      },
      confidence: {
        overall: 0.5, dimensions: { openness: 0.5 },
        gaps: [{ dimension: 'openness', confidence: 0.5, evidenceCount: 3, requiredEvidence: 5, suggestedQuestions: [] }]
      },
      traits: {
        bigFive: { O: 0.7 },
        communicationProfile: { formality: 4 },
        futureTraits: ['example']
      },
      futureMeta: { revision: 2 }
    };

    const parsed = digitalTwinMetaSchema.safeParse(meta);
    expect(parsed).toMatchObject({ success: true, data: meta });
  });

  it.each([
    { enrichment: { questionsAnswered: { favorite_books: -1 } } },
    { enrichment: { listItems: { favorite_books: [{ title: '' }] } } },
    { confidence: { overall: 0.5, dimensions: { openness: 2 }, gaps: [] } },
    { traits: { communicationProfile: { formality: 0 } } }
  ])('validates values in partial records and profiles (%j)', meta => {
    expect(digitalTwinMetaSchema.safeParse(meta).success).toBe(false);
  });
});

// Regression guard: the client API wrappers default `testIds` to `null` for a
// "run all tests" request. A bare `.optional()` rejects null and would 400
// every UI-triggered run — the values-alignment panel always sends null.
describe('runTestsInputSchema testIds null-tolerance', () => {
  it('accepts testIds: null (run-all sentinel) and normalizes it away', () => {
    const parsed = runTestsInputSchema.parse({ providerId: 'p', model: 'm', testIds: null });
    expect(parsed.testIds).toBeUndefined();
  });

  it('accepts an explicit array of test ids', () => {
    const parsed = runTestsInputSchema.parse({ providerId: 'p', model: 'm', testIds: [1, 2] });
    expect(parsed.testIds).toEqual([1, 2]);
  });

  it('accepts an omitted testIds', () => {
    expect(runTestsInputSchema.parse({ providerId: 'p', model: 'm' }).testIds).toBeUndefined();
  });

  it('still rejects malformed test ids', () => {
    expect(runTestsInputSchema.safeParse({ providerId: 'p', model: 'm', testIds: ['x'] }).success).toBe(false);
  });

  it('tolerates null testIds on the multi-model schema too', () => {
    const parsed = runMultiTestsInputSchema.parse({
      providers: [{ providerId: 'p', model: 'm' }],
      testIds: null
    });
    expect(parsed.testIds).toBeUndefined();
  });
});

// Per-persona testing (M34 P7): a test run may embody a persona. The UI's
// "Base twin" choice sends '' (or omits it); a specific persona sends its uuid.
describe('runTestsInputSchema personaId (per-persona testing)', () => {
  const uuid = '22222222-2222-4222-8222-222222222222';

  it('treats empty-string personaId as base twin (normalized away)', () => {
    const parsed = runTestsInputSchema.parse({ providerId: 'p', model: 'm', personaId: '' });
    expect(parsed.personaId).toBeUndefined();
  });

  it('treats null/omitted personaId as base twin', () => {
    expect(runTestsInputSchema.parse({ providerId: 'p', model: 'm', personaId: null }).personaId).toBeUndefined();
    expect(runTestsInputSchema.parse({ providerId: 'p', model: 'm' }).personaId).toBeUndefined();
  });

  it('accepts a uuid persona id', () => {
    expect(runTestsInputSchema.parse({ providerId: 'p', model: 'm', personaId: uuid }).personaId).toBe(uuid);
  });

  it('rejects a malformed persona id', () => {
    expect(runTestsInputSchema.safeParse({ providerId: 'p', model: 'm', personaId: 'nope' }).success).toBe(false);
  });

  it('carries personaId on the multi-model schema too', () => {
    const parsed = runMultiTestsInputSchema.parse({
      providers: [{ providerId: 'p', model: 'm' }],
      personaId: uuid
    });
    expect(parsed.personaId).toBe(uuid);
  });
});

// Run-history entries persist which persona they embodied. Zod strips unknown
// keys, so the persona fields MUST survive a parse round-trip or loadMeta would
// silently drop them — while older (persona-free) entries still validate.
describe('history-entry schemas preserve persona attribution', () => {
  const uuid = '33333333-3333-4333-8333-333333333333';
  const baseBehavioral = {
    runId: '44444444-4444-4444-8444-444444444444',
    providerId: 'p', model: 'm', score: 0.8,
    passed: 4, failed: 1, partial: 0, total: 5,
    timestamp: '2026-06-03T00:00:00.000Z'
  };
  const baseValues = {
    runId: '55555555-5555-4555-8555-555555555555',
    providerId: 'p', model: 'm', score: 0.6,
    aligned: 3, partial: 1, misaligned: 1, total: 5,
    timestamp: '2026-06-03T00:00:00.000Z'
  };

  it('keeps personaId/personaName on a behavioral entry', () => {
    const parsed = testHistoryEntrySchema.parse({ ...baseBehavioral, personaId: uuid, personaName: 'Professional' });
    expect(parsed.personaId).toBe(uuid);
    expect(parsed.personaName).toBe('Professional');
  });

  it('keeps personaId/personaName on a values entry', () => {
    const parsed = valuesTestHistoryEntrySchema.parse({ ...baseValues, personaId: uuid, personaName: 'Casual' });
    expect(parsed.personaId).toBe(uuid);
    expect(parsed.personaName).toBe('Casual');
  });

  it('still validates persona-free (legacy) entries', () => {
    expect(testHistoryEntrySchema.parse(baseBehavioral).personaName).toBeUndefined();
    expect(valuesTestHistoryEntrySchema.parse(baseValues).personaName).toBeUndefined();
  });
});

// Personas (M34 P7) — validate the create/active input contracts and that the
// settings schema accepts the activePersonaId pointer (including null = clear).
describe('persona input schemas', () => {
  const uuid = '11111111-1111-4111-8111-111111111111';

  it('requires name and instructions to create a persona', () => {
    expect(createPersonaInputSchema.safeParse({ name: 'A', instructions: 'go' }).success).toBe(true);
    expect(createPersonaInputSchema.safeParse({ name: '', instructions: 'go' }).success).toBe(false);
    expect(createPersonaInputSchema.safeParse({ name: 'A' }).success).toBe(false);
  });

  it('accepts a uuid or null for the active persona pointer', () => {
    expect(setActivePersonaInputSchema.safeParse({ personaId: uuid }).success).toBe(true);
    expect(setActivePersonaInputSchema.safeParse({ personaId: null }).success).toBe(true);
    expect(setActivePersonaInputSchema.safeParse({ personaId: 'not-a-uuid' }).success).toBe(false);
  });

  it('lets settings carry activePersonaId (uuid or null)', () => {
    expect(digitalTwinSettingsSchema.safeParse({ activePersonaId: uuid }).success).toBe(true);
    expect(digitalTwinSettingsSchema.safeParse({ activePersonaId: null }).success).toBe(true);
    expect(digitalTwinSettingsSchema.safeParse({}).success).toBe(true);
  });

  it('defaults includePrivacyContext to false and accepts an explicit boolean (#2147)', () => {
    expect(digitalTwinSettingsSchema.parse({}).includePrivacyContext).toBe(false);
    expect(digitalTwinSettingsSchema.safeParse({ includePrivacyContext: true }).success).toBe(true);
    expect(digitalTwinSettingsSchema.safeParse({ includePrivacyContext: 'yes' }).success).toBe(false);
  });
});

// Trait-blending (M34 P7) — personas may carry structured `traitAdjustments`.
// The schema must survive a meta round-trip (Zod strips unknown keys, so a
// missing field would silently drop the adjustments on load), bound the deltas,
// and let an update clear them with an explicit null.
describe('persona trait-blending schema', () => {
  const uuid = '11111111-1111-4111-8111-111111111111';

  it('accepts a full set of in-range adjustments', () => {
    const parsed = personaTraitAdjustmentsSchema.safeParse({
      formality: 5, verbosity: -3, emojiUsage: 'frequent', tone: 'warm', bigFive: { A: 0.4, E: -0.2 }
    });
    expect(parsed.success).toBe(true);
  });

  it('accepts an empty adjustments object (instructions-only persona)', () => {
    expect(personaTraitAdjustmentsSchema.safeParse({}).success).toBe(true);
  });

  it('rejects out-of-range communication deltas', () => {
    expect(personaTraitAdjustmentsSchema.safeParse({ formality: 10 }).success).toBe(false);
    expect(personaTraitAdjustmentsSchema.safeParse({ verbosity: -10 }).success).toBe(false);
    expect(personaTraitAdjustmentsSchema.safeParse({ formality: 2.5 }).success).toBe(false);
  });

  it('rejects out-of-range big-five deltas and bad emoji enums', () => {
    expect(personaTraitAdjustmentsSchema.safeParse({ bigFive: { O: 1.5 } }).success).toBe(false);
    expect(personaTraitAdjustmentsSchema.safeParse({ emojiUsage: 'sometimes' }).success).toBe(false);
  });

  it('round-trips traitAdjustments on a full persona record', () => {
    const persona = {
      id: uuid, name: 'Pro', instructions: 'be sharp',
      traitAdjustments: { formality: 4, bigFive: { C: 0.3 } },
      createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z'
    };
    const parsed = personaSchema.parse(persona);
    expect(parsed.traitAdjustments).toEqual({ formality: 4, bigFive: { C: 0.3 } });
  });

  it('still validates a persona with no traitAdjustments (legacy)', () => {
    const parsed = personaSchema.parse({
      id: uuid, name: 'Pro', instructions: 'be sharp',
      createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z'
    });
    expect(parsed.traitAdjustments).toBeUndefined();
  });

  it('lets create accept traitAdjustments and update clear them with null', () => {
    expect(createPersonaInputSchema.safeParse({ name: 'A', instructions: 'go', traitAdjustments: { formality: 2 } }).success).toBe(true);
    expect(updatePersonaInputSchema.safeParse({ traitAdjustments: null }).success).toBe(true);
    expect(updatePersonaInputSchema.safeParse({ traitAdjustments: { verbosity: 3 } }).success).toBe(true);
  });
});

describe('importDataInputSchema source enum', () => {
  const base = { data: 'x', providerId: 'p', model: 'm' };
  it('accepts every implemented import source', () => {
    for (const source of ['goodreads', 'spotify', 'letterboxd', 'ical']) {
      expect(importDataInputSchema.safeParse({ ...base, source }).success).toBe(true);
    }
  });
  it('accepts a full Spotify history file and refuses one over the shared limit (#26623)', () => {
    const accepts = (chars) => importDataInputSchema.safeParse({ ...base, source: 'spotify', data: 'x'.repeat(chars) }).success;
    expect(accepts(10_600_000)).toBe(true);
    expect(accepts(MAX_IMPORT_DATA_CHARS)).toBe(true);
    expect(accepts(MAX_IMPORT_DATA_CHARS + 1)).toBe(false);
  });
  it('rejects the unbuilt lastfm source at the route boundary', () => {
    expect(importDataInputSchema.safeParse({ ...base, source: 'lastfm' }).success).toBe(false);
  });
});

describe('LLM analysis input max-length bounds (#21399)', () => {
  const picker = { providerId: 'example-provider', model: 'example-model' };

  it('caps each writing sample at 20,000 characters', () => {
    expect(writingAnalysisInputSchema.safeParse({ ...picker, samples: ['a'.repeat(20_000)] }).success).toBe(true);
    expect(writingAnalysisInputSchema.safeParse({ ...picker, samples: ['a'.repeat(20_001)] }).success).toBe(false);
  });

  it('caps pasted assessment content at the analysis limit and names count and limit', () => {
    expect(analyzeAssessmentInputSchema.safeParse({ ...picker, content: 'a'.repeat(MAX_ANALYSIS_INPUT_CHARS) }).success).toBe(true);
    const over = analyzeAssessmentInputSchema.safeParse({ ...picker, content: 'a'.repeat(MAX_ANALYSIS_INPUT_CHARS + 1) });
    expect(over.success).toBe(false);
    expect(over.error.issues[0].message).toContain(`${MAX_ANALYSIS_INPUT_CHARS + 1} characters, over the ${MAX_ANALYSIS_INPUT_CHARS}-character`);
  });

  it('measures the text the spoken-style service actually sends (trimmed transcript, no blank samples)', () => {
    const base = { ...picker, spokenTranscript: 'a'.repeat(MAX_ANALYSIS_INPUT_CHARS) + '\n' };
    expect(spokenWrittenStyleInputSchema.safeParse(base).success).toBe(true);
    expect(spokenWrittenStyleInputSchema.safeParse({ ...base, spokenTranscript: 'a'.repeat(MAX_ANALYSIS_INPUT_CHARS + 1) }).success).toBe(false);
    const blank = ' '.repeat(12_000);
    const withBlanks = ['a'.repeat(15_000), 'a'.repeat(1_000), blank, blank];
    expect(joinWrittenSamples(withBlanks).length).toBeGreaterThan(MAX_ANALYSIS_INPUT_CHARS);
    expect(spokenWrittenStyleInputSchema.safeParse({ ...base, writtenSamples: withBlanks }).success).toBe(true);
  });

  it('counts combined samples as the service joins them, separators included', () => {
    const headers = joinWritingSamples(['', '']).length;
    const body = (n) => ['a'.repeat(Math.ceil((n - headers) / 2)), 'a'.repeat(Math.floor((n - headers) / 2))];
    expect(writingAnalysisInputSchema.safeParse({ ...picker, samples: body(MAX_ANALYSIS_INPUT_CHARS) }).success).toBe(true);
    expect(writingAnalysisInputSchema.safeParse({ ...picker, samples: body(MAX_ANALYSIS_INPUT_CHARS + 1) }).success).toBe(false);
  });
});
