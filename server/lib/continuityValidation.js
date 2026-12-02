/** Closed contracts for continuity entities, shot bindings and ledger reads. */

import { z } from './schema/index.js';

const recordId = z.string().min(1).max(120).regex(/^[^\u0000-\u001f\u007f/\\]+$/);
export const continuityProjectKind = z.enum(['creative-director', 'music-video']);
const scopeKind = z.enum([...continuityProjectKind.options, 'universe']);
export const continuityScopeSchema = z.object({ kind: scopeKind, id: recordId }).strict();
export const continuityShotSchema = z.object({
  kind: continuityProjectKind,
  id: recordId,
  shotId: recordId,
}).strict();
export const continuityLedgerQuerySchema = z.object({ shotId: recordId.optional() }).strict();
export const continuityEntityParamsSchema = continuityScopeSchema.extend({ entityId: z.string().uuid() });
export const continuityBindingParamsSchema = continuityShotSchema.extend({ entityId: z.string().uuid() });

const referenceImage = z.string().max(200).regex(/^(?!.*\.\.)[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:png|jpe?g|webp)$/i);
const invariant = z.object({ id: z.string().uuid(), text: z.string().trim().min(1).max(500) }).strict();
const invariants = z.array(invariant).max(12).refine(
  rows => new Set(rows.map(row => row.id)).size === rows.length,
  'Invariant IDs must be distinct',
);
const details = z.object({
  description: z.string().trim().min(1).max(2000),
  dimensions: z.string().trim().max(100),
  negatives: invariants,
  referenceImages: z.array(referenceImage).max(4),
}).strict();

export const continuityEntityInputSchema = details.extend({
  name: z.string().trim().min(1).max(120),
  type: z.enum(['prop', 'rig_or_wardrobe', 'spatial_lock', 'state_transition']),
});
export const continuityEntitySchema = continuityEntityInputSchema.extend({ id: z.string().uuid(), scope: continuityScopeSchema });

export const continuityBindingInputSchema = z.object({
  muted: z.boolean(),
  override: details.partial().nullable(),
  range: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('shot') }).strict(),
    z.object({ kind: z.literal('through'), shotId: recordId }).strict(),
    z.object({ kind: z.literal('onward') }).strict(),
  ]),
  fromSeconds: z.number().min(0).max(86400).nullable(),
}).strict();

export const continuityBindingSchema = continuityBindingInputSchema.extend({ shotId: recordId, entityId: z.string().uuid() });
export const continuityLedgerSchema = z.object({
  entities: z.array(continuityEntitySchema),
  bindings: z.array(continuityBindingSchema),
  shotIds: z.array(recordId),
  universeId: recordId.nullable(),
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
}).strict();

export const continuityAssetParamsSchema = z.object({ assetId: recordId }).strict();
export const continuityReportFrameParamsSchema = z.object({
  jobId: z.string().uuid(),
  filename: z.string().regex(/^[a-f0-9-]{36}-f[1-5]\.jpg$/),
}).strict();

export const continuityAuditSettingsUpdateSchema = z.object({ settings: continuityAuditSettingsSchema.nullable() }).strict();
