/** Closed contracts for continuity entities, shot bindings and ledger reads. */

import { z } from './schema/index.js';

const recordId = z.string().min(1).max(120).regex(/^[^\u0000-\u001f\u007f/\\]+$/);
export const continuityProjectKind = z.enum(['creative-director', 'music-video', 'film']);
const scopeKind = z.enum([...continuityProjectKind.options, 'universe']);
export const continuityScopeSchema = z.object({ kind: scopeKind, id: recordId }).strict();
// A Film shot belongs to one saved draft version of the work; absent means the active draft.
// Other kinds have no versions and refuse a draftId.
export const continuityShotSchema = z.object({
  kind: continuityProjectKind,
  id: recordId,
  draftId: recordId.optional(),
  shotId: recordId,
}).strict();
export const continuityDraftQuerySchema = z.object({ draftId: recordId.optional() }).strict();
export const continuityLedgerQuerySchema = continuityDraftQuerySchema.extend({ shotId: recordId.optional() });
export const continuityEntityParamsSchema = continuityScopeSchema.extend({ entityId: z.string().uuid() });
export const continuityBindingParamsSchema = continuityShotSchema.extend({ entityId: z.string().uuid() });

const referenceImage = z.string().max(200).regex(/^(?!.*\.\.)[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:png|jpe?g|webp)$/i);
const invariant = z.object({ id: z.string().uuid(), text: z.string().trim().min(1).max(500) }).strict();
const invariants = z.array(invariant).max(12).refine(
  rows => new Set(rows.map(row => row.id)).size === rows.length,
  'Invariant IDs must be distinct',
);
// `anatomical` is the subject's own left or right, which a reverse angle never flips;
// `screen` is a side of the frame.
const side = z.object({ frame: z.enum(['anatomical', 'screen']), value: z.enum(['left', 'right']) }).strict();
const detailFields = {
  description: z.string().trim().min(1).max(2000),
  dimensions: z.string().trim().max(100),
  negatives: invariants,
  referenceImages: z.array(referenceImage).max(4),
};
// Records saved before `side` existed read as having none.
const details = z.object({ ...detailFields, side: side.nullable().default(null) }).strict();
// An override names only what it changes, so an absent side inherits the entity's.
const overrideDetails = z.object({ ...detailFields, side: side.nullable() }).strict().partial();

export const continuityEntityInputSchema = details.extend({
  name: z.string().trim().min(1).max(120),
  type: z.enum(['prop', 'rig_or_wardrobe', 'spatial_lock', 'state_transition']),
  // A suggestion is kept beside the accepted facts and is never sent to a model or an audit.
  status: z.enum(['accepted', 'suggested']).default('accepted'),
});
export const continuityEntitySchema = continuityEntityInputSchema.extend({ id: z.string().uuid(), scope: continuityScopeSchema });

export const continuityBindingInputSchema = z.object({
  muted: z.boolean(),
  override: overrideDetails.nullable(),
  range: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('shot') }).strict(),
    z.object({ kind: z.literal('through'), shotId: recordId }).strict(),
    z.object({ kind: z.literal('onward') }).strict(),
  ]),
  fromSeconds: z.number().min(0).max(86400).nullable(),
}).strict();

export const continuityBindingSchema = continuityBindingInputSchema.extend({ shotId: recordId, entityId: z.string().uuid() });
export const continuityRangeIssueSchema = z.object({
  entityId: z.string().uuid(),
  shotId: recordId,
  endShotId: recordId.optional(),
  reason: z.enum(['start-missing', 'end-missing', 'end-before-start']),
}).strict();
// Advisory only: every binding named here still applies, and nothing is blocked by it.
export const continuityCoverageGapSchema = z.object({
  entityId: z.string().uuid(),
  shotId: recordId,
  endShotId: recordId,
  missingShotIds: z.array(recordId).min(1),
}).strict();
export const continuityLedgerSchema = z.object({
  entities: z.array(continuityEntitySchema),
  bindings: z.array(continuityBindingSchema),
  shotIds: z.array(recordId),
  // Each shot's scene heading, in `shotIds` order. Null for a shot that cannot be placed in a scene.
  shotScenes: z.array(z.string().nullable()),
  universeId: recordId.nullable(),
  draftId: recordId.nullable(),
  rangeIssues: z.array(continuityRangeIssueSchema),
  coverageGaps: z.array(continuityCoverageGapSchema),
}).strict();

export const continuityAuditSettingsSchema = z.object({
  providerId: recordId,
  model: z.string().trim().min(1).max(200),
  usePreviousFrame: z.boolean(),
}).strict();

export const continuityAuditFindingSchema = z.object({
  invariantId: z.string().uuid(),
  severity: z.enum(['warn', 'fail']),
  note: z.string().trim().min(1).max(1000),
  region: z.object({
    x: z.number().min(0).max(1), y: z.number().min(0).max(1),
    width: z.number().positive().max(1), height: z.number().positive().max(1),
  }).strict().refine(region => region.x + region.width <= 1 && region.y + region.height <= 1).nullable(),
}).strict();

export const continuityFrameVerdictSchema = z.object({
  findings: z.array(continuityAuditFindingSchema).max(32),
}).strict();

export const continuityReportSchema = z.object({
  jobId: z.string().uuid(),
  assetId: recordId,
  status: z.enum(['pass', 'warn', 'fail']),
  auditedAt: z.string().datetime(),
  frames: z.array(z.object({
    filename: z.string().regex(/^[a-f0-9-]{36}-f[1-5]\.jpg$/),
    atSeconds: z.number().nonnegative(),
    findings: z.array(continuityAuditFindingSchema.extend({ invariant: z.string().max(2200) })).max(32),
  }).strict()).max(5),
  error: z.string().max(500).optional(),
  // The facts audited (see continuityFactsHash) and, for Film, the draft version the clip was made for.
  factsHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  draftId: recordId.optional(),
}).strict();

export const continuityAssetParamsSchema = z.object({ assetId: recordId }).strict();
export const continuityReportFrameParamsSchema = z.object({
  jobId: z.string().uuid(),
  filename: z.string().regex(/^[a-f0-9-]{36}-f[1-5]\.jpg$/),
}).strict();

export const continuityAuditSettingsUpdateSchema = z.object({ settings: continuityAuditSettingsSchema.nullable() }).strict();
