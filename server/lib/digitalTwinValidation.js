/**
 * Digital twin route request schemas. Persistence/domain schemas live in
 * `digitalTwinSchemas.js` so services don't pull route schemas into their graph.
 */

import { z } from './schema/index.js';
import { partialWithoutDefaults } from './zodCompat.js';
import {
  MAX_ANALYSIS_INPUT_CHARS,
  MAX_IMPORT_DATA_CHARS,
  MAX_MODELS_PER_TEST_RUN,
  MAX_WRITING_SAMPLE_CHARS,
  joinWritingSamples,
  joinWrittenSamples,
  overAnalysisLimitMessage,
} from './digitalTwin/inputLimits.js';
import {
  documentCategoryEnum,
  exportFormatEnum,
  enrichmentCategoryEnum,
  listItemSchema,
  documentFilenameSchema,
  digitalTwinSettingsSchema,
  bigFiveSchema,
  valuedTraitSchema,
  communicationProfileSchema,
  suiteTestSchema,
} from './digitalTwinSchemas.js';

export * from './digitalTwinSchemas.js';

// The clients send null or '' for "none chosen" as often as they leave the key out.
const blankAsAbsent = (schema) => z.preprocess(v => (v == null || v === '') ? undefined : v, schema.optional());

// Absent means the provider's own default. Many providers list no model and have no default to name.
export const optionalModelSchema = blankAsAbsent(z.string().min(1));

// Absent means the provider's saved effort.
export const optionalEffortSchema = blankAsAbsent(z.string().max(40));

// --- Input schemas for API endpoints ---

// Create document input
export const createDocumentInputSchema = z.object({
  filename: documentFilenameSchema.max(100).regex(/^[\w-]+\.md$/, 'Filename must be a valid markdown filename'),
  title: z.string().min(1).max(200),
  category: documentCategoryEnum,
  content: z.string().min(1).max(1000000),
  enabled: z.boolean().optional().default(true),
  priority: z.number().int().min(0).optional().default(0)
});

// Update document input
export const updateDocumentInputSchema = z.object({
  content: z.string().min(1).max(1000000).optional(),
  title: z.string().min(1).max(200).optional(),
  category: documentCategoryEnum.exclude(['behavioral']).optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).optional(),
  weight: z.number().int().min(1).max(10).optional()
});

// testIds is "all tests" when absent. The client API wrappers default the
// argument to `null` (not `undefined`), so tolerate the null sentinel —
// `.optional()` alone rejects `null` and would 400 a "run all" request.
const optionalTestIds = z.preprocess(
  v => v == null ? undefined : v,
  z.array(z.number().int().min(1)).optional()
);

// Optional persona to embody for a test run. The UI's "Base twin" choice sends
// '' (or omits it); a specific persona sends its uuid.
const optionalPersonaId = blankAsAbsent(z.string().guid());

// Run tests input
export const runTestsInputSchema = z.object({
  providerId: z.string().min(1),
  model: optionalModelSchema,
  testIds: optionalTestIds,
  personaId: optionalPersonaId
});

// Optional client-minted batch id, echoed on every `digital-twin:test-progress`
// frame so a run can tell its own progress from another run's. Absent for
// callers that only read the final response array.
const optionalRequestId = blankAsAbsent(z.string().min(1).max(100));

// Run multi-model tests input
export const runMultiTestsInputSchema = z.object({
  providers: z.array(z.object({
    providerId: z.string().min(1),
    model: optionalModelSchema
  })).min(1).max(MAX_MODELS_PER_TEST_RUN),
  testIds: optionalTestIds,
  personaId: optionalPersonaId,
  requestId: optionalRequestId
});

// Enrichment question input
export const enrichmentQuestionInputSchema = z.object({
  category: enrichmentCategoryEnum,
  providerOverride: z.string().optional(),
  modelOverride: z.string().optional(),
  skipIndices: z.array(z.number().int()).optional(),
  // The confidence dimension to ask about first; one the category does not rate is ignored.
  dimension: z.string().optional(),
  // Generated questions the user skipped, so the model does not write them again.
  skippedQuestions: z.array(z.string().min(1)).max(10).optional(),
  // Serve only predefined/scale questions; answer { exhausted: true } instead
  // of calling a provider once they run out (an automatic load, #14445).
  structuredOnly: z.boolean().optional()
});

// Enrichment answer input
export const enrichmentAnswerInputSchema = z.object({
  questionId: z.string().guid(),
  category: enrichmentCategoryEnum,
  question: z.string().min(1),
  answer: z.string().min(1).max(10000).optional(),
  scaleValue: z.number().int().min(1).max(5).optional(),
  questionType: z.enum(['text', 'scale']).default('text'),
  scaleQuestionId: z.string().optional(),
  // The dimension a text answer raises, in place of the category's default one.
  dimension: z.string().optional(),
  providerOverride: z.string().optional(),
  modelOverride: z.string().optional()
}).refine(
  data => (data.questionType === 'text' && data.answer) ||
          (data.questionType === 'scale' && data.scaleValue != null),
  { message: 'Text questions require answer; scale questions require scaleValue' }
).refine(
  data => data.questionType !== 'scale' || data.scaleQuestionId,
  { message: 'Scale questions require scaleQuestionId' }
);

// Export input
export const exportInputSchema = z.object({
  format: exportFormatEnum,
  documentIds: z.array(z.string()).optional(),
  includeDisabled: z.boolean().optional().default(false)
});

// Live Avatar Bio — length preset shared by the deterministic build and the
// optional LLM polish. Kept in sync with AVATAR_BIO_LENGTHS in the service.
export const avatarBioLengthEnum = z.enum(['blurb', 'persona', 'knowledge']);

// Optional length query for the deterministic GET (defaults to 'persona').
export const avatarBioQuerySchema = z.object({
  length: avatarBioLengthEnum.optional().default('persona')
});

// LLM-polish input — explicit user-triggered provider call.
export const avatarBioPolishInputSchema = z.object({
  providerId: z.string().min(1).optional(),
  model: optionalModelSchema,
  effort: optionalEffortSchema,
  length: avatarBioLengthEnum.optional().default('persona')
});

// Settings update input
export const settingsUpdateInputSchema = partialWithoutDefaults(digitalTwinSettingsSchema);

// Test history query
export const testHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional().default(10)
});

// Contradiction detection input
export const contradictionInputSchema = z.object({
  providerId: z.string().min(1),
  model: optionalModelSchema
});

// Dynamic test generation input
export const generateTestsInputSchema = z.object({
  providerId: z.string().min(1),
  model: optionalModelSchema
});

// Tests to append to the behavioral suite
export const addTestsInputSchema = z.object({
  tests: z.array(suiteTestSchema).min(1).max(50)
});

// Writing sample analysis input
// Refuse what the analyzers would otherwise cut: the joined text the model receives must fit.
const joinedWithinLimit = (join, label) => (samples, ctx) => {
  const chars = join(samples).length;
  if (chars > MAX_ANALYSIS_INPUT_CHARS) {
    ctx.addIssue({ code: 'custom', message: overAnalysisLimitMessage(label, chars) });
  }
};

export const writingAnalysisInputSchema = z.object({
  samples: z.array(z.string().min(10).max(MAX_WRITING_SAMPLE_CHARS)).min(1).max(10)
    .superRefine(joinedWithinLimit(joinWritingSamples, 'Writing samples (with separators)')),
  providerId: z.string().min(1),
  model: optionalModelSchema
});

// Spoken-vs-written style comparison input (M34 P5 — multi-modal capture).
// writtenSamples is optional: when omitted the service falls back to the
// user's enabled twin documents.
export const spokenWrittenStyleInputSchema = z.object({
  // The service trims before counting, so measure the trimmed text without altering the forwarded value.
  spokenTranscript: z.string().min(100).superRefine((s, ctx) => {
    const chars = s.trim().length;
    if (chars > MAX_ANALYSIS_INPUT_CHARS) {
      ctx.addIssue({ code: 'custom', message: overAnalysisLimitMessage('Spoken transcript', chars) });
    }
  }),
  writtenSamples: z.array(z.string().min(10).max(MAX_WRITING_SAMPLE_CHARS)).max(10)
    .superRefine(joinedWithinLimit(
      // The service drops blank samples before joining; count only what it sends.
      (samples) => joinWrittenSamples(samples.filter((sample) => sample.trim().length > 0)),
      'Written samples (with separators)'
    ))
    .optional(),
  providerId: z.string().min(1).optional(),
  model: optionalModelSchema,
  effort: optionalEffortSchema
});

// Image identity-source input (M34 P5 — multi-modal capture). A base64 image
// data URL plus the vision-capable provider/model. The data URL is capped well
// under the server's 55mb JSON body limit (~15M chars ≈ 11MB of image bytes).
export const identityImageInputSchema = z.object({
  imageDataUrl: z.string()
    .max(15_000_000)
    .regex(/^data:image\/(png|jpe?g|gif|webp);base64,/, 'Must be a base64 image data URL'),
  providerId: z.string().min(1),
  model: z.string().min(1)
});

// Save the appearance analysis as an identity document. Mirrors the import/save
// upsert shape — content is required, title optional.
export const identityImageSaveInputSchema = z.object({
  content: z.string().min(1).max(100000),
  title: z.string().min(1).max(200).optional()
});

// Analyze list input
export const analyzeListInputSchema = z.object({
  category: enrichmentCategoryEnum,
  items: z.array(listItemSchema).min(1).max(50),
  providerId: z.string().min(1),
  model: optionalModelSchema
});

// Save list input. Without `content` only the list is saved, which may then be empty.
export const saveListDocumentInputSchema = z.object({
  category: enrichmentCategoryEnum,
  content: z.string().min(1).max(100000).optional(),
  items: z.array(listItemSchema).max(50)
}).refine(({ content, items }) => content === undefined || items.length > 0, { path: ['items'], message: 'A document needs at least one item' });

// Get list items input
export const getListItemsInputSchema = z.object({
  category: enrichmentCategoryEnum
});

// --- Input schemas for trait and confidence endpoints ---

// Analyze traits input
export const analyzeTraitsInputSchema = z.object({
  providerId: z.string().min(1),
  model: optionalModelSchema,
  forceReanalyze: z.boolean().optional().default(false)
});

// Update traits input (manual override)
export const updateTraitsInputSchema = z.object({
  bigFive: bigFiveSchema.partial().optional(),
  valuesHierarchy: z.array(valuedTraitSchema).max(20).optional(),
  communicationProfile: partialWithoutDefaults(communicationProfileSchema).optional()
});

// Calculate confidence input
export const calculateConfidenceInputSchema = z.object({
  providerId: z.string().min(1).optional(),
  model: optionalModelSchema
});

// --- Phase 4: External Data Import Schemas ---

// Import source enum
export const importSourceEnum = z.enum([
  'goodreads',
  'spotify',
  'letterboxd',
  'ical'
]);

// Import data input (raw data to parse)
export const importDataInputSchema = z.object({
  source: importSourceEnum,
  data: z.string().min(1).max(MAX_IMPORT_DATA_CHARS),
  providerId: z.string().min(1),
  model: optionalModelSchema
});

// --- Assessment Analyzer Schema ---

// Analyze assessment input
export const analyzeAssessmentInputSchema = z.object({
  content: z.string().min(50, 'Assessment must be at least 50 characters').superRefine((s, ctx) => {
    if (s.length > MAX_ANALYSIS_INPUT_CHARS) {
      ctx.addIssue({ code: 'custom', message: overAnalysisLimitMessage('Assessment', s.length) });
    }
  }),
  providerId: z.string().min(1).optional(),
  model: optionalModelSchema,
  effort: optionalEffortSchema
});

// --- Taste Questionnaire Schemas ---

export const tasteSectionEnum = z.enum([
  'movies', 'music', 'visual_art', 'architecture', 'food', 'fashion', 'digital'
]);

const tasteContextSourceSchema = z.object({
  name: z.string().min(1).max(1000),
  chars: z.number().int().positive(),
  sentChars: z.number().int().nonnegative(),
}).refine(({ chars, sentChars }) => sentChars <= chars, {
  path: ['sentChars'],
  message: 'Characters sent cannot exceed the source length',
});

export const tasteAnswerInputSchema = z.object({
  section: tasteSectionEnum,
  questionId: z.string().min(1),
  answer: z.string().min(1).max(10000),
  source: z.enum(['core', 'follow_up', 'personalized']).optional(),
  generatedQuestion: z.string().max(2000).optional(),
  identityContextUsed: z.array(z.union([z.string().max(1000), tasteContextSourceSchema])).max(50).optional()
});

export const tasteSkipInputSchema = z.object({
  questionId: z.string().trim().min(1).max(200),
});

export const tastePersonalizedQuestionInputSchema = z.object({
  providerId: z.string().min(1).optional(),
  model: optionalModelSchema
});

export const tasteSummaryInputSchema = z.object({
  section: tasteSectionEnum,
  providerId: z.string().min(1),
  model: optionalModelSchema
});

export const tasteReactionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional()
}).strict();

export const tasteLearnInputSchema = z.object({
  providerId: z.string().min(1).max(200).optional(),
  model: z.string().min(1).max(300).optional(),
  effort: optionalEffortSchema
}).strict();

// =============================================================================
// TIME CAPSULE SCHEMAS
// =============================================================================

export const createSnapshotInputSchema = z.object({
  label: z.string().min(1).max(200),
  description: z.string().max(1000).optional().default('')
});

export const compareSnapshotsInputSchema = z.object({
  id1: z.string().guid(),
  id2: z.string().guid()
});

// =============================================================================
// TWIN ENRICHMENT SCHEMAS (Phase 7, #2156)
// Observed-behavior taste + chronotype evidence. Recompute is LLM-free (empty
// body).
// =============================================================================

// Recompute the LLM-free rollups. No inputs — the body is ignored, but validate
// it as an (optionally empty) object so a stray payload is rejected cleanly.
export const twinEvidenceRecomputeInputSchema = z.object({}).strict().optional().default({});

