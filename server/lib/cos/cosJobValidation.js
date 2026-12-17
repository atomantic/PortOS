/**
 * CoS route-boundary Zod schemas: autonomous jobs, learning/digests and quick task templates (split from cosValidation.js, #23750).
 */

import { CHECKOUT_WORKFLOWS } from '../agent/agentCompletionMode.js';
import { CODEX_SPEED_PROBE_FAILURES, CODEX_SPEED_PROBE_STAGES } from '../executionOptions.js';
import { executionOptionsSchema } from '../aiToolkit/internal/executionOptionsValidation.js';
import { PREFETCHED_ISSUE_CONTEXT_MAX_CHARS } from './issueContext.js';
import { z } from '../schema/index.js';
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
// COS JOB SCHEMAS
// =============================================================================

// Deterministic context sources that can be preloaded before a scheduled agent
// starts. The ids are persisted on both built-in schedule entries and custom
// agent jobs; taskDataInputs.js owns the I/O behind each id. Keep this catalog
// descriptive and side-effect-free so APIs can expose it directly to every
// configuration surface without duplicating labels or capabilities in clients.
export const taskDataInputsSchema = z.array(z.enum(TASK_DATA_INPUT_IDS))
  .max(TASK_DATA_INPUT_IDS.length)
  .transform((ids) => [...new Set(ids)]);

// skillTemplates.test.js checks job metadata parity against generateTaskFromJob.
export const cosJobTaskMetadataSchema = z.object({
  useWorktree: z.boolean().optional(),
  openPR: z.boolean().optional(),
  prCompletion: z.enum(PR_COMPLETION_VALUES).optional(),
  simplify: z.boolean().optional(),
  // Absent = true for code-shaped work. `false` marks a report-shaped job whose
  // deliverable is intentionally outside the worktree (#3102).
  worktreeChangesExpected: z.boolean().optional(),
  // PortOS-owned audits may succeed after proving the branch is empty; the
  // finalizer still requires the forge/no-commit proof before honoring this.
  noChangeSuccess: z.boolean().optional(),
  // Opt a custom AGENT job into file-issues delivery. A custom job is
  // user-authored, so unlike a built-in audit type it has no catalog default
  // — the explicit flag IS the opt-in, and `generateTaskFromJob` turns it
  // into the shared posture from lib/auditCatalog.js
  // (`FILE_ISSUES_DELIVERY_SETTINGS`), overriding the code-shipping
  // useWorktree/openPR/simplify keys above. Zod strips unknown keys, so
  // without this row the flag never survives a job create/update.
  fileIssues: z.boolean().optional(),
  auditDepth: z.enum(['quick', 'deep']).optional(),
  auditWorkflow: z.literal('extended-v1').optional(),
  deepAuditId: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/).optional(),
  // The two "lands no code" postures, which are NOT the same. `noCodeOutput`
  // = the deliverable is something the agent DOES during the run (files an
  // issue, calls an endpoint), so there is no branch and every commit/push/PR
  // instruction is stripped from the prompt. `discardWorktree` = it wants a
  // scratch checkout but nothing in it may land — without which
  // `useWorktree` + `openPR: false` is the AUTO-MERGE posture. Both are
  // carried by a job converted from a legacy quota-burn step (#6381), and Zod
  // strips unknown keys, so without these rows the posture would silently
  // vanish the first time the user saved that job.
  noCodeOutput: z.boolean().optional(),
  discardWorktree: z.boolean().optional(),
});

export const createCosJobSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  category: z.string().optional(),
  type: z.enum(['agent', 'shell', 'script']).optional(),
  // The autonomous-job cadence vocabulary. Previously a bare z.string(), so a
  // typo'd cadence reached disk and silently rescheduled the job daily via
  // resolveIntervalMs's old `default: DAY` fall-through. Note this is NOT the
  // scheduled-CoS-task INTERVAL_TYPES vocabulary — nothing converts between them.
  interval: z.enum(JOB_INTERVAL_VALUES).optional(),
  // Only meaningful for the `custom` cadence; never required or back-filled for
  // the on-demand one, which resolves to a null intervalMs by design.
  intervalMs: z.number().positive().int().optional(),
  // Null actively clears a pinned time/cron mode on update. The jobs UI has
  // always emitted null for the inactive mode; accepting it here lets updateJob
  // distinguish "clear this field" from an omitted field it should preserve.
  scheduledTime: z.preprocess(emptyToNull, z.string().regex(HHMM_RE, 'must be HH:MM (24h)').nullable().optional()),
  // Local weekday (0-6, weekly/biweekly) or day of month (1-31, monthly) a clock
  // job stays on. Which range applies depends on the cadence, so updateJob checks
  // the fit; null asks the server to default it from the job's lastRun.
  scheduleAnchor: z.number().int().min(0).max(31).nullable().optional(),
  cronExpression: z.string().nullable().optional(),
  // Optional calendar rule for schedules that need an anchored interval (for
  // example every two weeks). cronExpression remains the compatibility preview
  // and the raw/custom path.
  cronSchedule: recurrenceRuleSchema.nullable().optional(),
  enabled: z.boolean().optional(),
  // Weekday-only firing (Mon–Fri); creation and update both honor it.
  weekdaysOnly: z.boolean().optional(),
  priority: z.string().optional(),
  autonomyLevel: z.enum(['standby', 'assistant', 'manager', 'yolo']).optional(),
  promptTemplate: z.string().optional(),
  // Deterministic repository/tracker context appended before the agent starts.
  // An empty array actively clears every selection on update; absent preserves
  // the stored selection.
  dataInputs: taskDataInputsSchema.optional(),
  // The job's own configuration form: `formFields` declares the inputs, and
  // `formValues` carries what they are currently set to. They are validated —
  // and stored — separately so re-aiming a job (a new value) is not an edit to
  // its design (a new field), and an empty array/object actively clears each.
  formFields: jobFormFieldsSchema.optional(),
  formValues: jobFormValuesSchema.optional(),
  // Null actively clears the field: the jobs UI emits `command: null` /
  // `triggerAction: null` whenever a job is saved as an AI-agent type (the two
  // keys only apply to shell/script jobs), so rejecting null 400'd every edit of
  // an agent job. Empty string keeps its historical meaning per field.
  command: z.string().nullable().optional(),
  triggerAction: z.preprocess(v => (v === '' ? undefined : v), z.string().nullable().optional()),
  // Optional AI provider + model override for agent jobs. Empty string from the
  // UI picker → null so a PUT can actively clear the override back to the active
  // provider/default model (updateJob only skips `undefined`). Forwarded into the
  // generated task's metadata as `provider`/`model` by generateTaskFromJob.
  providerId: z.preprocess(emptyToNull, z.string().nullable().optional()),
  model: z.preprocess(emptyToNull, z.string().nullable().optional()),
  // Optional reasoning-effort override (claude/codex). Mirrors providerId's
  // clearable-null semantics — '' from the UI picker → null so a PUT can reset it
  // back to the provider default. Forwarded into the generated task's metadata as
  // `effort` by generateTaskFromJob; no-op'd at spawn for non-effort providers.
  effort: effortUpdateSchema,
  executionOptions: executionOptionsSchema.optional(),
  // Daily Briefing enrichment toggles (skillTemplates.js reads them); Zod strips
  // unknown keys, so without this row the JobCard checkboxes never persist.
  config: z.object({
    dailyJoke: z.boolean().optional(),
    dailyQuote: z.boolean().optional(),
    dailyImage: z.boolean().optional(),
  }).strict().nullable().optional(),
  // Optional managed-app scope. Empty string from the UI picker → null so a PUT
  // can actively un-scope a job back to global (updateJob only skips `undefined`,
  // so undefined would silently preserve the old scope). Absent key stays
  // undefined (preserve existing on PUT, default null on create).
  appId: z.preprocess(emptyToNull, z.string().nullable().optional()),
  taskMetadata: cosJobTaskMetadataSchema.optional(),
});

export const updateCosJobSchema = createCosJobSchema.partial();

// Manual "Run now", with an optional one-off configuration. The values are
// merged over the job's stored `formValues` for THAT RUN ONLY — nothing is
// written back to the job — which is the whole point of an on-demand job: it is
// re-aimed per trigger without an edit to its saved design. An absent body (the
// historical shape of this endpoint) runs the job exactly as stored.
export const triggerCosJobSchema = z.object({
  formValues: jobFormValuesSchema.optional(),
});

// =============================================================================
// COS LEARNING SCHEMAS
// =============================================================================

export const recordLearningInsightSchema = z.object({
  type: z.string().optional(),
  message: z.string().min(1),
  taskType: z.string().optional(),
  context: z.record(z.unknown()).optional(),
});

export const dismissRecommendationSchema = z.object({
  id: z.string().min(1),
  snapshot: z.unknown().optional(),
});

export const restoreRecommendationSchema = z.object({
  id: z.string().min(1),
});

// weekId becomes the digest filename (`<weekId>.json`), so it must be exactly an ISO week id.
export const generateWeeklyDigestSchema = z.object({
  weekId: z.string().regex(/^\d{4}-W\d{2}$/, 'Invalid weekId format. Use YYYY-WXX (e.g., 2026-W02)').nullable().optional(),
});

// =============================================================================
// QUICK TASK TEMPLATE SCHEMAS (#3089)
// =============================================================================

// Run-shape defaults a template implies. Every key is optional and each one is
// a tri-state: ABSENT means "leave the form's current toggle alone", `false`
// means "turn it off". Collapsing absent to false would make every template
// silently clear toggles it never intended to touch.
// `.strict()`, so every run-shape key a built-in (or user-saved) template may
// carry must be listed here — including the catalog's deliverable posture
// `worktreeChangesExpected`, or saving such a template 400s.
export const taskTemplateSettingsSchema = z.object({
  useWorktree: z.boolean().optional(),
  openPR: z.boolean().optional(),
  simplify: z.boolean().optional(),
  worktreeChangesExpected: z.boolean().optional(),
}).strict();

export const createTaskTemplateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().min(1).max(4000),
  icon: z.string().max(16).optional(),
  context: z.string().max(4000).optional(),
  category: z.string().max(60).optional(),
  provider: providerRefFieldSchema.optional(),
  model: z.string().max(200).optional(),
  effort: z.preprocess(emptyToUndefined, z.enum(EFFORT_LEVELS).optional()),
  executionOptions: executionOptionsSchema.optional(),
  app: z.string().max(200).optional(),
  slashdoCommand: z.preprocess(emptyToUndefined, slashdoCommandSchema.optional()),
  settings: taskTemplateSettingsSchema.optional(),
}).strict();
