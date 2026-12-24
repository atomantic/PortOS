/**
 * CoS Zod schemas: task schedules (#23750).
 */

import { executionOptionsSchema } from '../aiToolkit/internal/executionOptionsValidation.js';
import { z } from '../schema/index.js';
import { taskDataInputsSchema } from './cosJobValidation.js';
import { scheduledAuditIdsSchema } from './cosAgentValidation.js';
import { effortUpdateSchema } from './cosSharedValidation.js';
import { emptyToNull, } from '../zodCompat.js';
import { EFFORT_LEVELS } from '../provider/providerModels.js';
import { PR_COMPLETION_VALUES, } from '../prDisposition.js';
import { normalizeSuggestedAfter, SUGGESTED_AFTER_MAX } from '../scheduleRunOrder.js';
import { scheduleExecutionFieldsSchema } from '../scheduleExecutionFieldsValidation.js';
import { findCronExpressionError } from '../cronValidation.js';
import { decodeIntervalType, isCronExpression, isKnownIntervalType } from './scheduleCadence.js';
import { QUIET_START_MINUTES_MAX, QUIET_START_MINUTES_MIN } from './quietStart.js';
import { autopilotGrantInputSchema } from '../musicVideo/routeValidation/autopilot.js';
import {
  sanitizeTaskMetadata,
  qualityAuditBatchSchema,
} from './cosTaskMetadata.js';



// =============================================================================
// TASK SCHEDULE SCHEMAS
// =============================================================================

// Provenance of a schedule config's stored prompt. `promptCustomized` alone cannot
// tell a deliberate user pin from a flag the legacy migration inferred, so the
// self-heal in taskScheduleStore.js reads this instead (#5432):
//   'user'            — written by updateTaskInterval from an explicit prompt write.
//   'legacy-inferred' — written by the legacy migration's "differs from every known
//                       shipped default" branch.
// Absent/null is pre-existing state and is treated as 'legacy-inferred', so an
// install upgrading into this keeps today's self-heal behavior. Additive and
// absent-tolerant, so no migration is required.
export const PROMPT_SOURCES = ['user', 'legacy-inferred'];

// Empty string from a client clears the provenance rather than 400ing, matching
// the clearable-null convention the other schedule overrides use.
export const promptSourceSchema = z.preprocess(emptyToNull, z.enum(PROMPT_SOURCES).nullable().optional());

export const scheduleLabelsSchema = z.array(z.string().trim().min(1).max(40)).max(20)
  .transform(labels => [...new Set(labels.map(label => label.toLowerCase()))]);

// Shape only — normalizeSuggestedAfter does the trimming, self-drop and dedupe
// so the storage rules live with the field's own helper, not in the route.
export const suggestedAfterSchema = z.array(z.string()).max(SUGGESTED_AFTER_MAX);

const recheckCronSchema = z.string().trim().superRefine((value, ctx) => {
  const error = value && findCronExpressionError(value);
  if (error) ctx.addIssue({ code: 'custom', message: error });
}).transform(value => value || null);

const scheduleSettingsSchema = scheduleExecutionFieldsSchema.extend({
  type: z.string().refine(isKnownIntervalType, 'Unknown schedule cadence').optional(),
  autoStart: z.boolean().optional(),
  // "When agents are done": the quiet minutes before a start. Null chooses another start.
  quietStartMinutes: z.number().int().min(QUIET_START_MINUTES_MIN).max(QUIET_START_MINUTES_MAX).nullable().optional(),
  enabled: z.boolean().optional(),
  perpetual: z.boolean().optional(),
  weekdaysOnly: z.boolean().optional(),
  intervalMs: z.number().nonnegative().nullable().optional(),
  // Validated after the legacy cadence decoder supplies any missing expression.
  cronExpression: z.unknown().optional(),
  recheckIntervalMs: z.number().nonnegative().nullable().optional(),
  recheckCron: recheckCronSchema.nullable().optional(),
  effort: effortUpdateSchema,
  promptSource: promptSourceSchema,
  description: z.string().trim().max(240).transform(value => value || null).nullable().optional(),
  labels: scheduleLabelsSchema.optional(),
  dataInputs: taskDataInputsSchema.optional(),
  runAfter: z.array(z.string()).nullable().optional(),
  suggestedAfter: suggestedAfterSchema.nullable().optional(),
});

export function scheduleTaskSettingsSchema(taskType) {
  // Check grant inputs before sanitizing metadata. The route authorizes and
  // stamps the resulting grant from the authenticated caller.
  const taskMetadata = z.looseObject(taskType === 'music-video-autopilot'
    ? { musicVideoAutopilot: autopilotGrantInputSchema.optional() }
    : taskType === 'quality-audit-batch' ? { qualityAuditBatch: qualityAuditBatchSchema.optional() } : {}).transform((value, ctx) => {
    const sanitized = sanitizeTaskMetadata(value);
    if (!sanitized) ctx.addIssue({ code: 'custom', message: 'Invalid taskMetadata: unrecognized keys or values' });
    return sanitized;
  });

  return scheduleSettingsSchema.extend({ taskMetadata: taskMetadata.nullable().optional() })
    .transform(settings => {
      // Older clients may still send retired cadence names during upgrades.
      if (settings.type !== undefined) {
        const decoded = decodeIntervalType(settings.type, { intervalMs: settings.intervalMs });
        settings.type = decoded.type;
        if (decoded.perpetual && settings.perpetual === undefined) settings.perpetual = true;
        if (decoded.cronExpression && !isCronExpression(settings.cronExpression)) {
          settings.cronExpression = decoded.cronExpression;
        }
      }
      if (settings.suggestedAfter !== undefined) {
        settings.suggestedAfter = normalizeSuggestedAfter(settings.suggestedAfter ?? [], taskType);
      }
      if (Array.isArray(settings.runAfter)) {
        const dependencies = settings.runAfter.filter(dep => dep !== taskType);
        settings.runAfter = dependencies.length ? dependencies : null;
      }
      return settings;
    }).superRefine(({ cronExpression }, ctx) => {
      if (cronExpression == null) return;
      const error = findCronExpressionError(cronExpression);
      if (error) ctx.addIssue({ code: 'custom', path: ['cronExpression'], message: error });
    });
}


// A manual maintenance run names the app, the provider and the model up front
// (AGENTS.md AI-policy: the click IS the consent). Any enabled CLI/TUI provider
// is accepted — one outside every subscription family runs unfamilied, see
// `maintenanceRun.js#familyPin` — so the family check belongs to the
// service's live provider gate, not to this schema. Blank effort inherits each
// scheduled task's saved effort.
export const maintenanceRunStartSchema = z.object({
  taskTypes: scheduledAuditIdsSchema.refine(ids => ids.length > 0, 'Select at least one audit').optional(),
  // The user named these checks one by one (the Quality tab's per-category Run),
  // so each runs even where the repository scan says it cannot apply.
  explicitCheck: z.boolean().optional(),
  mode: z.enum(['file-issues', 'fix']).optional(),
  auditDepth: z.enum(['quick', 'deep']).optional(),
  prCompletion: z.enum([...PR_COMPLETION_VALUES, 'inherit']).optional(),
  claimBetweenAudits: z.boolean().optional(),
  claimHandler: z.object({
    providerId: z.string().trim().min(1),
    model: z.string().trim().min(1),
    effort: z.enum(EFFORT_LEVELS).nullable().optional(),
    executionOptions: executionOptionsSchema.optional(),
  }).nullable().optional(),
  appId: z.string().trim().min(1),
  providerId: z.string().trim().min(1),
  model: z.string().trim().min(1),
  effort: z.enum(EFFORT_LEVELS).nullable().optional(),
  executionOptions: executionOptionsSchema.optional(),
}).strict();

export const maintenanceRunArchiveSchema = z.object({ appId: z.string().min(1), archived: z.boolean() }).strict();

