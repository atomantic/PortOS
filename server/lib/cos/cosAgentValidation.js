/**
 * CoS route-boundary Zod schemas: agents, run-event ledger and quality schedule plan (split from cosValidation.js, #23750).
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
// CoS RUN EVENT LEDGER (read-only diagnostics, #4540)
// =============================================================================

// Query bounds for the read-only run-event diagnostics under
// `/api/agents/activity/run-events`. `z.coerce` because these arrive as query
// strings; the `limit` ceiling IS the ledger's own `RUN_EVENT_READ_LIMITS.max`
// (imported, not copied — a literal here would drift into 400-ing requests the
// service would happily serve, or clamping ones it would refuse).
export const runEventProjectionsQuerySchema = z.object({
  runId: z.string().min(1).max(128).optional(),
  agentId: z.string().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(RUN_EVENT_READ_LIMITS.max).optional()
}).strict();

// A projection id is either a run id or the `agent:<agentId>` fallback key a
// run that never got an id folds under (see `runEventKey`).
export const runEventProjectionIdSchema = z.object({
  id: z.string().min(1).max(140)
});

// Reconciliation report/repair (#4540). `runId` narrows to one run; `limit`
// shares the ledger's read ceiling because the projections being reconciled
// come straight off that read path — a separate ceiling here could only
// disagree with it.
export const runEventReconcileSchema = z.object({
  runId: z.string().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(RUN_EVENT_READ_LIMITS.max).optional()
}).strict();

// The Quality tab's "schedule every applicable check" form. Every
// field is optional: an untouched form is a valid "plan the applicable checks
// with the shipped defaults", which is the whole point of the feature.
//
// `taskTypes` is bounded by the audit catalog rather than by
// SELF_IMPROVEMENT_TASK_TYPES: the planner lays out AUDITS, and a request
// naming `do-release` would otherwise have its cadence rewritten by a form
// that never showed it. `fileIssuesByType` is keyed the same way and read only
// for the types actually scheduled.
const readableAuditIds = [...AUDIT_TASK_TYPE_LIST, ...Object.keys(AUDIT_DOMAIN_ALIASES)];
const readableAuditId = z.enum(readableAuditIds);
export const scheduledAuditIdsSchema = z.array(readableAuditId).max(readableAuditIds.length)
  .transform(ids => [...new Set(ids.map(auditDomainFor))]);

export const qualitySchedulePlanSchema = z.object({
  taskTypes: scheduledAuditIdsSchema.optional(),
  // partialRecord, not record: a Zod 4 enum-keyed record demands EVERY key, and
  // the form only sends the checks whose mode the user actually changed.
  fileIssuesByType: z.partialRecord(readableAuditId, z.boolean()).optional(),
  // null = spread the selection evenly over the week.
  checksPerDay: z.number().int().min(1).max(24).nullable().optional(),
  windowStartHour: z.number().int().min(0).max(23).optional(),
  windowEndHour: z.number().int().min(0).max(23).optional(),
  claimBetween: z.boolean().optional(),
  claimOffsetHours: z.number().int().min(1).max(23).optional(),
  claimTaskType: z.enum(CLAIM_DRAIN_TASK_TYPES).optional(),
  padBeforeHours: z.number().int().min(0).max(12).optional(),
  padAfterHours: z.number().int().min(0).max(12).optional(),
  // null = let each audit's catalog default decide (the form's default),
  // which is NOT the same as an absent key meaning the same thing by accident.
  fileIssues: z.boolean().nullable().optional(),
}).strict();

// CoS agents / tasks / schedule
export const cosAgentFeedbackBodySchema = z.object({
  rating: z.enum(['positive', 'negative', 'neutral']),
  comment: nullishString,
});
export const cosAgentBtwBodySchema = z.object({ message: z.string().trim().min(1).max(5000) });

export const cosAgentMergeHandoffSchema = z.object({
  agentId: z.string().min(1).max(200),
  prUrl: z.string().url().max(2048),
  headSha: z.string().regex(/^[0-9a-fA-F]{40}$/),
  worktreePath: z.string().min(1).max(4096).optional(),
});

// `reason` is persisted into task metadata + interpolated into logs; guard the
// shape so a non-string body can't store `[object Object]`.
export const cosAgentPauseBodySchema = z.object({ reason: z.string().max(500).optional() });

// GET /agents/:id?lines=N — how many TAIL transcript lines to hydrate. The
// service defaults to `AGENT_OUTPUT_TAIL_LINES` and the ceiling here keeps a
// hand-written query from re-opening the unbounded read this cap closed (#3498).
export const cosAgentQuerySchema = z.object({
  lines: z.coerce.number().int().positive().max(10000).optional(),
});

const agentHistorySearch = z.string().trim().max(200).optional();

// Bounded completed history, including state records not yet archived.
export const cosAgentCompletedQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  q: agentHistorySearch,
  cursor: z.string().max(512).regex(/^\d{4}-\d{2}-\d{2}\|[^|]*\|[^|]+$/).optional(),
});

export const cosAgentCleanupRecheckSchema = z.object({ taskId: z.string().min(1).max(512) }).strict();

export const cosAgentClaimSelectionSchema = z.object({
  agentId: z.string().min(1).max(200),
  issueNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();

export const cosAgentListQuerySchema = z.object({ active: z.literal('1').optional() });

export const cosAgentPendingFeedbackQuerySchema = z.object({
  countOnly: z.literal('1').optional(),
  q: agentHistorySearch,
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().max(512).optional(),
});

const claimBranchSchema = z.string().min(1).max(200);
export const claimOwnershipSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('bind'), agentId: z.string().min(1).max(200), branch: claimBranchSchema }),
  z.object({ action: z.literal('release'), agentId: z.string().min(1).max(200), branch: claimBranchSchema, handoff: z.literal(true).optional() }),
  z.object({
    action: z.literal('check'),
    appId: z.string().min(1).max(200),
    branch: claimBranchSchema,
    worktreePath: z.string().min(1).max(4096).optional(),
    agentId: z.string().min(1).max(200).optional(),
  }),
]);

export const cosTaskReorderBodySchema = z.object({ taskIds: z.array(nonEmptyString) });
export const cosTaskSpawnBodySchema = z.object({ resetSpawnBudget: z.boolean().default(false) }).strict();
export const cosScheduleTriggerBodySchema = z.object({
  taskType: nonEmptyString,
  appId: nullishString,
  provider: z.preprocess(emptyToUndefined, providerRefSchema.optional()),
  model: nonEmptyString.optional(),
  effort: effortUpdateSchema,
  executionOptions: executionOptionsSchema.optional(),
  targetModels: z.array(nonEmptyString).nullable().optional(),
  targetPullRequest: z.union([z.number(), z.string()]).nullable().optional(),
});

// Unpark one failure-parked scope: an app's record, or the global one when null.
export const cosScheduleUnparkBodySchema = z.object({
  appId: nullishString,
}).strict();

// A scoped release names the exact inventory row the operator saw (#12002).
// `checkoutIdentity` (the retired checkout fingerprint) stays accepted and
// ignored: persisted rows and older clients still carry it.
export const heldCheckoutRetireBodySchema = z.object({
  checkoutIdentity: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  observedAt: z.string().datetime({ offset: true }).optional(),
  appId: nonEmptyString,
  path: nonEmptyString.optional(),
  head: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
  branch: z.string().min(1).nullable(),
  locked: z.boolean(),
  lockReason: z.string().nullable(),
});

