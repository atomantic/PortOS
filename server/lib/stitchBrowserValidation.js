/** Strict machine-local Stitch browser loop configuration and persisted outcome schemas. */
import { z } from './schema/index.js';
import { DEFAULT_STITCH_EVALUATION_POLICY, STITCH_EVALUATION_MAX_INSIGHTS, stitchEvaluationPolicySchema } from './stitchEvaluationPolicy.js';

const safeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const repoSlug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
const repository = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
const timestamp = z.string().refine(value => Number.isFinite(Date.parse(value)), 'Invalid timestamp');
const nativeMode = z.enum(['CREATE_SUGGESTIONS', 'CREATE_ASSETS', 'SUBMIT_ASSETS']);
export const stitchBrowserAppSchema = z.object({ appId: safeId }).strict();
export const stitchBrowserWorkspaceSchema = z.object({ appId: safeId, workspaceId: safeId }).strict();
export const stitchBrowserTargetSchema = z.object({ appId: safeId, loopId: safeId }).strict();
export const stitchBrowserConfigSchema = z.object({
  workspaceId: safeId,
  workspaceSlug: safeId,
  browserRepoSlug: repoSlug.optional(),
  loopName: z.string().trim().min(1).max(160),
  enabled: z.boolean().default(false),
  dryRun: z.boolean().default(true),
  intervalMinutes: z.number().int().min(60).max(1440).default(120),
}).strict();
export const stitchBrowserSwitchModeSchema = z.object({
  workspaceId: safeId,
  loopName: z.string().trim().min(1).max(160),
  expectedMode: z.enum(['CREATE_ASSETS', 'SUBMIT_ASSETS']),
  expectedUpdatedAt: timestamp,
  confirmed: z.literal(true),
}).strict();
export const stitchBrowserRunSchema = z.object({ dryRun: z.boolean().default(true) }).strict();
const evaluationBindingSchema = z.object({ workspaceId: safeId, workspaceSlug: safeId, browserRepoSlug: repoSlug }).strict();
export const stitchEvaluationConfigSchema = z.object({
  mode: z.enum(['direct', 'evaluate']),
  policy: stitchEvaluationPolicySchema.optional(),
  dryRun: z.boolean().default(true),
  bindings: z.array(evaluationBindingSchema).max(32).default([]),
}).strict();
const evaluationDecisionSchema = z.object({
  workspaceId: safeId, insightId: safeId, assessmentId: safeId.nullable(),
  rationale: z.string().max(1000), loopId: safeId.optional(), recommendedAssessmentId: safeId.optional(), recommendedTitle: z.string().max(500).optional(), recommendedRisk: z.string().max(40).optional(), chosenRisk: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional(), chosenRank: z.number().int().min(1).max(26).optional(), selection: z.enum(['default', 'alternative', 'skip', 'held']).optional(), loopName: z.string().max(160).optional(),
  insightTitle: z.string().max(500).optional(), solutionTitle: z.string().max(500).optional(),
  outcome: z.enum(['skipped', 'selected', 'dry-run', 'started', 'held', 'uncertain']).optional(),
  deliveryReason: z.string().max(300).optional(),
}).strict();
const evaluationResultSchema = z.object({ at: timestamp, policy: stitchEvaluationPolicySchema.optional(), outcome: z.enum(['held', 'error', 'invalid', 'running', 'dry-run', 'completed', 'uncertain']), message: z.string().max(300) }).strict();
const evaluationAppSchema = z.object({
  appId: safeId, repository, mode: z.enum(['direct', 'evaluate']), dryRun: z.boolean(), policy: stitchEvaluationPolicySchema.default(DEFAULT_STITCH_EVALUATION_POLICY),
  ownerInstanceId: safeId, revision: z.number().int().min(1),
  bindings: z.array(z.object({ workspaceId: safeId, workspaceSlug: safeId, repoSlug }).strict()).max(32),
  lastResult: evaluationResultSchema.nullable(),
  lastDecisions: z.array(evaluationDecisionSchema).max(STITCH_EVALUATION_MAX_INSIGHTS),
  reports: z.array(evaluationResultSchema.extend({ id: safeId, decisions: z.array(evaluationDecisionSchema).max(STITCH_EVALUATION_MAX_INSIGHTS) })).max(10).default([]),
  rateLimitUntil: timestamp.optional(),
}).strict();
const outcomeSchema = z.object({
  at: timestamp,
  outcome: z.enum(['dry-run', 'started', 'held', 'error', 'uncertain', 'no-candidate']),
  message: z.string().max(300),
  itemId: safeId.optional(),
}).strict();
const attemptSchema = z.object({
  at: timestamp,
  itemId: safeId,
  insightId: safeId,
  state: z.enum(['pending', 'confirmed']),
}).strict();
export const stitchBrowserEntrySchema = stitchBrowserConfigSchema.omit({ browserRepoSlug: true }).extend({
  appId: safeId,
  loopId: safeId,
  revision: z.number().int().min(1),
  ownerInstanceId: safeId,
  repoSlug,
  repository,
  nativeMode: nativeMode.nullable(),
  lastAttemptAt: timestamp.nullable(),
  // A provider rate-limit holds all automatic checks on this install, even after restart.
  rateLimitUntil: timestamp.optional(),
  lastResult: outcomeSchema.nullable(),
  lastStart: attemptSchema.nullable(),
  startedIds: z.array(safeId),
  // Assessment IDs retain direct-mode history; insight IDs prevent selecting
  // another alternative after a Start in either execution mode.
  startedInsightIds: z.array(safeId).optional(),
  history: z.array(outcomeSchema).max(24),
}).strict();
export const stitchBrowserReceiptSchema = stitchBrowserEntrySchema.omit({
  enabled: true,
  dryRun: true,
  intervalMinutes: true,
}).extend({
  removedAt: timestamp,
}).strict();
export const stitchBrowserStoreSchema = z.object({
  version: z.literal(1),
  entries: z.array(stitchBrowserEntrySchema),
  evaluationApps: z.array(evaluationAppSchema).default([]),
  receipts: z.array(stitchBrowserReceiptSchema).default([]),
}).strict();
