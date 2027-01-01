/**
 * Persist and synchronize federated AI-usage snapshots.
 *
 * PortOS installs are commonly several machines federated as sync peers, and
 * "how much AI did I burn?" is a question about the FLEET, not about whichever
 * box the user happens to have open. This service is the `usage` sync
 * category's store: each instance publishes a digest of its own usage
 * ledger (aggregate counters only — see `buildUsageDigest`) and
 * keeps every peer's digest side by side under `data/peer-usage.json`.
 *
 * Two invariants make that safe to run continuously:
 *
 *  - **Never merged into local usage.** A peer's counters live in their own
 *    per-instance slot. Summing them into the usage ledger would double-count on
 *    the very next round trip (our snapshot would ship the inflated total back)
 *    and would corrupt this machine's own history irreversibly.
 *  - **Idempotent, per-instance LWW.** A digest is replaced whole, keyed by its
 *    origin instanceId and stamped with `capturedAt`. Re-applying the same
 *    snapshot is a no-op, and a node forwards what it knows about third
 *    instances, so a chain (A↔B↔C) converges without A and C ever talking.
 *
 * Storage: `ephemeral-file` — derived, replicated state (each peer's own
 * usage ledger is authoritative), so a lost file self-heals next sync cycle.
 * Federates through the default-on `usage` snapshot category with tombstones
 * keyed on `instanceId`, so a removed peer's digest retires everywhere. Capped at
 * 64 instances (oldest `capturedAt` evicted).
 *
 * Privacy: the digest carries provider ids, model ids, token/session/message
 * counts, day+month buckets and an instance name. No prompts, no transcripts,
 * no record contents, no PII — see
 * `docs/decisions/2026-09-01-federated-usage-metrics.md`.
 */

import { join } from 'node:path';
import { peerLogLabel } from '../instances/peerRecord.js';
import { stat } from 'node:fs/promises';
import { atomicWrite, readJSONFile, dataPath, PATHS } from '../../lib/fileUtils.js';
import { isPlainObject, POLLUTING_KEYS } from '../../lib/objects.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { compareNewerWins, parseTsMs } from '../../lib/lwwTimestamp.js';
import { mergeTombstones, normalizeTombstones, recordTombstone, createTombstoneIndex } from '../../lib/tombstones.js';
import { canonicalSnapshotChecksum } from '../../lib/snapshotChecksum.js';
import { buildUsageDigest, getUsage, USAGE_FILE } from '../usage/usage.js';
import { getChangeToken } from '../changeToken.js';
import { readLocalQuotaCards, PROVIDER_QUOTAS_FILE } from '../provider/providerQuotaShare.js';
import { isNonBlankStr } from '../../lib/textUtils.js';
import { readLocalTranscriptUsage, TRANSCRIPT_USAGE_FILE } from '../claudeCodeTranscriptUsage.js';
import { getAllProviders } from '../provider/providers.js';
import { getProviderBillingClasses } from '../provider/providerBillingClasses.js';
import { nativeUsageSignature, withNativeUsage } from '../nativeUsageHistory.js';
import { readRenderProjectionRows } from '../imageRenderUsage.js';
import { receiptSegments, receiveReceiptProjection, sanitizeImageReceipts } from '../../lib/usageReceiptSegments.js';
import { MAX_IMAGE_RECEIPTS, legacyReceiptProjection, sanitizeBlocks, sanitizeEntry, sanitizeProviderClasses } from './peerUsageSanitize.js';

const PEER_USAGE_FILE = join(PATHS.data, 'peer-usage.json');
const PROVIDERS_FILE = join(PATHS.data, 'providers.json');
const IMAGE_RECEIPTS_DIR = join(PATHS.data, 'image-render-usage');

// Upper bound on stored peer digests. A home federation runs a handful of
// machines; the cap only stops an unbounded file if a peer ever forwards a long
// tail of instance ids that no longer exist. Oldest `capturedAt` is evicted.
const MAX_INSTANCES = 64;

const withLock = createMutex();

/**
 * This machine's federation identity, read from the identity leaf
 * (services/instanceIdentity.js, #6836) rather than services/instances.js —
 * that module still drags the peer socket relay / federated-media consumer /
 * tailscale into dataSync's module-load path, the same reason dataSync defers
 * `sharing/peerSync.js`. Kept as a dynamic import to match that call shape,
 * though the leaf itself would no longer need the deferral.
 */
export async function readSelfIdentity() {
  const { getSelf, UNKNOWN_INSTANCE_ID } = await import('../instanceIdentity.js');
  const self = await getSelf().catch(() => null);
  const instanceId = isNonBlankStr(self?.instanceId) && self.instanceId !== UNKNOWN_INSTANCE_ID
    ? self.instanceId
    : null;
  return { instanceId, name: isNonBlankStr(self?.name) ? self.name : null };
}

const writeStore = (store) => atomicWrite(PEER_USAGE_FILE, JSON.stringify(store));

let storeMemo;
async function readStore() {
  // Retirements are durable tombstones: peers cannot rebuild a deletion that
  // has not propagated yet. Never replace an unreadable store with a new digest.
  const stamp = fileStamp(await optionalStat(PEER_USAGE_FILE));
  if (storeMemo?.stamp !== stamp) {
    const { value, info } = await stableProjection(PEER_USAGE_FILE,
      () => readJSONFile(PEER_USAGE_FILE, null, { strict: true }));
    storeMemo = { stamp: fileStamp(info), raw: value };
  }
  const { raw } = storeMemo;
  return {
    instances: isPlainObject(raw?.instances) ? { ...raw.instances } : {},
    tombstones: normalizeTombstones(raw?.tombstones, 'instanceId'),
    selfVersion: isPlainObject(raw?.selfVersion) ? raw.selfVersion : null,
  };
}

let imageProjectionMemo = null;
async function readImageProjection(directoryStat) {
  const stamp = fileStamp(directoryStat);
  if (imageProjectionMemo?.stamp === stamp) return imageProjectionMemo.projection;
  // Rows come from the derived per-day aggregates; a damaged receipt makes the projection partial.
  const { receipts, complete } = await readRenderProjectionRows({ directory: IMAGE_RECEIPTS_DIR });
  const imageReceipts = sanitizeImageReceipts({ complete, receipts: receipts.map((receipt) => ({
    id: receipt.id, renderKey: receipt.renderKey, occurredAt: receipt.occurredAt, identitySource: receipt.identitySource,
    driverTotal: receipt.driverTokens?.reportedTotal ?? null,
  })) }, Infinity);
  const parts = receiptSegments(imageReceipts);
  const projection = {
    imageReceipts,
    ...(parts ? { imageReceiptProjection: parts.fingerprint }
      : { imageReceiptsFingerprint: legacyReceiptProjection(imageReceipts).imageReceiptsFingerprint }),
  };
  imageProjectionMemo = { stamp, projection };
  return projection;
}

export const readStableImageProjection = () => stableProjection(IMAGE_RECEIPTS_DIR, readImageProjection);

async function listProviderConfigs() {
  const data = await getAllProviders().catch(() => null);
  const providers = Array.isArray(data) ? data : data?.providers;
  return Array.isArray(providers) ? providers : [];
}

async function readProviderClasses() {
  const data = await getAllProviders().catch(() => null);
  const providers = Array.isArray(data) ? data : data?.providers;
  if (!Array.isArray(providers)) return null;
  return sanitizeProviderClasses(await getProviderBillingClasses(providers));
}

// Pair a projection with a stable file generation; a concurrent save must not
// publish old contents under the new generation and then remain stuck there.
const fileStamp = (info) => info ? `${info.ino}:${info.mtimeMs}:${info.size}` : 'missing';
async function optionalStat(path) {
  return stat(path).catch((err) => { if (err.code === 'ENOENT') return null; throw err; });
}
async function stableProjection(path, read) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await optionalStat(path);
    const value = await read(before);
    const after = await optionalStat(path);
    if (fileStamp(before) === fileStamp(after)) return { value, info: after };
  }
  throw new Error('Usage projection changed while reading');
}

// The manifest protocol and older peers compare millisecond timestamps only.
// Persist just the self projection's version in the existing peer store so a
// projection-only update advances the slot even after an upgrade or restart.
async function versionSelfProjection(projection, componentTimes) {
  const fingerprint = canonicalSnapshotChecksum(projection);
  return withLock(async () => {
    const store = await readStore();
    const previous = store.selfVersion;
    if (previous?.instanceId === projection.instanceId && previous.fingerprint === fingerprint && parseTsMs(previous.capturedAt) !== null) return previous.capturedAt;
    const latest = Math.max(Date.now(), parseTsMs(previous?.capturedAt) ?? 0, ...componentTimes.map((time) => parseTsMs(time) ?? 0));
    const capturedAt = new Date(latest + 1).toISOString();
    store.selfVersion = { instanceId: projection.instanceId, fingerprint, capturedAt };
    await writeStore(store);
    return capturedAt;
  });
}

// The self digest is a pure function of (usage counters, today's date) — the
// date because the wire rollup's cutoff moves at midnight. `saveUsage` stamps
// `lastUpdated` on every write, so it doubles as the cache key. Without this
// memo the deep clone + rollup re-ran on every checksum-cache miss AND once per
// probing peer, all producing the identical byte-for-byte digest.
let digestMemo = null;
function selfDigest(usageData) {
  const key = `${getChangeToken('usage')}|${usageData?.lastUpdated ?? ''}|${nativeUsageSignature()}|${new Date().toISOString().slice(0, 10)}`;
  if (digestMemo?.key !== key) digestMemo = { key, digest: buildUsageDigest(usageData) };
  return digestMemo.digest;
}

/**
 * This instance's own live entry, rebuilt from the usage ledger (and the last quota
 * readings) on every read.
 *
 * `capturedAt` is the LWW stamp AND the manifest fingerprint, so it has to move
 * whenever anything in the entry does — a quota refresh that left it pinned to
 * `usage.lastUpdated` would never be pulled by a peer.
 */
const withSelfCapture = createMutex();
async function buildSelfEntry() {
  return withSelfCapture(async () => {
    const { instanceId, name } = await readSelfIdentity();
    if (!instanceId) return null;
    // Peers receive this machine's report as its own Usage page reads it: the
    // provider apps' history in place of the ledger's counts for them.
    const usage = selfDigest(withNativeUsage(getUsage(), await listProviderConfigs()));
    const [{ quotas, capturedAt: quotasAt, reported: quotaReported }, providerResult, imageResult] = await Promise.all([
      readLocalQuotaCards(),
      stableProjection(PROVIDERS_FILE, readProviderClasses).catch(() => ({ value: null, info: null })),
      readStableImageProjection().catch(() => ({ value: null, info: null })),
    ]);
    const { value: providerClasses, info: providerStat } = providerResult;
    const { value: imageProjection, info: imageStat } = imageResult;
    // An unreadable store publishes no history rather than failing every sync read.
    const local = await readLocalTranscriptUsage().catch(() => null);
    // Day zones describe this machine's file. They stay out of the payload: peers read plain day keys.
    const { dayZone: _dayZone, earlierZones: _earlierZones, ...claudeCode } = local?.updatedAt ? local : {};
    // capturedAt is the LWW stamp AND manifest fingerprint: the newest of every
    // component, so a transcript-store refresh alone still gets pulled by peers.
    const blockEvents = sanitizeBlocks(getUsage()?.blockEvents);
    // The memoized receipt fingerprint already covers the full projection, so an
    // unrelated counter update need not hash the entire receipt list again.
    const projection = {
      instanceId, name: name || instanceId, usage, quotas, quotaReported,
      ...(claudeCode.updatedAt && { claudeCode }), ...(providerClasses && { providerClasses }),
      ...(imageProjection && { imageReceiptsFingerprint: imageProjection.imageReceiptProjection ?? imageProjection.imageReceiptsFingerprint }),
      ...(blockEvents && { blockEvents }),
    };
    const capturedAt = await versionSelfProjection(projection, [usage.lastUpdated, quotasAt, claudeCode.updatedAt, providerStat?.mtime?.toISOString(), imageStat?.mtime?.toISOString()]);
    return { ...projection, ...imageProjection, capturedAt };
  });
}

/**
 * Every instance we can report on: the peer digests we hold, plus our own live
 * entry. A stale copy of our slot that came back from a peer never wins.
 */
export async function entriesWithSelf() {
  const [store, self] = await Promise.all([readStore(), buildSelfEntry()]);
  const peers = Object.values(store.instances).filter((e) => isPlainObject(e) && isPlainObject(e.usage));
  const publishable = self && isNonBlankStr(self.capturedAt) ? self : null;
  return {
    self: publishable,
    peers: peers.filter((e) => e.instanceId !== self?.instanceId),
    tombstones: store.tombstones,
  };
}

/** Read peer quota sources without rebuilding or publishing this instance's digest. */
export async function readStoredPeerEntries() {
  const [store, { instanceId: selfId }] = await Promise.all([readStore(), readSelfIdentity()]);
  return Object.values(store.instances).filter((entry) =>
    isPlainObject(entry) && isPlainObject(entry.usage) && entry.instanceId !== selfId);
}

/**
 * The category's version map: `{ <instanceId>: capturedAt }` plus the tombstone
 * list. A few hundred bytes, and the ONLY thing this category's checksum is
 * computed over (see `usageChecksum`).
 */
function manifestOf(self, peers, tombstones) {
  const instances = Object.fromEntries(peers.map((e) => [e.instanceId, e.capturedAt]));
  if (self) instances[self.instanceId] = self.capturedAt;
  return { instances, tombstones };
}

function receiptProjectionsOf(self, peers) {
  return Object.fromEntries([self, ...peers].filter(entry => entry?.imageReceiptProjection)
    .map(entry => [entry.instanceId, entry.imageReceiptProjection]));
}

// Hash the canonical version map, including receipt capability so a forwarder
// can restore older history at the same LWW stamp.
const usageChecksum = (manifest, receiptProjections) => canonicalSnapshotChecksum(
  Object.keys(receiptProjections).length ? { ...manifest, receiptProjections } : manifest,
);

/**
 * dataSync `getManifest` for the `usage` category. Served at
 * `/api/sync/usage/manifest` so a puller can fetch only the slots that moved,
 * and read locally (same function, no arguments) as "what do we already hold?"
 * for that diff.
 */
export async function getUsageManifest({ includeHeld = false } = {}) {
  const { self, peers, tombstones } = await entriesWithSelf();
  const data = manifestOf(self, peers, tombstones);
  const receiptProjections = receiptProjectionsOf(self, peers);
  const manifest = { data, checksum: usageChecksum(data, receiptProjections), receiptProjections };
  if (includeHeld) {
    manifest.held = Object.fromEntries(peers.filter(e => e.imageReceipts && e.imageReceiptsFingerprint
      && (!e.imageReceiptProjection || e.imageReceipts.receipts?.length < MAX_IMAGE_RECEIPTS))
      .map(e => [e.instanceId, e.imageReceiptsFingerprint]));
  }
  return manifest;
}

/**
 * dataSync `getSnapshot` for the `usage` category: our own live digest plus
 * every peer digest we hold, so a third instance reachable only through us
 * still propagates.
 *
 * `slots` (a `Set`/array of instance ids, from `?slots=` on the wire) narrows
 * the payload to the digests a manifest-aware puller actually needs. Absent —
 * an older peer, or any caller that skipped the manifest — serves everything,
 * which the receiver merges idempotently. The checksum is the FULL manifest's
 * either way: it describes the category's state, not the slice we happened to
 * serve, so the two endpoints can never disagree.
 */
export async function getUsageSnapshot({ slots = null, held, receiptSegments: useSegments = false } = {}) {
  const { self, peers, tombstones } = await entriesWithSelf();
  const wanted = slots instanceof Set ? slots : (Array.isArray(slots) && slots.length > 0 ? new Set(slots) : null);
  const keep = (id) => !wanted || wanted.has(id);
  const instances = Object.fromEntries(peers.filter((e) => keep(e.instanceId)).map((e) => [e.instanceId, e]));
  if (self && keep(self.instanceId)) instances[self.instanceId] = self;
  for (const [id, entry] of Object.entries(instances)) {
    const { imageReceipts, imageReceiptProjection, imageReceiptsFingerprint: _legacyFingerprint, ...rest } = entry;
    if (useSegments && imageReceiptProjection) {
      instances[id] = { ...rest, imageReceiptProjection };
      continue;
    }
    const legacy = legacyReceiptProjection(imageReceipts);
    if (wanted?.has(id) && imageReceipts && legacy.imageReceiptsFingerprint === held?.get(id)) {
      instances[id] = { ...rest, imageReceiptsFingerprint: legacy.imageReceiptsFingerprint, imageReceiptsOmitted: true };
    } else {
      instances[id] = { ...rest, ...legacy, ...(!imageReceipts && entry.imageReceipts === null && { imageReceipts: null }) };
    }
  }
  // Tombstones ride EVERY response (slot-scoped included) so a retirement
  // propagates: an add-only merge alone would let any peer that still holds the
  // digest hand it straight back, and a retirement moves no slot's capturedAt.
  return { data: { instances, tombstones }, checksum: usageChecksum(manifestOf(self, peers, tombstones), receiptProjectionsOf(self, peers)) };
}

/** Serve one piece from the current projection, including projections forwarded by this peer. */
export async function getUsageReceiptPart({ slot, fingerprint, segment }) {
  const { instanceId } = await readSelfIdentity();
  const entry = slot === instanceId
    ? (await stableProjection(IMAGE_RECEIPTS_DIR, readImageProjection)).value
    : (await readStore()).instances[slot];
  if (entry?.imageReceiptProjection !== fingerprint) return null;
  const parts = receiptSegments(entry.imageReceipts);
  if (parts?.fingerprint !== fingerprint) return null;
  if (segment === undefined) return parts.manifest;
  const rows = parts.byKey.get(segment);
  return rows ? { fingerprint, key: segment, rows } : null;
}

const canApplyEntry = (rawEntry, previous) => compareNewerWins(rawEntry?.capturedAt, previous?.capturedAt)
  || (rawEntry?.imageReceiptProjection && !previous?.imageReceiptProjection
    && parseTsMs(rawEntry.capturedAt) !== null && parseTsMs(rawEntry.capturedAt) === parseTsMs(previous?.capturedAt));

/**
 * dataSync `applyRemote` for the `usage` category. Per-instance LWW on
 * `capturedAt`; our own slot is skipped outright (we are the authority on our
 * own counters), and nothing is ever summed into the local usage ledger.
 */
export async function applyUsageRemote(remoteData, _source, { fetchReceiptPart } = {}) {
  // A peer still running the retired cutover barrier (#15098) stamps `cutover` on
  // a payload only while it holds a fence or an epoch. Its digests then belong to
  // a cutover this version never joins, so the whole payload is skipped.
  if (isPlainObject(remoteData?.cutover)) return { applied: false, count: 0 };
  const incoming = isPlainObject(remoteData?.instances) ? remoteData.instances : null;
  if (!incoming) return { applied: false, count: 0 };

  const { instanceId: selfId } = await readSelfIdentity();
  // Transfer outside the write lock. The commit checks LWW and retirements again.
  const heldStore = fetchReceiptPart ? await readStore() : null;
  const verified = new Map();
  if (heldStore) {
    const heldTombstoneIndex = createTombstoneIndex(heldStore.tombstones, 'instanceId');
    for (const [key, entry] of Object.entries(incoming)) {
      if (!entry?.imageReceiptProjection || key === selfId || POLLUTING_KEYS.has(key)
        || !canApplyEntry(entry, heldStore.instances[key])
        || heldTombstoneIndex.isTombstoned(key, entry.capturedAt)) continue;
      const projection = await receiveReceiptProjection(entry.imageReceiptProjection, heldStore.instances[key]?.imageReceipts,
        segment => fetchReceiptPart(key, entry.imageReceiptProjection, segment)).catch(() => null);
      if (projection) verified.set(key, projection);
    }
  }

  return withLock(async () => {
    const store = await readStore();
    // Union the deletion list in BOTH directions, so retiring an instance on one
    // machine retires it everywhere instead of being undone by the next peer that
    // still forwards it.
    const { merged, changed: tombstonesChanged } = mergeTombstones(store.tombstones, remoteData?.tombstones, { keyField: 'instanceId' });
    store.tombstones = merged;
    const tombstoneIndex = createTombstoneIndex(store.tombstones, 'instanceId');
    let changed = 0;
    let retryFullSnapshot = false;

    for (const [key, rawEntry] of Object.entries(incoming)) {
      // A peer-chosen key of `__proto__` would replace this map's prototype on assignment.
      if (!isNonBlankStr(key) || key === selfId || POLLUTING_KEYS.has(key)) continue;
      // A digest CAPTURED after the deletion is a machine that came back, and
      // supersedes the tombstone. An older one is the retired machine echoing
      // back via a peer that hasn't seen the removal yet.
      if (tombstoneIndex.isTombstoned(key, rawEntry?.capturedAt)) continue;
      const previous = store.instances[key];
      if (!canApplyEntry(rawEntry, previous)) continue;
      const projection = verified.get(key);
      if (rawEntry?.imageReceiptProjection && !projection) {
        retryFullSnapshot = true;
        continue;
      }
      const omitted = rawEntry.imageReceiptsOmitted === true;
      if (omitted && (!previous?.imageReceipts || !previous.imageReceiptsFingerprint
        || previous.imageReceiptsFingerprint !== rawEntry.imageReceiptsFingerprint)) {
        retryFullSnapshot = true;
        continue;
      }
      const entry = sanitizeEntry(rawEntry, key, omitted ? previous : null, projection);
      if (!entry) continue;
      store.instances[key] = entry;
      changed++;
    }

    // Adopting a peer's tombstone also retires the local digest it covers.
    for (const key of Object.keys(store.instances)) {
      if (!tombstoneIndex.isTombstoned(key, store.instances[key]?.capturedAt)) continue;
      delete store.instances[key];
      changed++;
    }

    const result = { applied: changed > 0, count: changed, ...(retryFullSnapshot && { retryFullSnapshot }) };
    if (changed === 0) {
      // A tombstone learned from a peer is still state worth persisting, even
      // when it retired nothing here — otherwise we re-learn it every cycle.
      if (tombstonesChanged) await writeStore(store);
      return result;
    }

    const ids = Object.keys(store.instances);
    if (ids.length > MAX_INSTANCES) {
      const oldestFirst = ids.sort((a, b) => (parseTsMs(store.instances[a].capturedAt) ?? 0) - (parseTsMs(store.instances[b].capturedAt) ?? 0));
      for (const id of oldestFirst.slice(0, ids.length - MAX_INSTANCES)) delete store.instances[id];
    }

    await writeStore(store);
    console.log(`🔄 Usage sync: updated ${changed} instance digest${changed === 1 ? '' : 's'}`);
    return result;
  });
}

/**
 * Retire an instance's usage digest — called when the user removes that peer.
 *
 * A plain delete is not enough: our snapshot forwards every digest we hold, so a
 * surviving peer would hand the row straight back on the next cycle and a
 * decommissioned machine's spend would sit in the fleet total forever. The
 * tombstone rides the same snapshot and propagates the removal instead. A digest
 * captured AFTER the tombstone still wins, so re-adding the machine later works.
 */
export async function forgetInstanceUsage(instanceId) {
  if (!isNonBlankStr(instanceId)) return { removed: false };
  return withLock(async () => {
    const store = await readStore();
    store.tombstones = recordTombstone(store.tombstones, instanceId, { keyField: 'instanceId' });
    const removed = Object.hasOwn(store.instances, instanceId);
    delete store.instances[instanceId];
    await writeStore(store);
    console.log(`🔄 Usage sync: retired digest for ${peerLogLabel()}`);
    return { removed };
  });
}

// Files whose fingerprint invalidates the category's checksum cache. The
// instances file is in the set because the manifest is keyed by this instance's
// ID — a re-identified machine must re-checksum even when no counter moved.
export const USAGE_CHECKSUM_PATHS = [USAGE_FILE, PEER_USAGE_FILE, PROVIDER_QUOTAS_FILE, TRANSCRIPT_USAGE_FILE, PROVIDERS_FILE, dataPath('instances.json')];
// Receipts are published once and never edited (one per render, thousands of
// them), the same directory stat the image projection itself is keyed on.
export const USAGE_CHECKSUM_DIR_STATS = [IMAGE_RECEIPTS_DIR];

export { PEER_USAGE_FILE };
