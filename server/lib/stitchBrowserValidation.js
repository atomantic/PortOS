/** Strict machine-local Stitch browser loop configuration and persisted outcome schemas. */
import { z } from './schema/index.js';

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
  history: z.array(outcomeSchema).max(24),
}).strict();
export const stitchBrowserStoreSchema = z.object({
  version: z.literal(1),
  entries: z.array(stitchBrowserEntrySchema),
}).strict();
