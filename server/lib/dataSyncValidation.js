/**
 * Zod schemas for snapshot-based data sync and tombstone sweeps.
 */

import { z } from './schema/index.js';
import { RECEIPT_SEGMENT_VERSION } from './usageReceiptSegments.js';
import { TOMBSTONE_GRACE_MS } from './tombstones.js';
import { HELD_RECEIPT_PAIR, MAX_HELD_QUERY_LENGTH, MAX_MANIFEST_SLOTS } from './syncManifest.js';

// MUST stay in sync with dataSync.getSupportedCategories() — a category
// registered in the service but absent here 400s before its snapshot/checksum
// handler can run (the latent bug #730 hit for `storyBuilder`). Exported so
// dataSync.test.js can assert that parity against the REAL service export in
// both directions, instead of re-typing this list (#5705).
export const syncCategoryParamSchema = z.enum(['goals', 'character', 'digitalTwin', 'meatspace', 'universe', 'pipeline', 'mediaCollections', 'videoHistory', 'storyBuilder', 'usage']);

// Manual sweeps can shorten the grace period. The service still enforces the peer ack horizon.
export const tombstoneSweepBodySchema = z.object({
  graceMs: z.number().int().min(0).max(TOMBSTONE_GRACE_MS).optional(),
}).strict();

// Optional `?forPeer=<instanceId>`: absent, blank, or repeated values drop to undefined
// (full unscoped snapshot/checksum); scalar strings are trimmed and length-capped at 128.
const forPeerQueryField = z.preprocess(
  (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, 128) : undefined),
  z.string().max(128).optional(),
);

// Optional `?slots=<id>,<id>`: comma-separated instance slot ids for manifest-aware pullers.
// Repeated keys, blanks, or empty lists collapse to undefined (full payload); ids are trimmed,
// length-capped at 128, and count-capped at MAX_MANIFEST_SLOTS.
const slotsQueryField = z.preprocess((v) => {
  if (typeof v !== 'string') return undefined;
  const ids = v.split(',')
    .map((id) => id.trim().slice(0, 128))
    .filter((id) => id.length > 0)
    .slice(0, MAX_MANIFEST_SLOTS);
  return ids.length > 0 ? ids : undefined;
}, z.array(z.string().min(1).max(128)).max(MAX_MANIFEST_SLOTS).optional());

export const syncChecksumQuerySchema = z.object({
  forPeer: forPeerQueryField,
});

export const syncSnapshotQuerySchema = z.object({
  forPeer: forPeerQueryField,
  slots: slotsQueryField,
  receiptSegments: z.literal(RECEIPT_SEGMENT_VERSION).optional().catch(undefined),
  held: z.string().max(MAX_HELD_QUERY_LENGTH).transform(value => new Map(
    value.split(',').filter(pair => HELD_RECEIPT_PAIR.test(pair)).map(pair => pair.split(':')),
  )).optional().catch(undefined),
});

// Legacy image libraries enumerated only PNG. A malformed declaration provides
// no implicit absence evidence; explicit filenames remain usable.
export const imageLibraryExtensionsSchema = z.array(z.string().regex(/^\.[a-z0-9]{1,16}$/)).max(64)
  .default(['.png']).catch([]);
