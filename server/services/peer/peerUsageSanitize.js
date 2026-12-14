/** Normalize bounded peer usage entries and their legacy receipt projections. */

import { isPlainObject, POLLUTING_KEYS } from '../../lib/objects.js';
import { parseTsMs } from '../../lib/lwwTimestamp.js';
import { canonicalSnapshotChecksum } from '../../lib/snapshotChecksum.js';
import { USAGE_COUNT_FIELDS } from '../../lib/usageFields.js';
import { PROVIDER_FAMILY_IDS } from '../../lib/provider/providerFamilies.js';
import { sanitizeQuotaCards } from '../../lib/fleetQuotas.js';
import { isNonBlankStr } from '../../lib/textUtils.js';
import { sanitizeTranscriptDays } from '../claudeCodeTranscriptUsage.js';
import { sanitizeImageReceipts } from '../../lib/usageReceiptSegments.js';

export const MAX_IMAGE_RECEIPTS = 10000;

// Structural bounds on ONE peer-supplied digest. The wire shape is fixed and
// shallow (day → provider → model), so it is normalized field-by-field rather
// than stored as it arrived: `canonicalStringify` (used for this category's
// checksum) is a recursive JS function with a far smaller depth budget than
// native JSON.stringify, so a digest nested deeply enough to pass `atomicWrite`
// but blow that recursion would 500 the snapshot endpoint for every peer,
// permanently and across restarts. The caps also stop one peer from growing
// `peer-usage.json` without bound inside its single slot.
const MAX_DAY_BUCKETS = 800;
const MAX_MONTH_BUCKETS = 400;
const MAX_PROVIDERS_PER_BUCKET = 100;
const MAX_MODELS_PER_PROVIDER = 400;

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_RE = /^\d{4}-\d{2}$/;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v, max) => (isNonBlankStr(v) ? v.slice(0, max) : null);

// The media units, long-context subsets and speed subsets are priced at read
// time (usageReport.js countFields / usageFields.js USAGE_COUNT_FIELDS), so a
// peer's digest has to carry them or its Grok/Antigravity images, video seconds,
// 200k-context premium and Fast premium vanish from the fleet report. Older peers ignore unknown keys.
const COUNT_FIELDS = Object.freeze(['sessions', 'tokens', ...USAGE_COUNT_FIELDS]);

function takeCounts(source, target) {
  for (const field of COUNT_FIELDS) {
    if (typeof source?.[field] === 'number') target[field] = num(source[field]);
  }
  return target;
}

function sanitizeModelBucket(raw) {
  const out = takeCounts(raw, {});
  const source = str(raw?.source, 20);
  if (source) out.source = source;
  return out;
}

function sanitizeProviderBucket(raw) {
  const out = takeCounts(raw, {});
  const name = str(raw?.name, 120);
  if (name) out.name = name;
  const source = str(raw?.source, 20);
  if (source) out.source = source;
  if (isPlainObject(raw?.byModel)) {
    out.byModel = {};
    for (const [model, mRaw] of Object.entries(raw.byModel).slice(0, MAX_MODELS_PER_PROVIDER)) {
      if (!isNonBlankStr(model) || POLLUTING_KEYS.has(model)) continue;
      const trimmedModel = model.slice(0, 200);
      if (POLLUTING_KEYS.has(trimmedModel)) continue;
      out.byModel[trimmedModel] = sanitizeModelBucket(mRaw);
    }
  }
  return out;
}

function sanitizeActivityBucket(raw) {
  const out = takeCounts(raw, {});
  if (Array.isArray(raw?.hourlyActivity) && raw.hourlyActivity.length === 24) {
    out.hourlyActivity = raw.hourlyActivity.map((value) => Number.isSafeInteger(value) && value >= 0 ? value : 0);
  }
  if (isPlainObject(raw?.byProvider)) {
    out.byProvider = {};
    for (const [pid, pRaw] of Object.entries(raw.byProvider).slice(0, MAX_PROVIDERS_PER_BUCKET)) {
      if (!isNonBlankStr(pid) || POLLUTING_KEYS.has(pid)) continue;
      const trimmedPid = pid.slice(0, 200);
      if (POLLUTING_KEYS.has(trimmedPid)) continue;
      out.byProvider[trimmedPid] = sanitizeProviderBucket(pRaw);
    }
  }
  return out;
}

function sanitizeActivityMap(raw, keyRe, limit) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [key, bucket] of Object.entries(raw).slice(0, limit)) {
    if (!keyRe.test(key) || POLLUTING_KEYS.has(key)) continue;
    out[key] = sanitizeActivityBucket(bucket);
  }
  return out;
}

/**
 * Rebuild a peer's digest to the known wire shape, dropping anything else. Depth
 * is therefore fixed by construction — see the bounds above for why that
 * matters more than it looks.
 */
function sanitizeDigest(raw) {
  const hourly = Array.isArray(raw?.hourlyActivity) ? raw.hourlyActivity : [];
  return {
    totalSessions: num(raw?.totalSessions),
    totalMessages: num(raw?.totalMessages),
    totalToolCalls: num(raw?.totalToolCalls),
    totalTokens: { input: num(raw?.totalTokens?.input), output: num(raw?.totalTokens?.output) },
    dailyActivity: sanitizeActivityMap(raw?.dailyActivity, DAY_KEY_RE, MAX_DAY_BUCKETS),
    monthlyActivity: sanitizeActivityMap(raw?.monthlyActivity, MONTH_KEY_RE, MAX_MONTH_BUCKETS),
    hourlyActivity: Array.from({ length: 24 }, (_, i) => num(hourly[i])),
    earliestActivityDay: str(raw?.earliestActivityDay, 10),
    lastUpdated: str(raw?.lastUpdated, 40),
  };
}

/**
 * A peer's Claude Code per-day, per-model token history, or null when it sent
 * none (or an unorderable one). Rebuilt to the fixed day → model → counts shape.
 */
function sanitizeClaudeCode(raw) {
  if (!isPlainObject(raw) || !isPlainObject(raw.days) || parseTsMs(raw.updatedAt) === null) return null;
  const days = sanitizeTranscriptDays(raw.days);
  return { updatedAt: raw.updatedAt, days };
}

// Only a provider's accounting classification crosses the wire. Commands,
// endpoints, environment variables and credentials never leave this instance.
export function sanitizeProviderClasses(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const [id, value] of Object.entries(raw).slice(0, MAX_PROVIDERS_PER_BUCKET)) {
    if (!isNonBlankStr(id) || POLLUTING_KEYS.has(id) || !isPlainObject(value) || typeof value.free !== 'boolean') continue;
    if (value.family !== null && !PROVIDER_FAMILY_IDS.includes(value.family)) continue;
    out[id.slice(0, 200)] = { free: value.free, family: value.family };
  }
  return out;
}

// Keep the original full-slot contract for peers without segment support.
const legacyMemo = new WeakMap();
export function legacyReceiptProjection(projection) {
  if (!Array.isArray(projection?.receipts)) return {};
  if (legacyMemo.has(projection)) return legacyMemo.get(projection);
  const imageReceipts = projection.receipts.length <= MAX_IMAGE_RECEIPTS ? projection : {
    complete: false,
    receipts: projection.receipts.toSorted((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id))
      .slice(0, MAX_IMAGE_RECEIPTS),
  };
  const result = { imageReceipts, imageReceiptsFingerprint: canonicalSnapshotChecksum(imageReceipts) };
  legacyMemo.set(projection, result);
  return result;
}

export function sanitizeBlocks(raw) {
  if (!Array.isArray(raw)) return null;
  const selected = raw.slice(-200);
  const events = selected.flatMap((block) => {
    const providerId = str(block?.providerId, 200);
    if (!providerId || !Number.isSafeInteger(block?.at) || block.at < 0 || block.at > 8640000000000000) return [];
    return [{ providerId, model: str(block.model, 200), at: block.at }];
  });
  return events.length === selected.length ? events : null;
}

/**
 * Coerce one wire entry into a stored entry, or null when it can't be trusted.
 * Pins identity (the entry must belong to the map key it arrived under),
 * orderability (a parseable stamp), and shape (`sanitizeDigest`).
 */
export function sanitizeEntry(entry, expectedId, held, verifiedProjection) {
  if (!isPlainObject(entry) || !isPlainObject(entry.usage)) return null;
  // A digest may omit its own id (the key is authoritative), but it may never
  // claim a DIFFERENT one — that would let a peer smuggle a digest in under our
  // id, or overwrite a third instance's slot.
  if (isNonBlankStr(entry.instanceId) && entry.instanceId !== expectedId) return null;
  if (parseTsMs(entry.capturedAt) === null) return null;
  // Full snapshots (including older peers) are normalized before fingerprinting.
  // A negotiated omission reuses only the local projection verified under the write lock.
  const imageReceipts = verifiedProjection ?? held?.imageReceipts ?? sanitizeImageReceipts(entry.imageReceipts, MAX_IMAGE_RECEIPTS);
  const imageReceiptProjection = verifiedProjection ? entry.imageReceiptProjection : held?.imageReceiptProjection;
  const { imageReceiptsFingerprint } = legacyReceiptProjection(imageReceipts);
  return {
    instanceId: expectedId,
    name: isNonBlankStr(entry.name) ? entry.name.slice(0, 120) : expectedId,
    capturedAt: entry.capturedAt,
    usage: sanitizeDigest(entry.usage),
    // Optional: a peer running an older build publishes no quota readings, and
    // the fleet quota view simply has one fewer contributor.
    quotas: sanitizeQuotaCards(entry.quotas),
    quotaReported: entry.quotaReported === true,
    // Optional and additive, like `quotas`: a peer on an older build publishes
    // no Claude Code token history and simply contributes nothing to that report.
    claudeCode: sanitizeClaudeCode(entry.claudeCode),
    providerClasses: sanitizeProviderClasses(entry.providerClasses),
    imageReceipts,
    ...(imageReceiptsFingerprint && { imageReceiptsFingerprint }),
    ...(imageReceiptProjection && { imageReceiptProjection }),
    blockEvents: sanitizeBlocks(entry.blockEvents),
  };
}
