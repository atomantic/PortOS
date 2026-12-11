/** Versioned, bounded image-receipt manifests and segment verification for Usage sync. */

import { createHash } from 'node:crypto';
import { z } from './schema/index.js';

export const RECEIPT_SEGMENT_VERSION = '1';
export const RECEIPT_MANIFEST_BYTES = 768 * 1024;
export const RECEIPT_SEGMENT_BYTES = 48 * 1024;
const MAX_SEGMENTS = 4096;
const MAX_SEGMENT_ROWS = 128;

const receiptId = z.string().length(64).regex(/^[a-f0-9]{64}$/);
const segmentKey = z.string().regex(/^\d{4}-\d{2}-\d{2}:[a-f0-9]{0,64}$/);
export const receiptPartQuerySchema = z.object({
  slot: z.string().min(1).max(128),
  fingerprint: receiptId,
  segment: segmentKey.optional(),
}).strict();

const receiptRow = z.object({
  id: receiptId,
  renderKey: receiptId,
  occurredAt: z.string().refine(value => value.length === 24 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value),
  identitySource: z.enum(['codex-session', 'portos-job']),
  driverTotal: z.number().int().nonnegative().safe().nullable(),
});
const descriptorSchema = z.object({
  key: segmentKey,
  count: z.number().int().min(1).max(MAX_SEGMENT_ROWS),
  digest: receiptId,
});
const receiptManifestSchema = z.object({
  version: z.literal(RECEIPT_SEGMENT_VERSION),
  complete: z.boolean(),
  segments: z.array(descriptorSchema).max(MAX_SEGMENTS),
});
const segmentSchema = z.object({
  fingerprint: receiptId,
  key: segmentKey,
  rows: z.array(receiptRow).max(MAX_SEGMENT_ROWS),
});
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function sanitizeImageReceipts(raw, limit) {
  if (!Array.isArray(raw?.receipts)) return null;
  const receipts = [];
  let complete = raw.complete === true && raw.receipts.length <= limit;
  for (const item of raw.receipts.slice(0, limit)) {
    const parsed = receiptRow.safeParse(item);
    if (parsed.success) receipts.push(parsed.data);
    else complete = false;
  }
  return { complete, receipts };
}

const memo = new WeakMap();
export function receiptSegments(projection) {
  if (!Array.isArray(projection?.receipts)) return null;
  if (memo.has(projection)) return memo.get(projection);
  const days = Map.groupBy(projection.receipts, row => row.occurredAt.slice(0, 10));
  const byKey = new Map();
  // Split only a full range, so appending receipts affects just one leaf (or
  // splits it into subranges). The ordering and ranges depend only on day and ID.
  function add(day, prefix, rows) {
    if (byKey.size >= MAX_SEGMENTS) return false;
    if (rows.length <= MAX_SEGMENT_ROWS) {
      byKey.set(`${day}:${prefix}`, rows.sort((a, b) => a.id.localeCompare(b.id)));
      return true;
    }
    return prefix.length < 64 && [...Map.groupBy(rows, row => row.id[prefix.length])]
      .every(([digit, group]) => add(day, prefix + digit, group));
  }
  if (![...days].every(([day, rows]) => add(day, '', rows))) {
    memo.set(projection, null);
    return null;
  }
  const segments = [...byKey.keys()].sort().map(key => {
    const rows = byKey.get(key);
    return { key, count: rows.length, digest: hash(rows) };
  });
  const manifest = { version: RECEIPT_SEGMENT_VERSION, complete: projection.complete, segments };
  const result = { fingerprint: hash(manifest), manifest, byKey };
  memo.set(projection, result);
  return result;
}

/** A projection becomes eligible for storage only after every descriptor verifies. */
export async function receiveReceiptProjection(fingerprint, previous, fetchPart) {
  if (!receiptId.safeParse(fingerprint).success) return null;
  const held = receiptSegments(previous);
  if (held?.fingerprint === fingerprint) return previous;

  const parsed = receiptManifestSchema.safeParse(await fetchPart());
  if (!parsed.success || hash(parsed.data) !== fingerprint) return null;
  const { complete, segments } = parsed.data;
  const known = new Map(held?.manifest.segments.map(part => [part.key, part.digest]));
  const receipts = [];
  const ids = new Set();
  let previousKey = '';
  for (const { key, count, digest } of segments) {
    // Sorted keys make duplicate and overlapping ranges adjacent.
    if (key <= previousKey || (previousKey && key.startsWith(previousKey))) return null;
    previousKey = key;
    let rows = known.get(key) === digest ? held.byKey.get(key) : null;
    if (!rows) {
      const part = segmentSchema.safeParse(await fetchPart(key));
      if (!part.success || part.data.fingerprint !== fingerprint || part.data.key !== key || hash(part.data.rows) !== digest) return null;
      rows = part.data.rows;
    }
    if (rows.length !== count) return null;
    const [day, prefix] = key.split(':');
    for (const row of rows) {
      if (!row.occurredAt.startsWith(day) || !row.id.startsWith(prefix) || ids.has(row.id)) return null;
      ids.add(row.id);
      receipts.push(row);
    }
  }
  const projection = { complete, receipts };
  // Verify the final projection can itself serve exactly this manifest when forwarded.
  return receiptSegments(projection)?.fingerprint === fingerprint ? projection : null;
}
