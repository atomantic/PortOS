/**
 * Creative Commission (Autonomous Creation Engine) create/update + brief/schedule/generation schemas.
 *
 * The brief field caps it enforces come from `creativeBriefLimits.js`; the generation-param spec comes
 * from `creativeCommissionSpec.js`.
 */

import { COMMISSION_DESTINATIONS, COMMISSION_IMAGE_MODEL_MODES, PRODUCTION_TYPES, PRODUCTION_SUBJECT_MAX, PRODUCTION_DIRECTION_MAX, productionIssue } from './commissionProduction.js';
import { z } from '../schema/index.js';
import { EFFORT_LEVELS } from '../provider/providerModels.js';
import { boundedPaginationQuerySchema, listViewSchema } from '../queryValidation.js';
import { recurrenceRuleSchema } from '../recurrenceValidation.js';
import {
  COMMISSION_BRIEF_TAG_MAX, COMMISSION_INTENT_MAX, COMMISSION_NAME_MAX, COMMISSION_STYLE_SPEC_MAX,
} from './creativeBriefLimits.js';
import {
  CREATIVE_COMMISSION_QUALITIES, CREATIVE_COMMISSION_ASPECT_RATIOS,
  CREATIVE_COMMISSION_IMAGE_MODES, CREATIVE_COMMISSION_VIDEO_MODES,
  COMMISSION_RENDER_BACKEND_AUTO, COMMISSION_RENDER_MODEL_MAX,
  GENERATION_KEY_DEFS, ABILITY_GENERATION_SPEC,
  CREATIVE_COMMISSION_ABILITIES, CREATIVE_COMMISSION_SCHEDULE_KINDS,
  COMMISSION_MUSIC_TASTE_ANCHOR_MAX, COMMISSION_MUSIC_TASTE_PERCENT_MAX,
  COMMISSION_MUSIC_TASTE_ENGINE_MAX, CREATIVE_COMMISSION_MUSIC_TASTE_WINDOWS,
  SKETCH_NOTE_MAX_LENGTH, SKETCH_NOTES_MAX, SKETCH_SEED_SOURCES, SKETCH_SET_CLIP_MODES, SKETCH_SET_DEFAULTS, SKETCH_SET_IMAGE_MODES, SKETCH_SET_KINDS, SKETCH_SET_MAX, SKETCH_TEXT_FORMS, SKETCH_TEXT_TENSES, sketchSetTotal,
} from './creativeCommissionSpec.js';

// Re-exported for every existing importer of this module (abilityAdapters.js,
// tests): the spec itself
// now lives in creativeCommissionSpec.js (#6816) — a zod-free leaf the browser
// form imports directly — and this module keeps building the Zod schema from
// it exactly as before.
export {
  CREATIVE_COMMISSION_QUALITIES, CREATIVE_COMMISSION_ASPECT_RATIOS,
  CREATIVE_COMMISSION_IMAGE_MODES, CREATIVE_COMMISSION_VIDEO_MODES,
  COMMISSION_RENDER_BACKEND_AUTO, COMMISSION_RENDER_MODEL_MAX,
  GENERATION_KEY_DEFS, ABILITY_GENERATION_SPEC,
  CREATIVE_COMMISSION_ABILITIES, CREATIVE_COMMISSION_SCHEDULE_KINDS,
  COMMISSION_MUSIC_TASTE_ANCHOR_MAX, COMMISSION_MUSIC_TASTE_PERCENT_MAX,
  COMMISSION_MUSIC_TASTE_ENGINE_MAX, CREATIVE_COMMISSION_MUSIC_TASTE_WINDOWS,
};

// =============================================================================
// CREATIVE COMMISSION SCHEMAS (Autonomous Creation Engine — #2657, Phase 1)
// =============================================================================
// A CreativeCommission is a *standing, recurring creative brief* that fires on a
// schedule and drives the Creative Director's directive pipeline unattended. It
// is the sanctioned scheduled-automation exception to the "no cold LLM calls"
// policy: it only ever runs because the user created it, and it never generates
// at boot (the scheduler arms a cron; nothing fires until the cadence elapses).
//
// This module is a leaf (like creativeDirectorValidation.js): it imports no
// other domain validation file (shared fragments live in sharedSchemas.js /
// zodCompat.js). It also stays free of
// heavy service imports (eventScheduler, etc.) so pulling it into a mocked test
// suite doesn't drag the scheduler graph along. The authoritative cron-validity
// check (isValidCron) lives in the service layer, not here.

// Supported creative-output types (#2769). Each is backed by an ability adapter
// (server/services/creativeCommissions/abilityAdapters.js) that owns its
// generation params, its CD directive, and its createProject mapping. `video`
// stays first so it remains the default and pre-#2769 records (which have no
// explicit type or default to `video`) keep running unchanged. The broader set
// the original Phase-1 note named (`universe`, `story`, `writers-room`) stays
// future work under epic #2657 — only the five the request enumerated ship here.
// CREATIVE_COMMISSION_ABILITIES lives in creativeCommissionSpec.js.

// Schedule cadence kinds. DAILY/WEEKLY are composed into a cron by the service;
// CUSTOM carries a raw 5-field cron; RECURRENCE carries the richer calendar rule
// used for anchored intervals such as every two weeks or the last Thursday.
// CREATIVE_COMMISSION_SCHEDULE_KINDS lives in creativeCommissionSpec.js.

// Keys allowed for a given ability (the spec keys + the universal `model`). Used
// by the create-path superRefine to flag a param that doesn't belong to the type.
function generationKeysForAbility(ability) {
  const spec = ABILITY_GENERATION_SPEC[ability] || ABILITY_GENERATION_SPEC.video;
  return ['model', ...spec.keys];
}

// Build a Zod field for one generation-key descriptor (optional in the superset;
// per-ability strictness is applied by the create-path superRefine, not here).
// `id` fields accept null so a client can CLEAR a pinned model id explicitly
// (the absent-vs-empty distinction: absent preserves, null clears).
function generationFieldSchema(def) {
  if (def.type === 'enum') return z.enum(def.values).optional();
  if (def.type === 'id') return z.string().trim().max(def.max).nullable().optional();
  return z.number().int().min(def.min).max(def.max).optional();
}


const musicTasteEngineId = z.string().trim().max(COMMISSION_MUSIC_TASTE_ENGINE_MAX).nullable().optional();

// This is deliberately configuration only. Raw Digital Twin answers, Spotify
// caches, and selected source records stay on the owning machine; the bounded
// recipe produced at fire time is local run provenance, not commission brief
// data. The brief itself can federate this non-sensitive opt-in configuration.
const creativeCommissionMusicTasteSchema = z.object({
  source: z.literal('digital-twin').default('digital-twin'),
  window: z.enum(CREATIVE_COMMISSION_MUSIC_TASTE_WINDOWS).default('month'),
  anchorCount: z.number().int().min(1).max(COMMISSION_MUSIC_TASTE_ANCHOR_MAX).default(3),
  explorationPercent: z.number().int().min(0).max(COMMISSION_MUSIC_TASTE_PERCENT_MAX).default(20),
  musicEngineId: musicTasteEngineId,
  musicModelId: musicTasteEngineId,
});

// No defaults on PATCH: omitted fields must preserve the stored taste config,
// while null explicitly disables taste mode. The service performs the same
// absent-vs-empty merge as the other brief fields.
const creativeCommissionMusicTasteUpdateSchema = z.object({
  source: z.literal('digital-twin').optional(),
  window: z.enum(CREATIVE_COMMISSION_MUSIC_TASTE_WINDOWS).optional(),
  anchorCount: z.number().int().min(1).max(COMMISSION_MUSIC_TASTE_ANCHOR_MAX).optional(),
  explorationPercent: z.number().int().min(0).max(COMMISSION_MUSIC_TASTE_PERCENT_MAX).optional(),
  musicEngineId: musicTasteEngineId,
  musicModelId: musicTasteEngineId,
}).nullable();

// Scope + style source. `universeId` scopes a series AND supplies the style
// base (its style guide + images); `moodBoardId` picks the board whose
// through-line and pins join that base — absent/null follows the universe's
// linked board, '' means none, any other string names a board (see
// services/creativeCommissions/styleSource.js). No defaults, so the PATCH
// path's one-level-deeper merge preserves an omitted key.
const commissionConstraintsSchema = z.object({
  universeId: z.string().max(120).nullable().optional(),
  seriesId: z.string().max(120).nullable().optional(),
  moodBoardId: z.string().max(120).nullable().optional(),
});

// GET /: optional pagination + `view` (`summary` for index cards, `full` default for legacy callers).
export const creativeCommissionListQuerySchema = boundedPaginationQuerySchema.extend({
  view: listViewSchema.default('full'),
});

// GET /music-mood: the form's style-source choice, before it is saved.
export const commissionMusicMoodQuerySchema = z.object({
  universeId: z.string().max(120).optional(),
  moodBoardId: z.string().max(120).optional(),
});

const subjectFields = {
  type: z.enum(PRODUCTION_TYPES),
  direction: z.string().trim().max(PRODUCTION_DIRECTION_MAX).default(''),
  sheet: z.boolean().default(false),
  sampleBoardId: z.string().trim().min(1).max(64).optional(),
};
const productionSubject = z.union([
  z.object({ ...subjectFields, source: z.literal('existing'), ingredientId: z.string().trim().min(1).max(64) }).strict(),
  z.object({ ...subjectFields, source: z.enum(['new', 'temporary']), count: z.number().int().min(1).max(PRODUCTION_SUBJECT_MAX).default(1) }).strict(),
]);

const referenceRenderer = z.object({
  mode: z.enum(CREATIVE_COMMISSION_IMAGE_MODES),
  modelId: z.string().trim().min(1).max(COMMISSION_RENDER_MODEL_MAX).nullable().optional(),
}).strict().refine(pin => !pin.modelId || COMMISSION_IMAGE_MODEL_MODES.includes(pin.mode), { message: 'This image renderer has no selectable model.' });

// A whole replacement, like a sketch set. Null clears a production without editing the other brief fields.
export const commissionProductionSchema = z.object({
  destination: z.enum(Object.keys(COMMISSION_DESTINATIONS)).optional(),
  trackId: z.string().trim().min(1).max(64).optional(),
  model3dTarget: z.string().trim().min(1).max(64).optional(),
  subjects: z.array(productionSubject).max(PRODUCTION_SUBJECT_MAX).default([]),
  fileInUniverse: z.boolean().default(false),
  openingFrame: z.boolean().default(false),
  references: referenceRenderer.optional(),
  castSheets: referenceRenderer.optional(),
}).strict();

function refineProduction(data, ctx) {
  const production = data.brief?.production;
  if (!production) return;
  const message = productionIssue(production, { ...data, universeId: data.brief.constraints?.universeId });
  if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['brief', 'production'], message });
}

// The brief the commission steers by. `intent` is the free-text core ("something
// surreal, dreamlike, unsettlingly beautiful"); `genre`/`category` are optional
// lightweight tags (a real taxonomy arrives in Phase 5); `styleSpec` maps to the
// CD project's styleSpec; `constraints` scopes the run to a universe/series.
const creativeCommissionBriefSchema = z.object({
  intent: z.string().trim().max(COMMISSION_INTENT_MAX),
  genre: z.string().trim().max(COMMISSION_BRIEF_TAG_MAX).nullable().optional(),
  category: z.string().trim().max(COMMISSION_BRIEF_TAG_MAX).nullable().optional(),
  styleSpec: z.string().max(COMMISSION_STYLE_SPEC_MAX).default(''),
  constraints: commissionConstraintsSchema.default({}),
  // Catalog ingredient ids each run builds from: the planner gets their names and
  // summaries (the first COMMISSION_SEED_REFS_USED; scheduler.js).
  seedRefs: z.array(z.string().trim().max(64)).max(50).default([]),
  production: commissionProductionSchema.nullable().optional(),
  musicTaste: creativeCommissionMusicTasteSchema.nullable().optional(),
});

// A cadence descriptor. Per-kind fields are validated in `superRefine` so a
// DAILY schedule can't omit its time and a CUSTOM one can't omit its cron. The
// resulting cron string (and its final isValidCron check) is computed in the
// service; here we only assert the shape is internally consistent.
const creativeCommissionScheduleSchema = z.object({
  kind: z.enum(CREATIVE_COMMISSION_SCHEDULE_KINDS),
  // 'HH:MM' 24h local time for DAILY/WEEKLY.
  atLocalTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24h)').optional(),
  // 0 (Sunday) .. 6 (Saturday) for WEEKLY.
  weekday: z.number().int().min(0).max(6).nullable().optional(),
  // DAILY only: restrict to Mon–Fri.
  weekdaysOnly: z.boolean().optional().default(false),
  // CUSTOM only: a raw 5-field cron. Loosely bounded here; isValidCron is the
  // authority (service layer).
  cron: z.string().trim().max(120).optional(),
  recurrence: recurrenceRuleSchema.optional(),
  // IANA tz; null/absent falls back to the user's configured timezone at fire.
  timezone: z.string().max(64).nullable().optional(),
}).superRefine((val, ctx) => {
  if (val.kind === 'DAILY' && !val.atLocalTime) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['atLocalTime'], message: 'DAILY schedule requires atLocalTime' });
  }
  if (val.kind === 'WEEKLY') {
    if (!val.atLocalTime) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['atLocalTime'], message: 'WEEKLY schedule requires atLocalTime' });
    if (val.weekday == null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['weekday'], message: 'WEEKLY schedule requires weekday (0–6)' });
  }
  if (val.kind === 'CUSTOM' && !val.cron) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cron'], message: 'CUSTOM schedule requires a cron expression' });
  }
  if (val.kind === 'RECURRENCE' && !val.recurrence) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['recurrence'], message: 'RECURRENCE schedule requires a recurrence rule' });
  }
  // Reject an invalid IANA timezone at the request boundary — eventScheduler
  // passes it to Intl.DateTimeFormat, which throws RangeError on a bad zone; a
  // bad value persisted here would wedge the whole scheduler sync at register
  // time. Intl is a global, so this keeps the module a dependency-free leaf.
  if (val.timezone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: val.timezone }); }
    catch { ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['timezone'], message: 'invalid IANA timezone' }); }
  }
});

// Render knobs handed to the CD project the commission mints each fire. This is
// a SUPERSET over every output type's params (#2769) — each field is validated
// for type/enum/range but left optional, and which fields actually apply is
// decided per-ability by the create-path superRefine (below) and the adapter's
// `sanitizeGeneration`. `model` is a universal optional engine/model override
// (the CD video modelId — an LTX variant — for video; absent → the install's
// default at fire time).
// No object-level `.default({})` and NO per-field defaults here: a `.default({})`
// would inject a `generation: {}` key even when the caller omits generation,
// making an empty PATCH body parse non-empty (defeating the update schema's "at
// least one field" refine), and field defaults would overwrite stored values on
// a partial PATCH (the absent-vs-empty footgun). sanitizeCommission fills the
// per-ability defaults instead. The create and update paths share the same
// superset (the create-path per-ability strictness is added by the superRefine
// on the create schema, not here) so a type-specific key like `imageCount` or
// `episodeCount` is never silently stripped before it reaches sanitizeCommission.
const creativeCommissionGenerationSchema = z.object({
  model: z.string().trim().max(64).nullable().optional(),
  // Every generation key, derived from GENERATION_KEY_DEFS so the bounds live in
  // exactly one place (see the drift note there).
  ...Object.fromEntries(Object.entries(GENERATION_KEY_DEFS).map(([key, def]) => [key, generationFieldSchema(def)])),
});

// The UPDATE path shares the same superset — every field optional, no defaults —
// so a partial `PATCH { generation: { quality: 'draft' } }` doesn't materialize
// other keys that would overwrite stored values in the service merge, and a
// type-specific key still round-trips. (A PATCH may omit `targetAbility`, so the
// per-ability strictness the create superRefine adds can't run here; the
// adapter's `sanitizeGeneration` is the backstop that drops off-type keys.)
const creativeCommissionGenerationUpdateSchema = creativeCommissionGenerationSchema;

// Reusable superRefine: when `generation` is present, reject any key that does
// not belong to the chosen `targetAbility` (per ABILITY_GENERATION_SPEC), so a
// mistaken param (e.g. `targetDurationSeconds` on an `image` commission, or
// `episodeCount` on a `video` one) is a 400 at the boundary rather than silently
// dropped by the sanitizer. Runs only where the ability is known (the create
// schema, whose `targetAbility` defaults to `video`).
function pushOffTypeKeyIssues(generation, ability, ctx) {
  const allowed = new Set(generationKeysForAbility(ability));
  for (const key of Object.keys(generation)) {
    if (!allowed.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['generation', key],
        message: `'${key}' is not a valid generation param for a '${ability}' commission`,
      });
    }
  }
}

// Create path: `targetAbility` always resolves (defaults to `video`), so the
// generation keys are always checkable.
function refineGenerationForAbility(data, ctx) {
  if (!data || typeof data.generation !== 'object' || data.generation === null) return;
  pushOffTypeKeyIssues(data.generation, data.targetAbility || 'video', ctx);
}

// Update path: only check when the PATCH ALSO sets `targetAbility` — then the
// pairing is unambiguous (e.g. `{ targetAbility: 'image', generation: {
// targetDurationSeconds } }` is a mistake we can reject). When the PATCH omits
// `targetAbility`, the effective type is the stored record's, which the schema
// can't see; the adapter's `sanitizeGeneration` drops any off-type key as the
// backstop (a harmless no-op, not a corruption).
function refineGenerationForAbilityIfTargetPresent(data, ctx) {
  if (!data || typeof data.generation !== 'object' || data.generation === null) return;
  if (!data.targetAbility) return;
  pushOffTypeKeyIssues(data.generation, data.targetAbility, ctx);
}

// The LLM provider/model that PROCESSES the commission — i.e. the Creative
// Director cognitive stages (treatment + production plan) the scheduled fire
// runs as CoS agent tasks. `providerId`/`model` are the same shape the CD
// project carries as `modelOverrides.{treatment,plan}` (a `{ providerId, model }`
// pin); the scheduler fans this single pin onto both cognitive stages at fire
// time. Both keys nullable/optional — an unset `providerId` means "inherit the
// install's default AI Assignment" (preserving the pre-#2657 system-default
// behavior). The picker only shows agent-harness (CLI/TUI) providers because an
// API-type provider injected into an agent task trips the harness-boundary guard
// (see agentBridge.js). Bounded to 120 chars like the CD project pin.
const writerPin = z.object({
  effort: z.preprocess(v => v === '' ? undefined : v, z.enum(EFFORT_LEVELS).nullable().optional()),
  providerId: z.string().trim().max(200).nullable().optional(),
  model: z.string().trim().max(120).nullable().optional(),
});

const creativeCommissionAssignmentSchema = writerPin.extend({
  design: writerPin.strict().refine(pin => !!pin.providerId, { message: 'Choose a provider for subject design.' }).optional(),
});

// Sent whole on every save, so one schema serves create and update.
const sketchSetSchema = z.object({
  counts: z.object(Object.fromEntries(SKETCH_SET_KINDS.map((kind) => [kind, z.number().int().min(0).max(SKETCH_SET_MAX).default(0)]))).strict()
    .refine((counts) => sketchSetTotal(counts) >= 1 && sketchSetTotal(counts) <= SKETCH_SET_MAX, { message: `Choose 1 to ${SKETCH_SET_MAX} sketches in total` }),
  imageMode: z.enum(SKETCH_SET_IMAGE_MODES).default(SKETCH_SET_DEFAULTS.imageMode),
  clipMode: z.enum(SKETCH_SET_CLIP_MODES).default(SKETCH_SET_DEFAULTS.clipMode),
  textForm: z.enum(SKETCH_TEXT_FORMS).optional(),
  textTense: z.enum(SKETCH_TEXT_TENSES).optional(),
  sources: z.array(z.enum(SKETCH_SEED_SOURCES)).max(SKETCH_SEED_SOURCES.length).default([...SKETCH_SET_DEFAULTS.sources]),
  explorePercent: z.number().int().min(0).max(100).default(SKETCH_SET_DEFAULTS.explorePercent),
  notes: z.array(z.string().trim().min(1).max(SKETCH_NOTE_MAX_LENGTH)).max(SKETCH_NOTES_MAX).default([]),
}).strict();

// A sketch set finds its own starting points, so its brief is extra direction. Every other commission needs one.
function refineIntent({ brief, sketchSet }, ctx) {
  if (brief?.intent === '' && !sketchSet) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['brief', 'intent'], message: 'Say what this commission should make' });
}

export const creativeCommissionCreateSchema = z.object({
  sketchSet: sketchSetSchema.optional(),
  name: z.string().trim().min(1).max(COMMISSION_NAME_MAX),
  enabled: z.boolean().default(true),
  targetAbility: z.enum(CREATIVE_COMMISSION_ABILITIES).default('video'),
  brief: creativeCommissionBriefSchema,
  schedule: creativeCommissionScheduleSchema,
  generation: creativeCommissionGenerationSchema.optional(),
  // Optional LLM provider/model pin for the CD cognitive stages. Absent → the
  // install default AI Assignment processes the commission.
  assignment: creativeCommissionAssignmentSchema.optional(),
  // How many recent feedback reactions the directive builder folds into the next
  // run's prompt (Phase 2 populates `feedback`; kept here so the field is stable
  // and editable from creation). 0 disables conditioning.
  feedbackWindow: z.number().int().min(0).max(50).default(5),
}).superRefine(refineGenerationForAbility).superRefine(refineIntent).superRefine(refineProduction);

// Brief schema for the UPDATE path: every field optional and — critically — NO
// defaults. The create-path `creativeCommissionBriefSchema` defaults
// `constraints`/`seedRefs`/`styleSpec`, which on a PATCH would inject those keys
// even when the client omitted them, so the service's `{ ...current.brief,
// ...patch.brief }` merge would overwrite a stored `constraints.universeId` with
// an empty default (the absent-vs-empty footgun). With no defaults here, an
// omitted key stays omitted and the merge preserves the stored value.
const creativeCommissionBriefUpdateSchema = z.object({
  intent: z.string().trim().max(COMMISSION_INTENT_MAX).optional(),
  genre: z.string().trim().max(COMMISSION_BRIEF_TAG_MAX).nullable().optional(),
  category: z.string().trim().max(COMMISSION_BRIEF_TAG_MAX).nullable().optional(),
  styleSpec: z.string().max(COMMISSION_STYLE_SPEC_MAX).optional(),
  constraints: commissionConstraintsSchema.optional(),
  seedRefs: z.array(z.string().trim().max(64)).max(50).optional(),
  production: commissionProductionSchema.nullable().optional(),
  musicTaste: creativeCommissionMusicTasteUpdateSchema.optional(),
});

// A user reaction to a specific commission run (#2657, Phase 2 — the taste
// feedback loop). `runId` is required: the UI always rates a specific run, and
// the service verifies the run exists on the record. `rating` is 'up'/'down' or
// a non-zero score, or null to take the reaction back (numeric ratings are preserved verbatim so the directive
// digest's >0/<0 test still applies); a 0 score is rejected as meaningless. The
// note is the steering signal ("less horror, more Magritte") folded into the
// next run's prompt.
const COMMISSION_FEEDBACK_NOTE_MAX = 1000;
export const commissionFeedbackTagsSchema = z.array(z.string().trim().min(1).max(40)).max(20);
export const commissionFeedbackSchema = z.object({
  runId: z.string().trim().min(1).max(120),
  rating: z.union([z.enum(['up', 'down']), z.number().int().min(-5).max(5)]).nullable(),
  note: z.string().trim().max(COMMISSION_FEEDBACK_NOTE_MAX).default(''),
  tags: commissionFeedbackTagsSchema.default([]),
}).superRefine((val, ctx) => {
  if (typeof val.rating === 'number' && val.rating === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rating'], message: 'rating must be non-zero (up/down)' });
  }
});

// PATCH: every field optional; at least one must be present. `.partial()` on a
// ZodEffects (the schedule uses superRefine) isn't available, so we rebuild the
// object rather than call `.partial()` on the whole create schema.
export const creativeCommissionUpdateSchema = z.object({
  sketchSet: sketchSetSchema.optional(),
  name: z.string().trim().min(1).max(COMMISSION_NAME_MAX).optional(),
  enabled: z.boolean().optional(),
  targetAbility: z.enum(CREATIVE_COMMISSION_ABILITIES).optional(),
  brief: creativeCommissionBriefUpdateSchema.optional(),
  schedule: creativeCommissionScheduleSchema.optional(),
  generation: creativeCommissionGenerationUpdateSchema.optional(),
  // Whole-object replace on the service side (a clear sends `{ providerId: null,
  // model: null }`), so no separate no-defaults update variant is needed.
  assignment: creativeCommissionAssignmentSchema.optional(),
  feedbackWindow: z.number().int().min(0).max(50).optional(),
}).refine((p) => Object.keys(p).length > 0, { message: 'patch must include at least one field' })
  .superRefine(refineGenerationForAbilityIfTargetPresent).superRefine(refineIntent);
