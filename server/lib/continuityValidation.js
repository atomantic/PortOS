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

const referenceImage = z.string().max(200).regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:png|jpe?g|webp)$/i);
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
