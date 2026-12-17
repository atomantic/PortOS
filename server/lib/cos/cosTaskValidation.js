/**
 * Chief-of-Staff (CoS) route-boundary Zod schemas (split out of the retired validation.js catch-all, issue #1831).
 *
 * `createCosTaskSchema`'s metadata-bound fields are carried onto the task by
 * `services/cos/cosTaskIntake.js` (parity-checked by its test). Task-metadata
 * constants and `sanitizeTaskMetadata` / `reviewerConfigMetadata` live in `cosTaskMetadata.js`.
 */

import { CHECKOUT_WORKFLOWS } from '../agent/agentCompletionMode.js';
import { CODEX_SPEED_PROBE_FAILURES, CODEX_SPEED_PROBE_STAGES } from '../executionOptions.js';
import { executionOptionsSchema } from '../aiToolkit/internal/executionOptionsValidation.js';
import { PREFETCHED_ISSUE_CONTEXT_MAX_CHARS } from './issueContext.js';
import { z } from '../schema/index.js';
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
import { effortUpdateSchema, reviewerSchema } from './cosSharedValidation.js';
import { taskTemplateSettingsSchema } from './cosJobValidation.js';

export { effortUpdateSchema };

export { scheduleExecutionFieldsSchema };

// =============================================================================
// COS TASK SCHEMAS
// =============================================================================


// A generic file attachment uploaded via POST /api/attachments and referenced
// by the returned metadata — matches the fileInfo shape TaskAddForm.jsx sends
// (client/src/lib/fileUpload.js uploadAttachmentFile).
const cosTaskAttachmentSchema = z.object({
  filename: z.string(),
  originalName: z.string().optional(),
  path: z.string(),
  size: z.number().optional(),
  mimeType: z.string().optional(),
});

// Structured auto-fix diagnostics (#2328) — the record autoFixer.buildFixDiagnostics
// attaches to error-driven tasks so downstream telemetry can break auto-fix outcomes
// out by fallback tier / category / failure reason. Server-internal today (autoFixer
// calls addTask directly), but validated for schema parity now that addTask persists
// it as first-class metadata.
const cosTaskDiagnosticsSchema = z.object({
  triggerEvent: z.string().optional(),
  target: z.string().optional(),
  errorType: z.string().optional(),
  category: z.string().optional(),
  tier: z.number().optional(),
  fixStrategy: z.string().optional(),
  failureReason: z.string().optional(),
}).passthrough();

// Reasoning-effort override for effort-capable CLIs (claude/codex). On create,
// '' from a form's "Default" option → undefined (no override persisted). On
// update, ''/null must survive as null so the store's legacy-field normalizer
// deletes the pin (absent-vs-cleared, AGENTS.md) — emptyToUndefined would drop
// the clear signal at the route's `!== undefined` gate and make a set effort
// permanent through the API.
// Form posts and legacy callers send booleans as 'true'/'false' strings.
const optionalBoolInputSchema = z.preprocess(
  v => v === 'true' ? true : v === 'false' ? false : v,
  z.boolean().optional()
);
const effortInputSchema = z.preprocess(emptyToUndefined, z.enum(EFFORT_LEVELS).optional());
// Federated instance this task is PINNED to (#4520) — only that instance's CoS
// evaluator claims and runs it. On create, '' from the picker's "Any instance"
// option → undefined (no pin persisted). On update, ''/null must survive as null
// so the route can clear an existing pin (absent-vs-cleared, AGENTS.md).
// Bounded-but-format-free on purpose: the id vocabulary is whatever the peers in
// this install's registry advertise, and the route is what checks membership.
const INSTANCE_ID_MAX_LENGTH = 128;
const targetInstanceIdInputSchema = z.preprocess(emptyToUndefined, z.string().trim().min(1).max(INSTANCE_ID_MAX_LENGTH).optional());
const targetInstanceIdUpdateSchema = z.preprocess(emptyToNull, z.string().trim().min(1).max(INSTANCE_ID_MAX_LENGTH).nullable().optional());
const taskTemperatureInputSchema = z.number().min(0).max(2).optional();
const taskTemperatureUpdateSchema = z.number().min(0).max(2).nullable().optional();

const prefetchedIssueContextSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().max(PREFETCHED_ISSUE_CONTEXT_MAX_CHARS.title).optional(),
  body: z.string().max(PREFETCHED_ISSUE_CONTEXT_MAX_CHARS.body).optional(),
  url: z.string().max(PREFETCHED_ISSUE_CONTEXT_MAX_CHARS.url).optional(),
});

// Optional guidance entered on the managed-app Issues tab. It is appended to
// the selected claim prompt, not stored as the task's human note, so it reaches
// the agent even though the claim prompt is assembled before queueing.
const claimOverrideContextSchema = z.preprocess(
  v => typeof v === 'string' ? (v.trim() || undefined) : v,
  z.string().max(CLAIM_OVERRIDE_CONTEXT_MAX_CHARS).optional()
);

// Orchestrated execution (#5992). `direct` — the default — is today's behavior:
// one provider, one model, one effort for the whole run. `orchestrated` splits it
// into architect / implementer / reviewer roles, each with its own provider+model,
// and hands the architect the six-part spec contract a context-free delegated lane
// needs. '' from a form's "Default" option → undefined so no mode is persisted;
// on update ''/null survives as null so the store can clear the pin
// (absent-vs-cleared, AGENTS.md).
const orchestrationRoleSchema = z.object({
  provider: z.preprocess(emptyToUndefined, providerRefSchema.optional()),
  model: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(300).optional()),
  // Per-role reasoning effort. The architect's own rung for its planning pass;
  // for the implementer it is the DEFAULT a spec's `REASONING:` line overrides.
  effort: z.preprocess(emptyToUndefined, z.enum(EFFORT_LEVELS).optional()),
  executionOptions: executionOptionsSchema.optional(),
}).strict();

export const orchestrationProfileSchema = z.object(
  Object.fromEntries(ORCHESTRATION_ROLES.map(role => [role, orchestrationRoleSchema.optional()]))
).strict();

export const namedOrchestrationProfileSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(100),
  description: z.preprocess(emptyToUndefined, z.string().max(500).optional()),
  profile: orchestrationProfileSchema,
  isBuiltin: z.boolean().optional(),
}).strict();

export const orchestrationProfilesSettingsSchema = z.array(namedOrchestrationProfileSchema);

const orchestrationModeInputSchema = z.preprocess(emptyToUndefined, z.enum(ORCHESTRATION_MODES).optional());
const orchestrationModeUpdateSchema = z.preprocess(emptyToNull, z.enum(ORCHESTRATION_MODES).nullable().optional());


// Priority and status are bounded by what TASKS.md can REPRESENT, not by a free
// string. The markdown store is the only copy of a queued task, and a value
// outside these vocabularies used to delete the task and its `metadata.prompt`
// on the next full-file rewrite — a 200 response for irreversible data loss
// (#7239). `generateTasksMarkdown` now repairs rather than drops, but the
// request that would have caused it belongs at the boundary as a 400.
//
// Case-insensitive with a trim, because real callers already send `'high'`
// (apps/tabs/GitTab.jsx, GitRecoveryAction.jsx) alongside `'MEDIUM'`; an empty
// string is the form's unset and stays absent rather than becoming a rejection.
const normalizeEnumInput = transform => value =>
  typeof value === 'string' ? (transform(value.trim()) || undefined) : value;

const taskPriorityInputSchema = z.preprocess(
  normalizeEnumInput(v => v.toUpperCase()),
  z.enum(TASK_PRIORITY_VALUES).optional()
);

const taskStatusInputSchema = z.preprocess(
  normalizeEnumInput(v => v.toLowerCase()),
  z.enum(TASK_STATUS_VALUES).optional()
);

// Query schemas for the CoS insight/learning/workflow reads. Counts stay strings: each handler
// clamps or defaults them itself, so a bad number degrades exactly as before; unknown keys are stripped.
export const cosActivityCalendarQuerySchema = z.object({ weeks: z.string().optional() });
export const cosWorkflowQuerySchema = z.object({ hours: z.string().optional() });

export const cosTaskDeleteQuerySchema = z.object({ type: cosTaskTypeSchema.default('user') });

// The metadata-bound fields below are carried onto the task by
// `services/cos/cosTaskIntake.js#buildTaskMetadata`; its test fails when a field is
// added here without a mapping there (or an explicit non-metadata verdict).
export const createCosTaskSchema = z.object({
  description: z.string().min(1),
  diagnostics: cosTaskDiagnosticsSchema.optional(),
  priority: taskPriorityInputSchema,
  // `context` is the one-line human note; `prompt` is the full agent-facing
  // payload (#4153). A producer that passes a multi-line `context` is still
  // accepted — `cosTaskStore.addTask` routes it to `metadata.prompt`.
  context: z.string().optional(),
  prompt: z.string().optional(),
  model: z.string().optional(),
  provider: providerRefFieldSchema.optional(),
  effort: effortInputSchema,
  executionOptions: executionOptionsSchema.optional(),
  orchestrationMode: orchestrationModeInputSchema,
  orchestrationProfile: orchestrationProfileSchema.optional(),
  temperature: taskTemperatureInputSchema,
  thinking: z.boolean().optional(),
  app: z.string().optional(),
  targetInstanceId: targetInstanceIdInputSchema,
  type: cosTaskTypeSchema.default('user'),
  approvalRequired: z.boolean().optional(),
  screenshots: z.array(z.string()).optional(),
  attachments: z.array(cosTaskAttachmentSchema).optional(),
  position: z.enum(['top', 'bottom']).optional().default('bottom'),
  createJiraTicket: optionalBoolInputSchema,
  jiraTicketId: z.string().optional(),
  jiraTicketUrl: z.string().optional(),
  useWorktree: optionalBoolInputSchema,
  // Marks a task the user queued as an INVESTIGATION (#6043) — today the
  // installer-failure "Queue agent to investigate" button. The flag is all a
  // client may supply: the route derives the dedup fingerprint server-side
  // (`clientInvestigationFingerprint`) and applies `CLIENT_INVESTIGATION_DELIVERY`,
  // so a client can neither hand-craft a key that collides with an auto-filed
  // investigation nor pick its own delivery posture. Without this field Zod
  // stripped the flag, leaving UI-queued repairs outside the investigation
  // dedup, the circuit breaker, and the meta-cascade guard.
  isInvestigation: optionalBoolInputSchema,
  // These workflows own their scoped Git delivery in the configured checkout.
  workflow: z.enum(Object.values(CHECKOUT_WORKFLOWS)).optional(),
  whenDone: z.enum(['commit-push', 'leave-uncommitted']).optional(),
  // Read-only planning mode: investigate the codebase and file the issue, but
  // do not start implementation delivery. The task store expands this into
  // the safe no-worktree/no-PR/no-simplify posture before persistence.
  planOnly: optionalBoolInputSchema,
  // Plan-only issue destination when the selected app is a fork. The server
  // resolves this role to a validated forge repository; callers never provide
  // an arbitrary owner/repo string.
  issueTarget: z.enum(['upstream', 'origin']).optional(),
  openPR: optionalBoolInputSchema,
  prCompletion: z.enum(PR_COMPLETION_VALUES).optional(),
  // Absent inherits the app's `useAutoMerge` (resolveUseAutoMerge).
  useAutoMerge: optionalBoolInputSchema,
  // Absent inherits the app's `autoApprovePR` / `adminMerge` (resolveAutoApprovePR / resolveAdminMerge).
  autoApprovePR: optionalBoolInputSchema,
  adminMerge: optionalBoolInputSchema,
  // Explicit opt-in to the operator's Digital Twin documents in the agent
  // prompt. Absent means no twin context.
  includeDigitalTwin: optionalBoolInputSchema,
  simplify: optionalBoolInputSchema,
  // The slashdo catalog's deliverable posture (#3636): whether this run is
  // EXPECTED to leave commits in its worktree. A report-shaped workflow
  // (`/do:review`) carries `false` so downstream bookkeeping does not treat its
  // correctly-clean tree as missing code work. Carried onto the task by
  // `cosTaskStore.js` only on a strict boolean — absent means "no opinion".
  worktreeChangesExpected: optionalBoolInputSchema,
  reviewLoop: optionalBoolInputSchema,
  reviewer: z.preprocess(
    v => v === '' ? undefined : (typeof v === 'string' ? (REVIEWER_ALIASES[v] ?? v) : v),
    reviewerSchema.optional()
  ),
  reviewers: z.preprocess(
    v => Array.isArray(v) ? v.map(r => (typeof r === 'string' ? (REVIEWER_ALIASES[r] ?? r) : r)) : v,
    z.array(reviewerSchema).optional()
  ),
  reviewStopMode: z.enum(REVIEW_STOP_MODES).optional(),
  reviewerApplies: optionalBoolInputSchema,
  // Arbitrary GitHub reviewer usernames requested as PR reviewers to gate the
  // merge. Normalized (strip `@`, drop unsafe/duplicate tokens) so the schema
  // can't accept a shell-unsafe or oversized list. Absent → undefined (not `[]`)
  // so an omitted field isn't persisted as an empty override.
  usernames: z.preprocess(
    v => Array.isArray(v) ? normalizeReviewUsernames(v) : undefined,
    z.array(z.string()).optional()
  ),
  // Reviewer identities (keyed slugs and/or `@username`) marked non-blocking —
  // emitted with slashdo's `~opt` suffix. Normalized so a hand-crafted request
  // can't smuggle junk in. Absent → undefined (not `[]`).
  optionalReviewers: z.preprocess(
    v => Array.isArray(v) ? normalizeOptionalReviewers(v) : undefined,
    z.array(z.string()).optional()
  ),
  // Per-reviewer iteration caps (slashdo `~max=<n>`), keyed by the emitted
  // `--review-with` token. Normalized so a hand-crafted request can't smuggle in
  // an unbounded or non-integer budget. Absent → undefined (not `{}`); an entry
  // with no usable cap is dropped rather than coerced to `0` (which slashdo reads
  // as "loop until clean").
  reviewerMaxRounds: z.preprocess(
    v => normalizeReviewerMaxRounds(v),
    z.record(z.number().int().min(0).max(MAX_REVIEWER_MAX_ROUNDS)).optional()
  ),
  // Per-reviewer model pins, keyed by the emitted `--review-with` token — the
  // model id ONE reviewer runs with (emitted as slashdo's `[<model>]`, or threaded
  // into the follow-up prompt as `<reviewer> --model <id>`). Normalized so a
  // hand-crafted request can't pin a model on a reviewer that takes none, or
  // persist a blank id. Absent → undefined (not `{}`).
  reviewerModels: z.preprocess(
    v => normalizeReviewerModels(v),
    z.record(z.string().min(1).max(MAX_REVIEWER_MODEL_LENGTH)).optional()
  ),
  // Per-reviewer reasoning-effort pins, keyed by the emitted `--review-with`
  // token — how hard ONE reviewer thinks (`codex -c model_reasoning_effort=high`,
  // `claude --effort high`, or a local reviewer's `reasoning_effort` body field).
  // Normalized so a hand-crafted request can't pin an effort on a reviewer that
  // takes none. Catalog-dependent tiers are preserved here and validated with
  // their model at execution. Absent → undefined (not `{}`).
  reviewerEfforts: z.preprocess(
    v => normalizeStoredReviewerEfforts(v),
    z.record(z.enum(EFFORT_LEVELS)).optional()
  ),
  // Bundled slashdo workflow this task runs (#3089) — the BARE command name,
  // never a rendered `/do:x` string (see slashdoInvocation.js).
  slashdoCommand: slashdoCommandInputSchema,
  // Explicit arguments for the workflow. Absent → the prompt builder falls back
  // to the task description, which is what the task form sends.
  slashdoArgs: slashdoArgsInputSchema,
});

export const updateCosTaskSchema = z.object({
  description: z.string().min(1).optional(),
  priority: taskPriorityInputSchema,
  status: taskStatusInputSchema,
  context: z.string().optional(),
  prompt: z.string().optional(),
  model: z.string().optional(),
  provider: providerRefFieldSchema.optional(),
  effort: effortUpdateSchema,
  executionOptions: executionOptionsSchema.optional(),
  orchestrationMode: orchestrationModeUpdateSchema,
  orchestrationProfile: orchestrationProfileSchema.nullable().optional(),
  temperature: taskTemperatureUpdateSchema,
  thinking: z.boolean().nullable().optional(),
  app: z.string().optional(),
  targetInstanceId: targetInstanceIdUpdateSchema,
  blockedReason: z.string().optional(),
  type: cosTaskTypeSchema.default('user'),
});

// Worker's dispute of a reviewer rejection (#2441). `reason` is the required
// case; `evidence` is optional supporting detail; `reviewer` names which reviewer
// verdict is being disputed (constrained to the known reviewer vocab). Bounds are
// generous but present so a hand-crafted request can't smuggle in an unbounded
// blob that then round-trips the TASKS.md store.
export const challengeTaskSchema = z.object({
  reason: z.string().trim().min(1).max(5000),
  evidence: z.string().trim().max(20_000).optional(),
  reviewer: reviewerSchema.optional(),
});

// Automatic re-check request (#2471). Instead of a human `outcome`, the resolver
// re-runs a local-LLM reviewer against the current diff and derives the verdict
// from its fresh findings (classifyRecheckOutcome in cosChallenge.js). `model` is
// optional — falls back to the Code Review Defaults for the backend. Only the
// in-process local reviewers are supported here; CLI reviewers (claude/codex) are
// re-run by the follow-up agent itself, which then resolves with an explicit
// `outcome`.
export const challengeRecheckSchema = z.object({
  backend: z.string().refine(isToolFreeReviewer),
  model: z.string().trim().min(1).optional(),
  diff: z.string().min(1).max(500_000),
});

// Resolution of a parked challenge (#2441, #2471). Either the caller supplies an
// explicit `outcome` (manual verdict) OR a `recheck` object (auto re-run a
// reviewer and derive the verdict) — exactly one, never both. `outcome` mirrors
// CHALLENGE_OUTCOMES in server/services/cos/cosChallenge.js (source of truth; a parity
// test keeps them in lockstep). `upheld` overturns the rejection (task → pending);
// `escalated` surfaces the unresolved dispute to the user (task → blocked +
// arbitration task).
export const resolveChallengeSchema = z.object({
  outcome: z.enum(['upheld', 'escalated']).optional(),
  recheck: challengeRecheckSchema.optional(),
  note: z.string().trim().max(5000).optional(),
  resolvedBy: z.string().trim().max(200).optional(),
}).refine(
  (v) => (v.outcome != null) !== (v.recheck != null),
  { message: 'Provide exactly one of `outcome` or `recheck`.', path: ['outcome'] },
);

// =============================================================================
// LOOP SCHEMAS
// =============================================================================

export const createLoopSchema = z.object({
  prompt: z.string().refine(value => value.trim().length > 0, 'Prompt is required'),
  interval: z.union([z.string().min(1), z.number().positive()])
    .refine(isValidLoopInterval, `Interval must be between ${MIN_INTERVAL_MS / 1000} seconds and ${Math.floor(MAX_INTERVAL_MS / 86_400_000)} days`),
  name: z.string().optional(),
  cwd: z.string().optional(),
  providerId: z.preprocess(v => v === '' ? undefined : v, z.string().optional()),
  timeout: z.number().positive().max(60 * 60_000, 'Timeout must be at most 60 minutes').optional(),
  runImmediately: z.boolean().optional(),
});

export const updateLoopSchema = createLoopSchema.omit({ runImmediately: true }).extend({
  cwd: createLoopSchema.shape.cwd.nullable(),
  providerId: createLoopSchema.shape.providerId.nullable(),
  timeout: createLoopSchema.shape.timeout.nullable(),
}).partial();

// POST /api/cos/tasks/slashdo — a `/do:*` button click from an app's Agent
// Operations panel. The run-settings fields are PICKED from createCosTaskSchema
// rather than restated, so the drawer's provider/model/effort/simplify/reviewer
// knobs stay in lockstep with the Add Task form's (one vocabulary, one set of
// preprocessors). `command` is only shape-checked here — the route owns the
// allowed-command map and its 400 message. The remaining fields are `/do:next`
// specific: `target` pins the run to ONE work item (empty ⇒ the agent picks),
// `issueContext` carries title/body already fetched by the app Issues tab, and
// `issueAuthorFilter` overrides the app's configured claim-work gate. The
// optional `overrideContext` is user guidance appended to the selected claim
// prompt, rather than the queue's one-line human note.
export const slashdoTaskSchema = createCosTaskSchema
  .pick({
    model: true, provider: true, effort: true, simplify: true,
    reviewers: true, usernames: true, optionalReviewers: true, reviewerMaxRounds: true,
    reviewerModels: true, reviewerEfforts: true, issueTarget: true, prCompletion: true
  })
  .extend({
    command: z.string().min(1),
    app: z.string().min(1),
    target: z.preprocess(emptyToUndefined, z.string().trim().max(80).optional()),
    // Content already fetched by the managed-app Issues tab for a manually
    // targeted forge claim. `buildClaimWorkTask` embeds it in the agent prompt;
    // scheduled/self-claim flows omit it and continue to read live issue state.
    issueContext: prefetchedIssueContextSchema.optional(),
    overrideContext: claimOverrideContextSchema,
    issueAuthorFilter: z.enum(ISSUE_AUTHOR_FILTERS).optional(),
    // `/do:depfree`-only: the removal bar, forwarded as the command's
    // `--heavy` / `--extreme` flag (the default bar sends no flag).
    depfreeMode: z.enum(DEPFREE_MODES).optional(),
  });

// The Pull Requests tab's "Run with" picker (mirrors the Issues tab's same
// picker). PICKED from createCosTaskSchema so the provider/model/effort
// vocabulary and its preprocessors stay identical to every other manual dispatch
// surface. Every field is optional — an untouched picker resolves the install's
// active provider, same as the bare button always did.
//
// This is the WHOLE body of `POST …/pull-requests/:number/review`, and
// deliberately so: that route queues a `pr-reviewer` run, whose reviewers come
// from that scheduled task's own stages, so review settings sent there would be
// a request the server accepts and nothing applies.
export const pullRequestProviderOverrideSchema = createCosTaskSchema
  .pick({ model: true, provider: true, effort: true });

// …and the body of `/resolve` and `/do-review`, the two actions PortOS composes
// itself: the same provider pin plus this run's review settings.
//
// `reviewMode` is the one field with no counterpart on the task schema: it is a
// property of how THIS action composes its review, not of the queued task's own
// settings, and each route translates it into that route's own vocabulary (a
// self-review marker on the follow-up for `/resolve`, `--review-with none` for
// `/do-review`). The reviewer fields beside it are the ordinary per-run override,
// resolved over the install's Code Review Defaults.
export const pullRequestRunSettingsSchema = pullRequestProviderOverrideSchema
  .extend(createCosTaskSchema
    .pick({
      reviewers: true, usernames: true, optionalReviewers: true,
      reviewerMaxRounds: true, reviewerModels: true, reviewerEfforts: true,
    })
    .shape)
  .extend({
    reviewMode: z.enum(PR_REVIEW_MODE_VALUES).optional(),
  });

// POST /api/cos/agents/:id/resume — the resume dialog's edits for a paused
// agent's next run. PICKED from createCosTaskSchema for the same reason
// slashdoTaskSchema is: one vocabulary and one set of preprocessors for the
// provider/model/effort knobs, whichever form supplied them. Every field is
// optional — the resume requeues the paused agent's OWN task, so an untouched
// dialog is a valid "resume exactly as it was". `description` only matters on
// the fallback path where the paused task is gone and a fresh one is queued.
export const resumeCosAgentSchema = createCosTaskSchema
  .pick({ description: true, context: true, model: true, provider: true, effort: true, executionOptions: true, app: true, screenshots: true })
  .partial();

// A relaunch is a resume aimed at a RUNNING agent: the point is swapping the
// provider/model/effort out from under a stalled run (a CLI parked on a usage
// limit), so it takes no `description` — the task it requeues is the one the
// agent is already working. `reason` is the pause note recorded against it.
// Derived from the resume schema, not re-picked from the task schema, so a field
// added to one resume door reaches the other instead of silently diverging.
export const relaunchCosAgentSchema = resumeCosAgentSchema
  .omit({ description: true, screenshots: true })
  .extend({ reason: z.string().trim().max(500).optional() });

export const enhanceTaskSchema = z.object({
  description: z.string().min(1),
  context: z.string().optional(),
});

// One-off "implement THIS JIRA ticket" task (the per-card play button on the
// app overview's sprint board). `ticketKey` is a JIRA key like `PROJ-1234`.
export const jiraTicketTaskSchema = z.object({
  app: z.string().min(1),
  ticketKey: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9]*-\d+$/, 'Invalid JIRA ticket key'),
});

export const cosTaskListQuerySchema = paginationQuerySchema.extend({
  view: z.enum(['queue', 'completed', 'full']).optional(),
  source: z.enum(['user', 'internal']).default('user'),
  selected: z.string().max(512).optional(),
  cursor: z.string().max(512).optional(),
});

export const cosTaskCompletedQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) });

export const cosCachedHealthQuerySchema = z.object({ cachedHealth: z.literal('1').optional() });

export const cosBriefingDateParamsSchema = z.object({
  date: calendarDateSchema
});

// A briefing is prose the Daily Briefing agent writes once a day; 200k chars is far above any real one.
export const COS_BRIEFING_CONTENT_MAX_CHARS = 200_000;
export const cosBriefingBodySchema = z.object({
  content: z.string().trim().min(1).max(COS_BRIEFING_CONTENT_MAX_CHARS)
});

// `since` is the client's last-visit marker (ISO-8601). Optional and tolerant:
// `getWhileAwayActivity` already clamps an absent/garbage/future marker to a
// 24h fallback, so a malformed value preprocesses to `undefined` (let the
// service apply its fallback) rather than 400-ing the dashboard card into a
// blank state. A valid datetime string passes through unchanged.
export const whileAwayQuerySchema = z.object({
  since: z.preprocess(
    (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : undefined),
    z.string().optional()
  )
});

