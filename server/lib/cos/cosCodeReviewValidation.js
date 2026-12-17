/**
 * CoS route-boundary Zod schemas: code review settings and CLI reviewer outcomes (split from cosValidation.js, #23750).
 */

import { CHECKOUT_WORKFLOWS } from '../agent/agentCompletionMode.js';
import { CODEX_SPEED_PROBE_FAILURES, CODEX_SPEED_PROBE_STAGES } from '../executionOptions.js';
import { executionOptionsSchema } from '../aiToolkit/internal/executionOptionsValidation.js';
import { PREFETCHED_ISSUE_CONTEXT_MAX_CHARS } from './issueContext.js';
import { z } from '../schema/index.js';
import { reviewerSchema } from './cosSharedValidation.js';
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



// goalFidelity.model/effort are keyed on the block's own backend, which a
// per-field preprocessor can't see, so normalize once the object has parsed.
// An unusable value clears (undefined) rather than persisting a dead pin; with no
// backend the effort is checked against the generic ladder.
function normalizeGoalFidelity({ model, effort, ...rest }) {
  const backend = rest.backend ?? null;
  const normalizedEffort = backend
    ? normalizeStoredReviewerEffort(effort, backend)
    : (typeof effort === 'string' && EFFORT_LEVELS.includes(effort.trim().toLowerCase()) ? effort.trim().toLowerCase() : undefined);
  return { ...rest, model: normalizeReviewerModel(model, backend), effort: normalizedEffort };
}


// CLI outcome reports carry only a bounded projection, never raw output or
// provider headers. A successful process exit alone is not a review verdict.
const cliReviewerIdentitySchema = z.string().max(40).refine(value => isReviewer(value) && isCliReviewer(value));
export const cliReviewerOutcomeSchema = z.discriminatedUnion('outcome', [
  z.object({
    reviewer: cliReviewerIdentitySchema,
    outcome: z.literal('reviewed'),
    verdict: z.enum(['clean', 'findings']),
    // Optional so reports from prompts built before #16572 still validate; with
    // agentId the verdict is also recorded on that running agent's record.
    agentId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional(),
    round: z.number().int().min(1).max(1000).optional(),
    changedLines: z.number().int().min(0).max(10_000_000).optional(),
  }).strict(),
  z.object({
    reviewer: cliReviewerIdentitySchema,
    outcome: z.literal('failed'),
    failure: z.object({
      name: z.string().max(80).optional(),
      statusCode: z.number().int().min(100).max(599).optional(),
      isRetryable: z.boolean().optional(),
      providerErrorType: z.string().max(80).optional(),
      message: z.string().max(512).optional(),
    }).strict(),
  }).strict(),
]);

// Global Code Review Loop defaults (settings.codeReview). Surfaced on the AI
// Providers page; TaskAddForm + ScheduleTab seed from this when the user
// hasn't already chosen a per-task / per-task-type reviewer list. The follow-
// up spawner reads it as the fallback for `reviewers` when none are passed in.
// `lmstudioModel` / `ollamaModel` are the installed model ids the local-LLM
// reviewer should run with (empty/undefined = pick the active default model).
// `codexModel` / `claudeModel` / `antigravityModel` are per-CLI-reviewer model
// tiers (see MODEL_CAPABLE_CLI_REVIEWERS) threaded into the review-loop follow-up
// prompt as `<reviewer> --model <id>` (empty/undefined = let that CLI pick its
// own default).
// `claudeModel` doubles as the Ollama model id when the user runs an
// Ollama-backed `claude` (isOllamaClaudeProvider) as their reviewer.
export const codeReviewSettingsSchema = z.object({
  reviewerFallbackGroups: z.preprocess(
    v => Array.isArray(v) ? v : undefined,
    z.array(z.array(reviewerSchema).min(1)).optional()
  ),
  reviewerHealth: z.record(z.object({
    pausedUntil: z.number().int().positive().optional(),
    reason: z.string().optional(),
    code: z.string().optional(),
    probeFailure: z.enum(CODEX_SPEED_PROBE_FAILURES).optional(),
    probeStage: z.enum(CODEX_SPEED_PROBE_STAGES).optional(),
    message: z.string().optional(),
    failureCount: z.number().int().nonnegative().optional(),
    lastFailureAt: z.number().int().positive().optional(),
    diagnostics: z.object({
      cli: z.object({
        phase: z.enum(CLI_REVIEW_PHASES),
        ...Object.fromEntries(CLI_REVIEW_METRICS.map(key => [key, z.number().int().min(0).max(2 ** 31 - 1).nullable()])),
      }).strict().optional(),
      reason: z.enum(MALFORMED_REVIEW_REASONS),
      finishReason: z.enum(REVIEW_FINISH_REASONS),
      responseLengthChars: z.number().int().min(0).max(MAX_REVIEW_RESPONSE_LENGTH).nullable(),
      responseLengthCapped: z.boolean().nullable(),
    }).strict().optional(),
  })).optional(),
  providerModels: z.preprocess(normalizeReviewerModels, z.record(z.string()).optional()),
  providerEfforts: z.preprocess(normalizeStoredReviewerEfforts, z.record(z.string()).optional()),
  reviewers: z.preprocess(
    v => Array.isArray(v) ? v.map(r => (typeof r === 'string' ? (REVIEWER_ALIASES[r] ?? r) : r)) : v,
    z.array(reviewerSchema).optional()
  ),
  // Arbitrary GitHub reviewer usernames (e.g. `@CodeReviewbot`) requested as PR
  // reviewers to gate the merge, appended to `--review-with` after the keyed
  // reviewers. Normalized so a hand-edited settings.json can't smuggle in a
  // shell-unsafe or oversized token list. Absent → undefined (not `[]`).
  usernames: z.preprocess(
    v => Array.isArray(v) ? normalizeReviewUsernames(v) : undefined,
    z.array(z.string()).optional()
  ),
  // Reviewer identities (keyed slugs and/or `@username`) marked non-blocking —
  // emitted with slashdo's `~opt` suffix so an inconclusive verdict from them
  // doesn't gate the merge (a hard-error still does). Absent → undefined.
  optionalReviewers: z.preprocess(
    v => Array.isArray(v) ? normalizeOptionalReviewers(v) : undefined,
    z.array(z.string()).optional()
  ),
  // Per-reviewer iteration caps (slashdo `~max=<n>`) keyed by emitted token —
  // e.g. `{ ollama: 1 }` buys one review-and-fix pass from a slow local model.
  // Absent → undefined; an unusable entry is dropped, never coerced to `0`.
  reviewerMaxRounds: z.preprocess(
    v => normalizeReviewerMaxRounds(v),
    z.record(z.number().int().min(0).max(MAX_REVIEWER_MAX_ROUNDS)).optional()
  ),
  stopMode: z.enum(REVIEW_STOP_MODES).optional(),
  reviewerApplies: z.boolean().optional(),
  // Each scalar runs through the same shape check as a task-level pin
  // (`normalizeReviewerModel`), so a stored default can't carry an id the token
  // builders would silently drop — the picker would otherwise DISPLAY a pin that
  // never reaches a reviewer. An unusable value clears the field (undefined)
  // rather than persisting: same "absent = that reviewer's own default" contract.
  //
  // GENERATED from the roster, not hand-listed: this object is `.strict()`, so a
  // reviewer that gains model selection (`antigravity`, #3728) would have its
  // PATCH REJECTED until someone remembered to add a line here — while every other
  // site derives its `<reviewer>Model` key from MODEL_SELECTABLE_REVIEWERS and
  // would already be carrying the pin.
  ...Object.fromEntries(MODEL_SELECTABLE_REVIEWERS.map(reviewer => [
    `${reviewer}Model`,
    z.preprocess(v => normalizeReviewerModel(v, reviewer), z.string().optional()),
  ])),
  // Per-reviewer reasoning-effort defaults, one scalar per effort-capable reviewer
  // (the model scalars' twin — same rationale for staying scalars: the encoding
  // crosses installs). Each is checked against that reviewer's OWN ladder, so
  // `antigravityEffort: 'max'` — a level `agy` rejects — clears rather than
  // persisting a pin no invocation would carry.
  //
  // Generated from the roster for the same reason as the model scalars above.
  ...Object.fromEntries(EFFORT_SELECTABLE_REVIEWERS.map(reviewer => [
    `${reviewer}Effort`,
    z.preprocess(v => normalizeStoredReviewerEffort(v, reviewer), z.string().optional()),
  ])),
  // Goal-fidelity gate (#5994) — the second, objective-aware review that runs at
  // agent completion and asks whether the diff delivers what the task asked for.
  // Its own block rather than another `<reviewer>*` scalar because it is a
  // DIFFERENT review with a different question, and the user must be able to run
  // it on a model other than whatever reviews code quality.
  //
  // `backend` is restricted to the local-LLM set: the gate runs inside
  // `finalizeAgent`, in the server process, and the CLI reviewers are invoked by
  // the follow-up agent from a prompt with no server-side entry point. `model` /
  // `effort` go through the same per-reviewer normalizers as the scalars above,
  // keyed on that backend, so an unusable value clears rather than persisting a
  // pin no request would carry. All four absent = inherit the quality chain's own
  // local reviewer (see `resolveGoalFidelityConfig`); `enabled: false` is the
  // explicit off switch.
  goalFidelity: z.object({
    enabled: z.boolean().optional(),
    backend: z.preprocess(emptyToUndefined, z.enum(LOCAL_LLM_REVIEWERS).optional()),
    model: z.string().optional(),
    effort: z.string().optional(),
    executionOptions: executionOptionsSchema.optional(),
  }).strict().transform(normalizeGoalFidelity).optional(),
}).strict();

