/**
 * CoS route-boundary Zod schemas: task schedules (split from cosValidation.js, #23750).
 */

import { CHECKOUT_WORKFLOWS } from '../agent/agentCompletionMode.js';
import { CODEX_SPEED_PROBE_FAILURES, CODEX_SPEED_PROBE_STAGES } from '../executionOptions.js';
import { executionOptionsSchema } from '../aiToolkit/internal/executionOptionsValidation.js';
import { PREFETCHED_ISSUE_CONTEXT_MAX_CHARS } from './issueContext.js';
import { z } from '../schema/index.js';
import { taskDataInputsSchema } from './cosJobValidation.js';
import { scheduledAuditIdsSchema } from './cosAgentValidation.js';
import { effortUpdateSchema } from './cosSharedValidation.js';
import { paginationQuerySchema } from '../queryValidation.js';
import { MALFORMED_REVIEW_REASONS, REVIEW_FINISH_REASONS, MAX_REVIEW_RESPONSE_LENGTH, CLI_REVIEW_PHASES, CLI_REVIEW_METRICS } from '../reviewerHealth.js';
import { emptyToUndefined, emptyToNull, providerRefFieldSchema, providerRefSchema } from '../zodCompat.js';
import { MIN_INTERVAL_MS, MAX_INTERVAL_MS, isValidLoopInterval } from '../loopInterval.js';
import { EFFORT_LEVELS } from '../provider/providerModels.js';
import { PR_COMPLETION_VALUES, PR_REVIEW_MODE_VALUES } from '../prDisposition.js';
import { ORCHESTRATION_MODES, ORCHESTRATION_ROLES } from '../orchestrationProfile.js';
import { RUN_EVENT_READ_LIMITS } from '../agent/agentRunEvents.js';
import { TASK_STATUS_VALUES, TASK_PRIORITY_VALUES } from '../taskParser.js';
import { HHMM_RE, recurrenceRuleSchema } from '../recurrenceValidation.js';
import { AUDIT_DOMAIN_ALIASES, auditDomainFor } from '../auditDomains.js';
import { AUDIT_TASK_TYPE_LIST, DEPFREE_MODES } from '../auditCatalog.js';
import { CLAIM_DRAIN_TASK_TYPES } from '../qualitySchedulePlan.js';
import { JOB_INTERVAL_VALUES } from '../autonomousJobIntervals.js';
import { normalizeSuggestedAfter, SUGGESTED_AFTER_MAX } from '../scheduleRunOrder.js';
import { jobFormFieldsSchema, jobFormValuesSchema } from '../jobFormFields.js';
import { TASK_DATA_INPUT_IDS } from '../taskDataInputCatalog.js';
import {
  EFFORT_SELECTABLE_REVIEWERS,
  LOCAL_LLM_REVIEWERS,
  MAX_REVIEWER_MAX_ROUNDS,
  MAX_REVIEWER_MODEL_LENGTH,
  MODEL_SELECTABLE_REVIEWERS,
  REVIEWER_ALIASES,
  isReviewer,
  isCliReviewer,
  isToolFreeReviewer,
  REVIEW_STOP_MODES,
  normalizeOptionalReviewers,
  normalizeReviewUsernames,
  normalizeStoredReviewerEffort,
  normalizeStoredReviewerEfforts,
  normalizeReviewerMaxRounds,
  normalizeReviewerModel,
  normalizeReviewerModels,
} from '../reviewerConfig.js';
import { scheduleExecutionFieldsSchema } from '../scheduleExecutionFieldsValidation.js';
import { findCronExpressionError } from '../cronValidation.js';
import { decodeIntervalType, isCronExpression, isKnownIntervalType } from './scheduleCadence.js';
import { autopilotGrantInputSchema } from '../musicVideo/routeValidation/autopilot.js';
import { calendarDateSchema, nullishString, nonEmptyString } from '../sharedSchemas.js';
import {
  CLAIM_OVERRIDE_CONTEXT_MAX_CHARS,
  cosTaskTypeSchema,
  slashdoCommandSchema,
  slashdoCommandInputSchema,
  slashdoArgsInputSchema,
  ISSUE_AUTHOR_FILTERS,
  sanitizeTaskMetadata,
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
    : {}).transform((value, ctx) => {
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
// `maintenanceRun.js#manualBurnFamily` — so the family check belongs to the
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

