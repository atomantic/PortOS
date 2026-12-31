/** Defines and runs Persistent Mind semantic tools for listing, creating, editing, controlling, and triggering creative commissions. */

import { z } from '../../../lib/schema/index.js';
import { zodToOpenApiSchema } from '../../../lib/apiContractSchemas.js';
import { validateRequest } from '../../../lib/validateRequest.js';
import {
  COS_TOOL_OBJECT_OUTPUT_SCHEMA as objectOutputSchema,
  COS_TOOL_SCHEMA_VERSION,
  providerToolName,
} from '../../../lib/cos/cosToolContracts.js';
import {
  COMMISSION_BRIEF_TAG_MAX,
  COMMISSION_INTENT_MAX,
  COMMISSION_NAME_MAX,
  COMMISSION_STYLE_SPEC_MAX,
} from '../../../lib/creative/creativeBriefLimits.js';
import {
  COMMISSION_MUSIC_TASTE_ANCHOR_MAX,
  COMMISSION_MUSIC_TASTE_ENGINE_MAX,
  COMMISSION_MUSIC_TASTE_PERCENT_MAX,
  CREATIVE_COMMISSION_ABILITIES,
  CREATIVE_COMMISSION_MUSIC_TASTE_WINDOWS,
  CREATIVE_COMMISSION_SCHEDULE_KINDS,
  GENERATION_KEY_DEFS,
  SKETCH_NOTES_MAX,
  SKETCH_NOTE_MAX_LENGTH,
  SKETCH_SEED_SOURCES,
  SKETCH_SET_CLIP_MODES,
  SKETCH_SET_IMAGE_MODES,
  SKETCH_SET_KINDS,
  SKETCH_SET_MAX,
  SKETCH_TEXT_FORMS,
  SKETCH_TEXT_TENSES,
} from '../../../lib/creative/creativeCommissionSpec.js';
import { EFFORT_LEVELS } from '../../../lib/provider/providerModels.js';
import { HHMM_RE, RECURRENCE_FREQUENCIES, RECURRENCE_ORDINALS } from '../../../lib/recurrenceValidation.js';

const commissionIdSchema = z.string().trim().min(1).max(120);

const generationField = (def) => {
  if (def.type === 'enum') return z.enum(def.values).optional();
  if (def.type === 'id') return z.string().trim().max(def.max).nullable().optional();
  return z.number().int().min(def.min).max(def.max).optional();
};

const generationInputSchema = z.object({
  model: z.string().trim().max(64).nullable().optional(),
  ...Object.fromEntries(Object.entries(GENERATION_KEY_DEFS).map(([key, def]) => [key, generationField(def)])),
}).strict();

const musicTasteEngineId = z.string().trim().max(COMMISSION_MUSIC_TASTE_ENGINE_MAX).nullable().optional();

const musicTasteInputSchema = z.object({
  source: z.literal('digital-twin').optional(),
  window: z.enum(CREATIVE_COMMISSION_MUSIC_TASTE_WINDOWS).optional(),
  anchorCount: z.number().int().min(1).max(COMMISSION_MUSIC_TASTE_ANCHOR_MAX).optional(),
  explorationPercent: z.number().int().min(0).max(COMMISSION_MUSIC_TASTE_PERCENT_MAX).optional(),
  musicEngineId: musicTasteEngineId,
  musicModelId: musicTasteEngineId,
}).strict().nullable();

const constraintsInputSchema = z.object({
  universeId: z.string().max(120).nullable().optional(),
  seriesId: z.string().max(120).nullable().optional(),
  moodBoardId: z.string().max(120).nullable().optional(),
}).strict();

const briefCreateInputSchema = z.object({
  intent: z.string().trim().max(COMMISSION_INTENT_MAX),
  genre: z.string().trim().max(COMMISSION_BRIEF_TAG_MAX).nullable().optional(),
  category: z.string().trim().max(COMMISSION_BRIEF_TAG_MAX).nullable().optional(),
  styleSpec: z.string().max(COMMISSION_STYLE_SPEC_MAX).optional(),
  constraints: constraintsInputSchema.optional(),
  seedRefs: z.array(z.string().trim().max(64)).max(50).optional(),
  musicTaste: musicTasteInputSchema.optional(),
}).strict();

const briefUpdateInputSchema = briefCreateInputSchema.partial().strict();

const recurrenceInputSchema = z.object({
  frequency: z.enum(RECURRENCE_FREQUENCIES),
  interval: z.number().int().min(1).max(365).optional(),
  time: z.string().regex(HHMM_RE).optional(),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  weekday: z.number().int().min(0).max(6).optional(),
  dayOfMonth: z.number().int().min(1).max(31).optional(),
  ordinal: z.enum(RECURRENCE_ORDINALS).optional(),
  anchorDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  cron: z.string().trim().max(120).optional(),
}).strict();

const scheduleInputSchema = z.object({
  kind: z.enum(CREATIVE_COMMISSION_SCHEDULE_KINDS),
  atLocalTime: z.string().regex(HHMM_RE).optional(),
  weekday: z.number().int().min(0).max(6).nullable().optional(),
  weekdaysOnly: z.boolean().optional(),
  cron: z.string().trim().max(120).optional(),
  recurrence: recurrenceInputSchema.optional(),
  timezone: z.string().max(64).nullable().optional(),
}).strict();

const assignmentInputSchema = z.object({
  providerId: z.string().trim().max(200).nullable().optional(),
  model: z.string().trim().max(120).nullable().optional(),
  effort: z.enum(EFFORT_LEVELS).nullable().optional(),
}).strict();

const sketchSetInputSchema = z.object({
  counts: z.object(Object.fromEntries(
    SKETCH_SET_KINDS.map((kind) => [kind, z.number().int().min(0).max(SKETCH_SET_MAX).optional()]),
  )).strict(),
  imageMode: z.enum(SKETCH_SET_IMAGE_MODES).optional(),
  clipMode: z.enum(SKETCH_SET_CLIP_MODES).optional(),
  textForm: z.enum(SKETCH_TEXT_FORMS).optional(),
  textTense: z.enum(SKETCH_TEXT_TENSES).optional(),
  sources: z.array(z.enum(SKETCH_SEED_SOURCES)).max(SKETCH_SEED_SOURCES.length).optional(),
  explorePercent: z.number().int().min(0).max(100).optional(),
  notes: z.array(z.string().trim().min(1).max(SKETCH_NOTE_MAX_LENGTH)).max(SKETCH_NOTES_MAX).optional(),
}).strict();

const listInputSchema = z.object({
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).max(500).optional(),
}).strict();

const idInputSchema = z.object({
  id: commissionIdSchema,
}).strict();

const emptyInputSchema = z.object({}).strict();

const createInputSchema = z.object({
  name: z.string().trim().min(1).max(COMMISSION_NAME_MAX),
  enabled: z.boolean().optional(),
  targetAbility: z.enum(CREATIVE_COMMISSION_ABILITIES).optional(),
  brief: briefCreateInputSchema,
  schedule: scheduleInputSchema,
  generation: generationInputSchema.optional(),
  sketchSet: sketchSetInputSchema.optional(),
  assignment: assignmentInputSchema.optional(),
  feedbackWindow: z.number().int().min(0).max(50).optional(),
}).strict();

const updateInputSchema = z.object({
  id: commissionIdSchema,
  name: z.string().trim().min(1).max(COMMISSION_NAME_MAX).optional(),
  enabled: z.boolean().optional(),
  targetAbility: z.enum(CREATIVE_COMMISSION_ABILITIES).optional(),
  brief: briefUpdateInputSchema.optional(),
  schedule: scheduleInputSchema.optional(),
  generation: generationInputSchema.optional(),
  sketchSet: sketchSetInputSchema.optional(),
  assignment: assignmentInputSchema.optional(),
  feedbackWindow: z.number().int().min(0).max(50).optional(),
}).strict();

const makeTool = (name, description, inputSchema, policy) => Object.freeze({
  type: 'portos_tool',
  name,
  version: COS_TOOL_SCHEMA_VERSION,
  providerName: providerToolName(name),
  aliases: [],
  description,
  input_schema: zodToOpenApiSchema(inputSchema),
  output_schema: objectOutputSchema,
  policy: {
    scopes: ['mind'],
    requiredCapabilities: ['manageCreativeCommissions'],
    confirmation: 'capability-grant',
    async: false,
    ...policy,
  },
  adapter: { kind: name },
});

export const commissionTools = [
  makeTool(
    'commissions.list',
    'List creative commission jobs configured on this install with enabled state, output type, schedule, and latest run outcome. Check this before creating a commission to avoid duplicates.',
    listInputSchema,
    { sideEffect: 'read', idempotent: true },
  ),
  makeTool(
    'commissions.read',
    'Inspect one creative commission job by id, including its brief, schedule, generation settings, sketchSet, provider assignment, and bounded recent runs and feedback.',
    idInputSchema,
    { sideEffect: 'read', idempotent: true },
  ),
  makeTool(
    'commissions.options',
    'Inspect this install\'s allowed creative commission render backends, installed local image/video models, supported abilities/generation keys, sketch writer readiness, and Creative autonomy/budget status.',
    emptyInputSchema,
    { sideEffect: 'read', idempotent: true },
  ),
  makeTool(
    'commissions.create',
    'Create one creative commission job on this install. Defaults image/video render backends to local; auto and hosted/metered backends require explicit allow approval in Mind Media Policy. For a sketch set, supply sketchSet.counts (1..8) and optional local imageMode/clipMode. Arms its schedule when enabled is true.',
    createInputSchema,
    { sideEffect: 'write', idempotent: false },
  ),
  makeTool(
    'commissions.update',
    'Edit an existing creative commission job by id (name, brief, schedule, generation, sketchSet, assignment, feedbackWindow, or enabled). Setting enabled to false pauses the commission and stops scheduled runs plus any in-flight Creative Director projects or queued sketch renders.',
    updateInputSchema,
    { sideEffect: 'write', idempotent: true },
  ),
  makeTool(
    'commissions.run',
    'Trigger one immediate run of an existing creative commission through the normal Creative autonomy, daily CoS budget, and Mind Media Policy render-backend gates. Never bypasses autonomy or budgets.',
    idInputSchema,
    { sideEffect: 'supervised-write', idempotent: false, async: true },
  ),
  makeTool(
    'commissions.delete',
    'Delete (soft-tombstone) an existing creative commission job by id and stop its scheduled runs and any in-flight Creative Director projects or queued sketch renders.',
    idInputSchema,
    { sideEffect: 'destructive', idempotent: true },
  ),
];

const loadService = () => import('../../persistent/persistentMindCommissions.js');

export const commissionAdapterHandlers = {
  'commissions.list': async (_tool, args) => {
    const input = validateRequest(listInputSchema, args);
    const { listMindCommissions } = await loadService();
    return listMindCommissions(input);
  },
  'commissions.read': async (_tool, args) => {
    const input = validateRequest(idInputSchema, args);
    const { readMindCommission } = await loadService();
    return readMindCommission(input);
  },
  'commissions.options': async (_tool, _args, _context, authority) => {
    const { readMindCommissionOptions } = await loadService();
    return readMindCommissionOptions({ capabilities: authority?.capabilities });
  },
  'commissions.create': async (_tool, args, _context, authority) => {
    const input = validateRequest(createInputSchema, args);
    const { createMindCommission } = await loadService();
    return createMindCommission(input, { capabilities: authority?.capabilities });
  },
  'commissions.update': async (_tool, args, _context, authority) => {
    const input = validateRequest(updateInputSchema, args);
    const { updateMindCommission } = await loadService();
    return updateMindCommission(input, { capabilities: authority?.capabilities });
  },
  'commissions.run': async (_tool, args, _context, authority) => {
    const input = validateRequest(idInputSchema, args);
    const { runMindCommission } = await loadService();
    return runMindCommission(input, { capabilities: authority?.capabilities });
  },
  'commissions.delete': async (_tool, args) => {
    const input = validateRequest(idInputSchema, args);
    const { deleteMindCommission } = await loadService();
    return deleteMindCommission(input);
  },
};
