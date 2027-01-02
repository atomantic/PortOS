/**
 * Federated peer-sync — outbound push pipeline.
 *
 * `pushRecordToPeer` (the per-subscription push), the payload builder that
 * sanitizes a record + bundles its child issues / linked collection / catalog
 * rows / manuscript-review docs, the schema-version-gate bookkeeping, and the
 * push success/blocked persistence. Asset manifests are built in
 * `peerSyncAssets.js`.
 *
 * Split out of the former 4,004-line peerSync.js (#1830).
 */
import { SYNC_RESULT_REASON, syncHttpResultReason, syncHttpResultStatus } from '../../lib/sharing/peerSyncResultReasons.js';
import { isPlainObject } from '../../lib/objects.js';
import { peerBaseUrl } from '../../lib/peer/peerUrl.js';
import { peerFetch, readPeerBody, PEER_BODY_DEFAULT_MAX_BYTES } from '../../lib/peer/peerHttpClient.js';
import { withAbortTimeout } from '../../lib/abortTimeout.js';
import { sanitizeRecordForWire } from '../../lib/syncWire.js';
import { setSyncBaseHash, contentHashForRecord, flushBaseHashes } from '../../lib/conflictJournal.js';
import {
  buildPortosMeta,
  formatVersionGap,
} from '../../lib/schemaVersions.js';
import { peerLogLabel } from '../instances.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { listIssuesForSeries } from '../pipeline/issues.js';
import {
  findCollectionByUniverseId,
  findCollectionBySeriesId,
} from '../mediaCollections.js';
import { getTrack } from '../tracks/index.js';
import { buildWorkBodyManifest } from '../writersRoom/sync.js';
import { ackDeletesUpTo } from './peerTombstoneCursors.js';
import {
  buildAssetManifestWithCollection,
  buildAssetManifestForSeries,
  buildCollectionIntegrityAssets,
  stampImageManifestEntries,
  peerAcceptsAssetStamps,
} from './peerSyncAssets.js';
import { RECORD_KINDS } from './recordKinds.js';
import {
  peerAllowsOutbound,
  peerHasCategory,
  findPeerById,
  loadOrNotFound,
  readState,
  writeState,
  withStateLock,
  subscriptionGeneration,
  matchesSubscriptionGeneration,
  peerSyncEvents,
  PUSH_TIMEOUT_MS,
  ERR_SCHEMA_VERSION_AHEAD,
  PEER_SUBSCRIBABLE_KINDS,
  ENVELOPE_EXTENSIONS,
  ENVELOPE_PENDING_KEYS,
} from './peerSyncShared.js';
import { isStr, isNonBlankStr } from '../../lib/textUtils.js';
import { getCatalogBundleForRef } from '../catalog/catalogDB.js';
import { getReview } from '../pipeline/manuscriptReview.js';
import { getStoredOutline } from '../pipeline/reverseOutline.js';


// --- Push pipeline (sender side) ----------------------------------------

/**
 * Load the live record, sanitize for wire, build the asset manifest, and
 * POST to the peer's `/api/peer-sync/push`. Updates `lastPushedAt` +
 * `lastPushedHash` on success.
 *
 * `lastPushedHash` lets the listener short-circuit no-op edits — if the
 * sanitized record is byte-for-byte identical to what we last pushed, skip
 * the network round-trip. (Useful when the snapshot-sync path and the
 * per-record push path both fire for the same merge.)
 *
 * For series subscriptions, the push payload bundles the child issues in
 * `record.issues` so the receiver applies the series + every issue
 * atomically per merge cycle. Issue records are filtered through
 * `sanitizeRecordForWire('issue', ...)` too.
 */
// Cool-down between re-probes when a peer has rejected our push for schema-
// version reasons. Without it, every local edit would HTTP-roundtrip a 409
// while the peer is on the older PortOS, spamming the network. The retry
// loop on `peer:online` bypasses this — that's the canonical "did the peer
// upgrade?" probe point.
const SCHEMA_BLOCK_RETRY_COOLDOWN_MS = 5 * 60_000;

// The failure cause last logged per peer. Every automatic caller (debounced
// edit push, initial push, `peer:online` retry walk) discards the result, so a
// peer answering every push with a rejection (rotated credentials, a receiver
// fault) used to strand each edit with no log line at all. One line per peer
// per distinct cause, plus one when pushes land again, keeps a retry walk over
// hundreds of subscriptions from repeating the same line hundreds of times.
const loggedPushFailures = new Map();

// Instance ids that still owe a retry walk. A retryable failure marks the
// peer; a settled push, or a walk that saw no retryable outcome, clears it.
// `peer:online` only runs on an offline→online transition, so a peer that
// stays "online" through a blip would otherwise never be retried.
const pushRetryDue = new Set();
// While a walk is on the stack, per-push mark/clear only records whether
// THAT walk saw a retryable outcome. Deciding at the end keeps one landed
// record from cancelling a sibling that failed in the same pass.
const pushRetryWalks = new Map();
const pushRetryWalkSaw = new Map();
let pushRetryScheduler = null;

const flattenLogText = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

function isRetryablePushReason(reason) {
  if (reason === SYNC_RESULT_REASON.NETWORK) return true;
  const status = Number(syncHttpResultStatus(reason));
  if (!status) return false;
  // 4xx is a rejection, not a blip — except the two statuses that mean
  // "try again" (408 timeout, 429 backoff). Schema 409 never reaches here.
  return status === 408 || status === 429 || status >= 500;
}

function inPushRetryWalk(peerId) {
  return (pushRetryWalks.get(peerId) || 0) > 0;
}

function markPushRetryDue(peerId) {
  if (!isNonBlankStr(peerId)) return;
  if (inPushRetryWalk(peerId)) {
    pushRetryWalkSaw.set(peerId, true);
    return;
  }
  pushRetryDue.add(peerId);
  pushRetryScheduler?.onDue(peerId);
}

export function clearPushRetryDue(peerId) {
  if (!isNonBlankStr(peerId) || inPushRetryWalk(peerId)) return;
  pushRetryDue.delete(peerId);
  pushRetryScheduler?.onClear(peerId);
}

export function retainPushRetryDue(peerId) {
  if (!isNonBlankStr(peerId)) return;
  pushRetryDue.add(peerId);
}

export function isPushRetryDue(peerId) {
  return pushRetryDue.has(peerId);
}

export function listPushRetryDue() {
  return [...pushRetryDue];
}

export function registerPushRetryScheduler(scheduler) {
  pushRetryScheduler = scheduler;
}

export function beginPushRetryWalk(peerId) {
  if (!isNonBlankStr(peerId)) return;
  const depth = (pushRetryWalks.get(peerId) || 0) + 1;
  pushRetryWalks.set(peerId, depth);
  if (depth === 1) pushRetryWalkSaw.set(peerId, false);
}

// Outermost walk returns whether any push in it was retryable.
export function finishPushRetryWalk(peerId) {
  const depth = (pushRetryWalks.get(peerId) || 1) - 1;
  if (depth > 0) {
    pushRetryWalks.set(peerId, depth);
    return false;
  }
  pushRetryWalks.delete(peerId);
  const saw = pushRetryWalkSaw.get(peerId) === true;
  pushRetryWalkSaw.delete(peerId);
  return saw;
}

export function resetPushRetryBookkeeping({ keepWalks = false } = {}) {
  pushRetryDue.clear();
  if (!keepWalks) {
    pushRetryWalks.clear();
    pushRetryWalkSaw.clear();
  }
}

function reportPushFailure(sub, peer, reason, detail) {
  if (isRetryablePushReason(reason)) markPushRetryDue(sub.peerId);
  if (loggedPushFailures.get(sub.peerId) === reason) return;
  loggedPushFailures.set(sub.peerId, reason);
  const target = `${sub.recordKind}/${sub.recordId} (sub ${sub.id}) to ${peerLogLabel()}`;
  const suffix = `${detail ? `: ${flattenLogText(detail)}` : ''} — record not delivered; repeat ${reason} failures for this peer are logged once until a push lands`;
  // An unreachable peer is routine (asleep, off the tailnet). Retryable
  // failures schedule the bounded walk; a peer the probe has marked offline
  // is left for `peer:online`. A peer that answered and refused is not retried.
  if (reason === SYNC_RESULT_REASON.NETWORK) console.log(`🔌 peerSync: push ${target} unreachable${suffix}`);
  else console.error(`❌ peerSync: push ${target} rejected with ${reason}${suffix}`);
}

function reportPushRecovered(sub, peer) {
  const prior = loggedPushFailures.get(sub.peerId);
  if (!prior) return;
  loggedPushFailures.delete(sub.peerId);
  console.log(`✅ peerSync: pushes to ${peerLogLabel()} landing again after ${prior}`);
}

export function __resetPushFailureLogForTests() {
  loggedPushFailures.clear();
}

async function isSubscriptionRecordTombstone(sub) {
  const desc = RECORD_KINDS[sub.recordKind];
  if (!desc) return false;
  const record = await loadOrNotFound(() => desc.load(sub.recordId));
  return record?.deleted === true;
}

function isPushableSubscription(sub) {
  return isPlainObject(sub)
    && isNonBlankStr(sub.peerId)
    && isNonBlankStr(sub.recordKind)
    && isNonBlankStr(sub.recordId);
}

// SCHEMA-BLOCK COOLDOWN — when a schema mismatch blocked the last push,
// hold off re-probing on every local edit. Re-probes happen on
// the next `peer:online` (where `retryPendingPushesForPeer` passes
// `bypassSchemaCooldown: true`) or after the cooldown elapses. A tombstone
// push is never held back.
async function isSchemaBlockCooling(sub, options) {
  if (!sub.blockedBySchema || options.bypassSchemaCooldown) return false;
  if (await isSubscriptionRecordTombstone(sub)) return false;
  const detectedAtMs = Date.parse(sub.blockedBySchema.detectedAt || '');
  return Number.isFinite(detectedAtMs)
    && (Date.now() - detectedAtMs) < SCHEMA_BLOCK_RETRY_COOLDOWN_MS;
}

function localSchemaIsBehind({ ahead, behind }) {
  // An ahead gap is sufficient to reject a push. In that case the receiver
  // can also report behind gaps that it would normally accept.
  return !ahead?.length && behind?.length > 0;
}

// Persist either direction of the 409 version refusal so the UI can identify
// which install to update and edit-triggered pushes honor the same cooldown.
async function recordSchemaVersionRefusal(res, body, sub, peer) {
  if (res?.status !== 409) return null;
  if (body?.code !== ERR_SCHEMA_VERSION_AHEAD) return null;
  // The global error handler nests our `err.details` under `context.details`
  // (see server/routes/peerSync.js `mapAndRethrow`), so reach in two levels
  // to get the original payload from the peerSync service.
  const details = isPlainObject(body.context?.details) ? body.context.details : {};
  const ahead = Array.isArray(details.ahead) ? details.ahead : [];
  const behind = Array.isArray(details.behind) ? details.behind : [];
  // `peerPortosVersion` describes the REJECTING peer's PortOS version (what we
  // want to show in the SchemaGapBadge), so read `receiverPortosVersion` from
  // the receiver-supplied details — NOT `senderPortosVersion`, which is our
  // own version round-tripped from the payload we sent.
  await persistSchemaVersionBlock(sub, {
    ahead,
    behind,
    peerPortosVersion: typeof details.receiverPortosVersion === 'string' ? details.receiverPortosVersion : null,
    peerSchemaVersions: isPlainObject(details.receiverSchemaVersions) ? details.receiverSchemaVersions : null,
  });
  const localBehind = localSchemaIsBehind({ ahead, behind });
  const action = localBehind ? 'Update this PortOS to resume sync.' : 'Update the peer’s PortOS to resume sync.';
  const gap = localBehind ? { behind } : { ahead };
  const diagnostic = ahead.length || behind.length ? ` ${formatVersionGap(gap)}` : '';
  console.log(`⏸️ peerSync: ${peerLogLabel()} rejected push — ${action}${diagnostic}`);
  return { pushed: false, reason: localBehind ? SYNC_RESULT_REASON.LOCAL_SCHEMA_BEHIND : SYNC_RESULT_REASON.PEER_SCHEMA_BEHIND, blockedBySchema: true };
}

// Count BOTH generic assets and Writers Room draft bodies as "stranded" — a
// body the receiver still has to pull keeps the push un-confirmed for the same
// reason an asset does (a once-failed pull would otherwise be masked by the
// next `unchanged` short-circuit and the prose body stranded).
function countStrandedTransfers(body) {
  const count = (list) => (Array.isArray(list) ? list.length : 0);
  return count(body?.missingAssets) + count(body?.missingDraftBodies);
}

// #1922: a musicVideoProject subscription is also a delivery vehicle for its
// bundled `linkedTrack` (#1858) — the receiver has no independent `track`
// subscription to ack through, so tombstoneGc's `track` cutoff reads a
// SEPARATE floor (`lastConfirmedTrackBundleAtMs`) off musicVideoProject rows.
// It is distinct from `lastConfirmedPushedAt` because the latter advances even
// when the bundled track merge failed or was stripped for a legacy peer
// (`trackSyncPending`) — using it would let GC treat an unconfirmed bundled
// tombstone as delivered.
//
// A pending flag alone isn't enough: `buildPushPayload` can OMIT
// `linkedTrack` even though the project still has a `trackId` (the sender's
// `getTrack()` lookup returned null or threw — transient or the track was
// hard-deleted out from under it) — the receiver never sees a `linkedTrack`
// key at all in that case, so it can't report `trackSyncPending` either.
// `payload.record` keeps `trackId` for both live AND tombstoned
// musicVideoProject pushes (whole-record LWW, no tombstone field-stripping —
// see `sanitizeRecordForWire`'s `musicVideoProject` case), so the obligation
// holds when no track is owed at all (`trackId` absent), OR a `linkedTrack`
// was actually included in this push.
function isLinkedTrackObligationSatisfied(sub, payload, pending) {
  if (sub.recordKind !== 'musicVideoProject') return false;
  if (pending.has(ENVELOPE_PENDING_KEYS.linkedTrack)) return false;
  return !isStr(payload.record?.trackId) || Boolean(payload.linkedTrack);
}

// Conflict-journal base hash: this record's content now lives on the peer too
// (the record always lands even when assets are still pulling), so stamp the
// shared-state base for conflict-journal-aware kinds. This is the symmetric
// convergence point to the receiver advancing its base in mergeXxxFromSync —
// it keeps a peer's echo (reverse-subscription push-back) from later looking
// like a divergence. Best-effort; never block the push result on a slow DISK
// — only the filesystem flush runs fire-and-forget. The in-memory stamps ARE
// awaited: `setSyncBaseHash` just mutates the cached map (no disk I/O), so
// awaiting it costs nothing once the map is loaded, and it guarantees
// `_baseDirty` is set before this push returns. That matters under
// `withBaseHashFlushBatch` — the batch's terminal flush only writes when a
// stamp landed, so a stamp still pending when the batch closed would be lost
// until the next flush. The `.catch()` keeps a rejection from escaping.
async function stampPushedBaseHashes(sub, payload) {
  if (!PEER_SUBSCRIBABLE_KINDS.includes(sub.recordKind) || !payload.record) return;
  // For mediaCollection, contentHashForRecord hashes only the scalar subset
  // (items are union-merged on the receiver, so the post-push collections are
  // NOT byte-identical — but their scalars converge, which is what the base
  // hash tracks). For universe/series it's the full wire record. Same call
  // either way; the narrowing lives in contentHashForRecord.
  const stamps = [setSyncBaseHash(sub.recordKind, sub.recordId, contentHashForRecord(sub.recordKind, payload.record))];
  // A series push bundles its child issues (`payload.issues`, already in
  // wire form). The receiver seeds each issue's base hash on insert in
  // mergeIssuesFromSync; stamp the SAME base here so the SENDER side also
  // detects the first issue divergence on a later push-back. Issues never
  // carry their own subscription — they ride the series push — so this is
  // the only place the origin can seed an `issue`-keyed base hash. Without
  // it, issue conflict journaling would be one-sided (receiver-only).
  const bundledIssues = sub.recordKind === 'series' && Array.isArray(payload.issues) ? payload.issues : [];
  for (const issue of bundledIssues) {
    if (issue?.id) stamps.push(setSyncBaseHash('issue', issue.id, contentHashForRecord('issue', issue)));
  }
  await Promise.all(stamps).catch((err) => console.log(`⚠️ peerSync: base-hash stamp after push failed: ${err?.message || err}`));
  // Non-blocking disk write. Inside a flush batch this is a no-op (the batch's
  // terminal flush coalesces every record's stamps into one rewrite); outside
  // a batch it fires async exactly as before.
  flushBaseHashes().catch((err) => console.log(`⚠️ peerSync: base-hash flush after push failed: ${err?.message || err}`));
}

export async function pushRecordToPeer(sub, options = {}) {
  if (!isPushableSubscription(sub)) return { pushed: false, reason: SYNC_RESULT_REASON.INVALID_SUBSCRIPTION };
  if (await isSchemaBlockCooling(sub, options)) {
    const reason = localSchemaIsBehind(sub.blockedBySchema) ? SYNC_RESULT_REASON.LOCAL_SCHEMA_BEHIND_COOLDOWN : SYNC_RESULT_REASON.PEER_SCHEMA_BEHIND_COOLDOWN;
    return { pushed: false, reason, blockedBySchema: true };
  }
  const peer = await findPeerById(sub.peerId);
  if (!peer) return { pushed: false, reason: SYNC_RESULT_REASON.PEER_NOT_FOUND };
  // Re-gate on the same peer flags the auto-subscribe path checks. An
  // existing subscription is NOT a license to keep pushing after the user
  // has globally disabled sync (`syncEnabled: false`), disabled the peer
  // (`enabled: false`), switched the peer to inbound-only (`directions:
  // ['inbound']`), or toggled the matching category off (`syncCategories.*
  // === false`). Without these guards, stale subs would silently outlive
  // the user's intent and leak records on the next edit.
  if (!peerAllowsOutbound(peer)) return { pushed: false, reason: SYNC_RESULT_REASON.PEER_DISALLOWS_OUTBOUND };
  if (!peerHasCategory(peer, sub.recordKind)) return { pushed: false, reason: SYNC_RESULT_REASON.CATEGORY_DISABLED };

  const ourInstanceId = await getInstanceId().catch(() => null);
  if (!isNonBlankStr(ourInstanceId) || ourInstanceId === UNKNOWN_INSTANCE_ID) {
    return { pushed: false, reason: SYNC_RESULT_REASON.UNKNOWN_LOCAL_INSTANCE };
  }

  // Delivery evidence is "peer holds state as of this time" (#11772): stamp
  // BEFORE the record is read, not at response time, so a slow push of a
  // pre-delete snapshot cannot raise lastConfirmedPushedAt past a tombstone
  // it never carried and let tombstoneGc prune it.
  if (options.shouldStop?.()) return { pushed: false, reason: 'stopping' };
  const payloadSnapshotAtMs = Date.now();
  const payload = await buildPushPayload(sub, ourInstanceId);
  if (!payload) return { pushed: false, reason: SYNC_RESULT_REASON.RECORD_NOT_FOUND };
  if (peerAcceptsAssetStamps(peer) && Array.isArray(payload.assetManifest)) {
    payload.assetManifest = await stampImageManifestEntries(payload.assetManifest, { localInstanceId: ourInstanceId });
  }
  if (options.shouldStop?.()) return { pushed: false, reason: 'stopping' };

  // No-op short-circuit: don't re-push bytes we already pushed.
  const hash = pushPayloadHash(payload);
  if (sub.lastPushedHash && sub.lastPushedHash === hash) {
    return { pushed: false, reason: SYNC_RESULT_REASON.UNCHANGED, hash };
  }
  // LEGACY-STRIPPED SHORT-CIRCUIT (#3928): the last push to this peer landed
  // only after we stripped a top-level key its older `.strict()` schema
  // rejects (a sidecar row of ENVELOPE_EXTENSIONS), so
  // `lastPushedHash` was deliberately withheld. Without a second water-mark
  // that withheld hash makes EVERY subsequent cycle re-run the same 400 +
  // stripped-retry pair forever — two HTTP round-trips per 60s sync for a
  // record whose content never moved. `lastPushedLegacyHash` records the FULL
  // payload hash we delivered in stripped form, so an unchanged record
  // short-circuits here. Any real content change moves `hash` and re-attempts
  // the full push; the `peer:online` re-probe (`bypassSchemaCooldown`) and
  // `forcePushRecord` still push unconditionally, which is the canonical
  // "did the peer upgrade?" point that finally delivers the stripped key.
  if (!options.bypassSchemaCooldown && sub.lastPushedLegacyHash && sub.lastPushedLegacyHash === hash) {
    return { pushed: false, reason: SYNC_RESULT_REASON.UNCHANGED_LEGACY_STRIPPED, hash };
  }

  const url = `${peerBaseUrl(peer)}/api/peer-sync/push`;
  // withAbortTimeout aborts after PUSH_TIMEOUT_MS so a hung peer can't keep the
  // push promise pending forever and block subsequent debounced pushes for the
  // same sub. (The shared `fetchWithTimeout` helper can't be reused — it always
  // calls global fetch with no custom-client hook for the insecure agent.)
  let networkError = null;
  const postPayload = async (body) => {
    const res = await withAbortTimeout(PUSH_TIMEOUT_MS, (signal) => peerFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      maxBytes: PEER_BODY_DEFAULT_MAX_BYTES,
    }, peer)).catch((err) => {
      networkError = err;
      return null;
    });
    if (!res) return { res: null, body: null };
    // Successful acknowledgements may list a large manifest of missing assets;
    // keep the shared default cap for them and the smaller error-response cap.
    const maxBytes = res.ok ? undefined : 64 * 1024;
    return readPeerBody(res, 'json', { maxBytes, idleTimeoutMs: 5000 })
      .then(body => ({ res, body }))
      .catch(err => {
        if (err instanceof SyntaxError) return { res, body: null };
        networkError = err;
        return { res: null, body: null };
      });
  };
  let { res, body } = await postPayload(payload);
  // A 400 is Zod rejecting the envelope before the receiver's version gate
  // (the 409 path below) runs — `classifyEnvelopeRejection` separates the two
  // mixed-version cases it can mean.
  const { stripped, unknownKind } = classifyEnvelopeRejection(res, body, payload);
  if (stripped.length > 0) {
    // (1) UNKNOWN ENVELOPE KEY — retry once without exactly the keys the
    // receiver named, so the record/issues still land; the stripped feature
    // reaches it once it upgrades, because the next push re-includes the key.
    const legacyPayload = { ...payload };
    for (const { key } of stripped) delete legacyPayload[key];
    console.log(
      `ℹ️ peerSync: ${peerLogLabel()} rejected newer envelope key(s) ${stripped.map((e) => e.key).join(', ')} — retrying push without them`,
    );
    ({ res, body } = await postPayload(legacyPayload));
  } else if (unknownKind) {
    // (2) UNKNOWN RECORD KIND → schema-version block, NOT a bare http-400:
    // persist an empty-gap `peer-pre-feature` block so the SchemaGapBadge
    // surfaces "peer needs to update PortOS to sync <kind>" and the edit-push
    // cooldown engages, instead of the sub churning as an `http-400` the UI
    // never explains. It clears on the next successful push once the peer
    // upgrades (same recovery as the 409 path).
    await persistSchemaVersionBlock(sub, { reason: SYNC_RESULT_REASON.PEER_PRE_FEATURE });
    // Same class as a schema-version refusal: the peer is behind, the block is persisted, and re-tries pause.
    console.log(
      `⏸️ peerSync: ${peerLogLabel()} rejected push — its PortOS doesn't recognize the ` +
      `'${sub.recordKind}' record kind yet. Re-tries pause until they upgrade.`,
    );
    return { pushed: false, reason: SYNC_RESULT_REASON.PEER_SCHEMA_BEHIND, blockedBySchema: true };
  }
  const schemaRefusal = await recordSchemaVersionRefusal(res, body, sub, peer);
  if (schemaRefusal) return schemaRefusal;
  if (isLegacyCollectionManifestRefusal(res, body, payload)) {
    await persistSchemaVersionBlock(sub, { reason: SYNC_RESULT_REASON.PEER_COLLECTION_MANIFEST_LIMIT });
    console.log(`⏸️ peerSync: ${peerLogLabel()} needs a PortOS update to sync media collections with more than 2,000 assets.`);
    return { pushed: false, reason: SYNC_RESULT_REASON.PEER_SCHEMA_BEHIND, blockedBySchema: true };
  }
  if (!res) {
    reportPushFailure(sub, peer, SYNC_RESULT_REASON.NETWORK, networkError?.message);
    return { pushed: false, reason: SYNC_RESULT_REASON.NETWORK };
  }
  if (!res.ok) {
    const reason = syncHttpResultReason(res.status);
    const detail = [body?.code, body?.error].filter(isNonBlankStr).join(': ');
    reportPushFailure(sub, peer, reason, detail);
    return { pushed: false, reason };
  }
  reportPushRecovered(sub, peer);

  // Push succeeded — clear any prior schema-version block so the sub goes
  // back to normal. Either the peer upgraded or the gap was transient.
  if (sub.blockedBySchema) {
    await clearSchemaVersionBlock(sub);
  }

  // Persist push metadata to peer_subscriptions.json, then advance the
  // tombstone cursor in peer_tombstone_cursors.json if the receiver acked
  // any deletions. These are two separate files; a crash between them
  // leaves the cursor un-advanced for one push cycle, which is safe —
  // `ackDeletesUpTo` is monotonic + idempotent, so the receiver re-acks
  // the same deletedAt on the next push and the cursor catches up.
  //
  // ASSETS-STRANDED GUARD: don't save lastPushedHash when the receiver
  // reported missing assets. The receiver pulls them asynchronously,
  // and any pull failure (transient Tailnet flake, rejected
  // Content-Length, receiver restart mid-pull) would otherwise be
  // permanently masked — a later retry would short-
  // circuit on `unchanged` and never re-POST the manifest, so the
  // receiver never gets a fresh asset list to retry against. The
  // record itself still landed (mergeXxxFromSync ran on the receiver),
  // so we just advance `lastPushedAt` without the hash, and the next
  // push cycle will re-send with the same asset manifest until pulls
  // complete (manifest hash-equal pushes are no-ops on the receiver's
  // merge LWW path; only cost is one redundant POST per push cycle
  // until the receiver finishes pulling).
  const missingCount = countStrandedTransfers(body);
  // SIDECAR-STRANDED GUARD: a bundled doc the receiver doesn't hold yet —
  // reported pending by it, or stripped above for a legacy peer — withholds
  // lastPushedHash exactly like the missing-assets case.
  const { pushedHash, legacyStrippedHash, pending } = resolvePushWatermarks({ hash, missingCount, stripped, body });
  // This push landed (receiver returned 2xx). Stamp the per-record confirmed-
  // delivery water-mark so tombstoneGc won't prune THIS record's tombstone
  // until its delete-push has been confirmed — even if a later push for a
  // DIFFERENT record advances the per-peer ack cursor past it. We stamp on
  // every confirmed push (not just deletes): a successful pre-delete push
  // establishes the floor, and the subsequent delete-push raises it above
  // the tombstone's deletedAt once it lands. The `missingAssets` case still
  // counts as confirmed delivery of the RECORD (merge ran on the receiver);
  // only the asset-stranded hash is withheld, not the confirmation mark.
  // musicVideoProject rows also stamp the bundled-track floor (#1922).
  const recordPushAcceptedAtMs = payloadSnapshotAtMs;
  const deliveryEvidence = {
    recordPushAcceptedAtMs,
    linkedTrackObligationSatisfiedAtMs: isLinkedTrackObligationSatisfied(sub, payload, pending) ? recordPushAcceptedAtMs : null,
    retrySuppression: {
      fullPayloadHash: pushedHash,
      legacyStrippedPayloadHash: legacyStrippedHash,
    },
  };
  await persistPushDeliveryEvidence(sub, deliveryEvidence);
  if (Number.isFinite(body?.ackedDeletesUpTo) && body.ackedDeletesUpTo > 0) {
    await ackDeletesUpTo(sub.peerId, body.ackedDeletesUpTo).catch((err) => {
      console.warn(`⚠️ peerSync: tombstone cursor ack for ${peerLogLabel()} after push of ${sub.recordKind}/${sub.recordId} failed (retried on the next push): ${err?.message || err}`);
    });
  }
  await stampPushedBaseHashes(sub, payload);
  // HTTP 2xx is not "settled" when lastPushedHash was withheld: assets, draft
  // bodies, or a receiver-pending sidecar are still owed, and `peer:online`
  // will not run again while the probe still says online. A legacy strip is
  // settled — lastPushedLegacyHash holds that cycle until the peer upgrades.
  // The failure log was already cleared in reportPushRecovered; the retry
  // mark follows this decision so a withheld hash is not treated as recovered.
  if (pushedHash == null && legacyStrippedHash == null) markPushRetryDue(sub.peerId);
  else clearPushRetryDue(sub.peerId);
  return {
    pushed: true,
    hash,
    response: body || {},
    missingAssets: Array.isArray(body?.missingAssets) ? body.missingAssets : [],
  };
}

const NO_REJECTION = Object.freeze({ stripped: Object.freeze([]), unknownKind: false });

function isLegacyCollectionManifestRefusal(res, body, payload) {
  if (payload.kind !== 'mediaCollection' || payload.assetManifest.length <= 2000) return false;
  if (res?.status !== 400 || body?.code !== 'VALIDATION_ERROR') return false;
  const details = body.context?.details;
  // Older receivers serialize only the issue path and Zod message, without the maximum or issue code.
  return Array.isArray(details) && details.some((detail) => detail?.path === 'assetManifest'
    && /^(Too big: expected array to have <=2000 items|Array must contain at most 2000 element\(s\))$/.test(detail.message));
}

/**
 * Classify the receiver's response to the envelope we sent. Only a 400 is
 * interesting: it is Zod rejecting the envelope BEFORE the receiver's
 * schema-version gate can run (that gate answers 409), and two mixed-version
 * cases share it:
 *
 *   `stripped`    — the ENVELOPE_EXTENSIONS rows the receiver named as
 *                   unrecognized keys AND this payload carries. Its `.strict()`
 *                   schema predates them. Zod's message is
 *                   `Unrecognized key(s) in object: '<key>'` — every
 *                   unrecognized key in ONE issue, so a single retry covers
 *                   them all — and `mentions` regex-matches each key against
 *                   path + message. Stripping only the keys it NAMED keeps a
 *                   peer that supports `portosMeta` but not `catalogBundle` on
 *                   its version-gate handshake.
 *   `unknownKind` — the receiver faulted on the `kind` discriminator itself:
 *                   its push schema has no arm for this record kind, so there
 *                   is no key to drop and a retry changes nothing. `kind` is a
 *                   value WE always send as a valid literal, so the only reason
 *                   a receiver faults on it is that its schema doesn't know
 *                   this kind yet.
 *
 * Anything else — no response, a non-400, a 400 that is not a
 * VALIDATION_ERROR, or one naming fields we can't strip — is NO_REJECTION and
 * the caller reports the status as it stands.
 */
function classifyEnvelopeRejection(res, errBody, payload) {
  if (res?.status !== 400) return NO_REJECTION;
  if (errBody?.code !== 'VALIDATION_ERROR') return NO_REJECTION;
  const details = Array.isArray(errBody.context?.details) ? errBody.context.details : [];
  const mentions = (key) => details.some((d) => new RegExp(key).test(`${d?.path || ''} ${d?.message || ''}`));
  const stripped = ENVELOPE_EXTENSIONS.filter((e) => e.key in payload && mentions(e.key));
  const unknownKind = stripped.length === 0
    && details.some((d) => d?.path === 'kind' && /discriminator|enum/i.test(d?.message || ''));
  return { stripped, unknownKind };
}

/**
 * The two hash water-marks for a push that landed (receiver returned 2xx),
 * decided once for every ENVELOPE_EXTENSIONS row.
 *
 * `pushedHash` becomes `lastPushedHash`, the `unchanged` short-circuit's
 * water-mark, so it is saved only once the receiver holds everything this
 * push carried: no asset or draft body still to pull (`missingCount`) and no
 * sidecar doc still owed — reported pending by the receiver, or stripped here
 * for a legacy peer. Saving it earlier would make the next cycle short-circuit
 * and strand the piece that never arrived.
 *
 * #3928 separates the two reasons a sidecar is owed. A RECEIVER-reported
 * failure is transient — the next cycle must genuinely re-push, so nothing is
 * water-marked. A SENDER-side strip is stable — the peer rejects the key again
 * until it upgrades — so `legacyStrippedHash` records the full-payload hash
 * delivered in stripped form and an unchanged record short-circuits as
 * `unchanged-legacy-stripped` instead of looping a 400 + retry pair every
 * cycle. Missing assets/bodies stay un-water-marked either way: the receiver
 * is still pulling and needs a fresh manifest each cycle.
 *
 * `pending` is the set of receiver flags still owed, for the one consumer that
 * asks about a specific row (#1922's bundled-track GC floor).
 */
function resolvePushWatermarks({ hash, missingCount, stripped, body }) {
  const strippedPending = stripped.map((e) => e.pendingKey).filter(Boolean);
  const receiverPending = Object.values(ENVELOPE_PENDING_KEYS).filter((k) => body?.[k] === true);
  const settled = missingCount === 0 && receiverPending.length === 0;
  return {
    pushedHash: settled && strippedPending.length === 0 ? hash : null,
    legacyStrippedHash: settled && strippedPending.length > 0 ? hash : null,
    pending: new Set([...strippedPending, ...receiverPending]),
  };
}

// Depth-counted batch scope for coalescing `persistPushDeliveryEvidence` writes
// (mirrors `withBaseHashFlushBatch` in `server/lib/conflictJournal.js`).
// Entries are keyed by `(subId, generation)` so evidence never merges across
// unsubscribe/re-subscribe generations, and ordered by monotonic `seq` so
// buffered earlier successes cannot clear a later schema refusal or overwrite
// fresher retry suppression on failed-flush replay.
let deliveryFlushBatchDepth = 0;
let deliveryEventSeq = 0;
const pendingDeliveryEvidence = new Map();
const appliedEventOrder = new Map();

function nextDeliveryEventSeq() {
  deliveryEventSeq += 1;
  return deliveryEventSeq;
}

function deliveryEvidenceKey(subId, generation) {
  return `${subId}\0${generation ?? ''}`;
}

function getAppliedOrder(key) {
  return appliedEventOrder.get(key) || { deliverySeq: 0, schemaBlockSeq: 0 };
}

function recordAppliedDeliverySeq(key, seq) {
  if (!seq) return;
  const prev = getAppliedOrder(key);
  if (seq > prev.deliverySeq) {
    appliedEventOrder.set(key, { ...prev, deliverySeq: seq });
  }
}

function recordAppliedSchemaBlockSeq(key, seq) {
  if (!seq) return;
  const prev = getAppliedOrder(key);
  if (seq > prev.schemaBlockSeq) {
    appliedEventOrder.set(key, { ...prev, schemaBlockSeq: seq });
  }
}

export function __resetDeliveryBufferForTests() {
  pendingDeliveryEvidence.clear();
  appliedEventOrder.clear();
  deliveryFlushBatchDepth = 0;
}

function maxFiniteMs(a, b) {
  const aOk = Number.isFinite(a);
  const bOk = Number.isFinite(b);
  if (aOk && bOk) return Math.max(a, b);
  return bOk ? b : (aOk ? a : null);
}

function mergeDeliveryEvidence(a, b) {
  const fresher = (b.seq ?? 0) >= (a.seq ?? 0) ? b : a;
  return {
    subId: fresher.subId,
    generation: fresher.generation,
    seq: fresher.seq,
    recordPushAcceptedAtMs: maxFiniteMs(a.recordPushAcceptedAtMs, b.recordPushAcceptedAtMs),
    linkedTrackObligationSatisfiedAtMs: maxFiniteMs(a.linkedTrackObligationSatisfiedAtMs, b.linkedTrackObligationSatisfiedAtMs),
    retrySuppression: fresher.retrySuppression,
    recordedAt: fresher.recordedAt,
  };
}

function applyPushDeliveryEvidence(sub, {
  seq = 0,
  recordPushAcceptedAtMs,
  linkedTrackObligationSatisfiedAtMs,
  retrySuppression: { fullPayloadHash, legacyStrippedPayloadHash },
  recordedAt,
}, key) {
  const order = getAppliedOrder(key);
  const isFresherDelivery = seq === 0 || seq > order.deliverySeq;
  const isAfterSchemaBlock = seq === 0 || seq > order.schemaBlockSeq;
  let mutated = false;

  if (isFresherDelivery) {
    const now = recordedAt || new Date().toISOString();
    sub.lastPushedAt = now;
    sub.lastPushedHash = fullPayloadHash;
    // #3928: the legacy-stripped water-mark. Set when this push only landed
    // with a newer top-level key stripped for an older peer; cleared on every
    // other successful push so a peer that has since upgraded (or a record
    // whose content moved) can never be held back by a stale entry.
    sub.lastPushedLegacyHash = isNonBlankStr(legacyStrippedPayloadHash) ? legacyStrippedPayloadHash : null;
    if (!sub.updatedAt || now > sub.updatedAt) sub.updatedAt = now;
    mutated = true;
  }
  // Keep confirmed delivery monotonic across out-of-order retries, as with
  // ackDeletesUpTo. tombstoneGc uses the minimum across a kind's rows; moving
  // this mark backward would unnecessarily retain already-delivered tombstones.
  if (Number.isFinite(recordPushAcceptedAtMs) && recordPushAcceptedAtMs > (sub.lastConfirmedPushedAt ?? 0)) {
    sub.lastConfirmedPushedAt = recordPushAcceptedAtMs;
    mutated = true;
  }
  // #1922: same monotonic-floor treatment for a satisfied linked-track
  // obligation (including no track owed, musicVideoProject rows only).
  // tombstoneGc's `track` cutoff reads this instead of
  // `lastConfirmedPushedAt` for musicVideoProject rows.
  if (Number.isFinite(linkedTrackObligationSatisfiedAtMs) && linkedTrackObligationSatisfiedAtMs > (sub.lastConfirmedTrackBundleAtMs ?? 0)) {
    sub.lastConfirmedTrackBundleAtMs = linkedTrackObligationSatisfiedAtMs;
    mutated = true;
  }
  // A successful push (or even a no-asset-stranded push) clears any prior
  // schema-version block — the peer can receive again. Only clear when this
  // success occurred after any persisted schema block so a buffered earlier
  // success cannot erase a later refusal at flush.
  if (isAfterSchemaBlock && sub.blockedBySchema) {
    delete sub.blockedBySchema;
    mutated = true;
  }
  return mutated;
}

/**
 * Flush any buffered push delivery evidence to `peer_subscriptions.json` in one
 * serialized atomic write. No-ops when nothing is pending.
 */
export async function flushPushDeliveryEvidence() {
  if (pendingDeliveryEvidence.size === 0) return;
  const batch = [...pendingDeliveryEvidence.entries()];
  pendingDeliveryEvidence.clear();
  try {
    await withStateLock(async () => {
      const state = await readState();
      const byId = new Map(state.subscriptions.map((s) => [s.id, s]));
      let dirty = false;
      const applied = [];
      for (const [key, evidence] of batch) {
        const sub = byId.get(evidence.subId);
        if (!matchesSubscriptionGeneration(sub, evidence.generation)) continue;
        if (applyPushDeliveryEvidence(sub, evidence, key)) {
          dirty = true;
        }
        applied.push([key, evidence.seq]);
      }
      if (dirty) await writeState(state);
      for (const [key, seq] of applied) {
        recordAppliedDeliverySeq(key, seq);
      }
    });
  } catch (err) {
    for (const [key, evidence] of batch) {
      const newer = pendingDeliveryEvidence.get(key);
      pendingDeliveryEvidence.set(key, newer ? mergeDeliveryEvidence(evidence, newer) : evidence);
    }
    throw err;
  }
}

/**
 * Run `fn` with `persistPushDeliveryEvidence` writes coalesced into a single
 * `peer_subscriptions.json` rewrite when the outermost batch scope exits.
 */
export async function withPushDeliveryFlushBatch(fn) {
  deliveryFlushBatchDepth += 1;
  try {
    return await fn();
  } finally {
    deliveryFlushBatchDepth -= 1;
    if (deliveryFlushBatchDepth === 0) {
      await flushPushDeliveryEvidence();
    }
  }
}

// Adapt delivery evidence to the existing subscription storage contract.
async function persistPushDeliveryEvidence(sub, evidence) {
  const subId = sub.id;
  const generation = subscriptionGeneration(sub);
  const key = deliveryEvidenceKey(subId, generation);
  const stamped = {
    ...evidence,
    subId,
    generation,
    seq: nextDeliveryEventSeq(),
    recordedAt: new Date().toISOString(),
  };
  if (deliveryFlushBatchDepth > 0) {
    const prior = pendingDeliveryEvidence.get(key);
    pendingDeliveryEvidence.set(key, prior ? mergeDeliveryEvidence(prior, stamped) : stamped);
    return;
  }
  await withStateLock(async () => {
    const state = await readState();
    const liveSub = state.subscriptions.find((s) => s.id === subId);
    if (!matchesSubscriptionGeneration(liveSub, generation)) return;
    const pending = pendingDeliveryEvidence.get(key);
    const merged = pending ? mergeDeliveryEvidence(pending, stamped) : stamped;
    const mutated = applyPushDeliveryEvidence(liveSub, merged, key);
    if (mutated) await writeState(state);
    recordAppliedDeliverySeq(key, merged.seq);
    if (pending) {
      const currentPending = pendingDeliveryEvidence.get(key);
      if (currentPending && currentPending.seq <= merged.seq) {
        pendingDeliveryEvidence.delete(key);
      }
    }
  });
}

/**
 * Persist a `blockedBySchema` field on the subscription so subsequent pushes
 * honor the cooldown. The gap arrays use the sender's perspective and
 * accompany the rejecting peer's PortOS version for the Instances UI.
 */
async function persistSchemaVersionBlock(sub, { ahead, behind, peerPortosVersion, peerSchemaVersions, reason = SYNC_RESULT_REASON.SCHEMA_VERSION_AHEAD }) {
  const subId = sub.id;
  const generation = subscriptionGeneration(sub);
  const key = deliveryEvidenceKey(subId, generation);
  const seq = nextDeliveryEventSeq();
  // Capture peerId inside the lock so the emitted event carries it — lets each
  // Instances PeerCard filter on its own peer instead of every card refetching.
  let blockedPeerId = null;
  let persisted = false;
  await withStateLock(async () => {
    const state = await readState();
    const liveSub = state.subscriptions.find((s) => s.id === subId);
    if (!matchesSubscriptionGeneration(liveSub, generation)) return;
    // Apply any earlier buffered delivery evidence for this exact generation
    // before writing the refusal so disk state preserves the observed order
    // (success then refusal) and a subsequent batch flush cannot clear it.
    const pending = pendingDeliveryEvidence.get(key);
    let consumedPendingSeq = null;
    if (pending && pending.seq < seq) {
      applyPushDeliveryEvidence(liveSub, pending, key);
      consumedPendingSeq = pending.seq;
    }
    blockedPeerId = liveSub.peerId || null;
    const now = new Date().toISOString();
    liveSub.blockedBySchema = {
      detectedAt: now,
      // `schema-version-ahead` = the 409 version-gate path (the peer parsed our
      // envelope but its per-category gate rejected a schema mismatch). `peer-pre-feature`
      // = the 400 unknown-kind path below (the peer's push schema has no arm for
      // this record kind at all). `peer-collection-manifest-limit` is the
      // 400 legacy manifest cap. All surface the same badge and cooldown.
      reason,
      ahead: Array.isArray(ahead) ? ahead : [],
      behind: Array.isArray(behind) ? behind : [],
      peerPortosVersion: peerPortosVersion || null,
      peerSchemaVersions: peerSchemaVersions || null,
    };
    liveSub.updatedAt = now;
    await writeState(state);
    persisted = true;
    if (consumedPendingSeq !== null) {
      recordAppliedDeliverySeq(key, consumedPendingSeq);
      const currentPending = pendingDeliveryEvidence.get(key);
      if (currentPending && currentPending.seq <= consumedPendingSeq) {
        pendingDeliveryEvidence.delete(key);
      }
    }
    recordAppliedSchemaBlockSeq(key, seq);
  });
  if (persisted) {
    peerSyncEvents.emit('subscription-blocked', { subId, peerId: blockedPeerId });
  }
}

async function clearSchemaVersionBlock(sub) {
  const subId = sub.id;
  const generation = subscriptionGeneration(sub);
  let clearedPeerId = null;
  let cleared = false;
  await withStateLock(async () => {
    const state = await readState();
    const liveSub = state.subscriptions.find((s) => s.id === subId);
    if (!matchesSubscriptionGeneration(liveSub, generation) || !liveSub.blockedBySchema) return;
    clearedPeerId = liveSub.peerId || null;
    delete liveSub.blockedBySchema;
    liveSub.updatedAt = new Date().toISOString();
    await writeState(state);
    cleared = true;
  });
  if (cleared) {
    peerSyncEvents.emit('subscription-unblocked', { subId, peerId: clearedPeerId });
  }
}

/**
 * Universe push hook — bundle-aware, so it can't route through the generic
 * `buildPushPayload` path (its manifest builder needs a second `linkedCollection`
 * argument the generic one-record builders don't take). Extracted out of
 * `buildPushPayload`'s own body (#6843) alongside the series hook below, so
 * the two genuinely-special kinds don't inflate the dispatcher's complexity.
 */
async function buildUniversePushPayload(sub, sourceInstanceId, portosMeta) {
  const record = await loadOrNotFound(() => RECORD_KINDS.universe.load(sub.recordId));
  if (!record) return null;
  const sanitized = sanitizeRecordForWire('universe', record);
  if (!sanitized) return null;
  // Look up the linked media collection (auto-managed "Universe: X" bucket)
  // and bundle it in the payload. Without this, collection-only edits (a
  // new image added to the universe's gallery) wouldn't move the universe
  // record itself, so the lastPushedHash short-circuit would treat the
  // push as "unchanged" and the receiver's collection would diverge
  // permanently. Tombstone pushes skip the collection bundle — a deleted
  // universe's collection gets unlinked + orphaned locally, and shipping
  // it would re-create an empty bucket on the receiver.
  const linkedCollection = record.deleted === true
    ? null
    : await loadOrNotFound(() => findCollectionByUniverseId(sub.recordId));
  // Tombstone push: deleted records carry no on-disk assets the receiver
  // should pull. Sending an empty manifest avoids triggering
  // pullMissingAssetsFromPeer for a record we're telling the peer to
  // delete — both wasteful (network + disk for bytes the receiver will
  // immediately orphan) and privacy-sensitive (e.g. a record deleted
  // BECAUSE the user wanted the assets off-peer would otherwise still
  // ship them with the tombstone push).
  const assetManifest = record.deleted === true
    ? []
    : await buildAssetManifestWithCollection(record, linkedCollection);
  // Bundle the catalog rows referenced by this universe (ingredients + the
  // universe→ingredient ref links). The embedded canon already replicates
  // via the universe record, but the catalog row's enrichments (tags,
  // embedding, payload.summary) live ONLY in Postgres — without this bundle
  // the receiver re-derives a strictly-lossy view on its first backfill.
  // Skip for tombstone pushes (the universe is being deleted; its ref rows
  // tombstone locally and ride a later catalog-sync cycle if needed).
  const catalogBundle = record.deleted === true
    ? null
    : await buildCatalogBundleForRef('universe', sub.recordId);
  // The bundled collection goes through the SAME wire projection as a
  // standalone `mediaCollection` push (below) — the raw service record would
  // otherwise smuggle peer-local fields (the `source` provenance stamp,
  // #3311) past the receiver's insert path and leave the bundled and
  // standalone forms of the same record disagreeing byte-for-byte.
  const bundledCollection = sanitizeRecordForWire('mediaCollection', linkedCollection);
  return {
    kind: 'universe',
    record: sanitized,
    assetManifest,
    sourceInstanceId,
    portosMeta,
    ...(bundledCollection ? { linkedCollection: bundledCollection } : {}),
    ...(catalogBundle ? { catalogBundle } : {}),
  };
}

/**
 * Series push hook — bundle-aware like the universe hook above (its manifest
 * builder needs the child-issues + linkedCollection args), plus the two
 * sibling docs (manuscript review, reverse outline) that ride a series push
 * but nothing else. Extracted out of `buildPushPayload`'s own body (#6843).
 */
async function buildSeriesPushPayload(sub, sourceInstanceId, portosMeta) {
  const record = await loadOrNotFound(() => RECORD_KINDS.series.load(sub.recordId));
  if (!record) return null;
  const sanitized = sanitizeRecordForWire('series', record);
  if (!sanitized) return null;
  // Bundle child issues — the series + its issues form one unit of edit
  // for downstream consumers (panels, comic pages), so the receiver
  // applies them atomically per merge cycle.
  const childIssues = await listIssuesForSeries(sub.recordId, { includeDeleted: true, withHistory: false });
  const sanitizedIssues = childIssues
    .map((i) => sanitizeRecordForWire('issue', i))
    .filter(Boolean);
  // Drop ephemeral child issues BEFORE feeding into the asset-manifest
  // builder. sanitizedIssues above already filters them via
  // sanitizeRecordForWire's ephemeral check, but the asset-manifest builder
  // takes the raw `childIssues` array — without the parallel filter here,
  // ephemeral issues' image / video / image-ref filenames would still
  // appear in the manifest the receiver pulls. The user-visible effect:
  // private/scratch image bytes for an issue the user said "don't sync"
  // would land on every peer's disk via pullMissingAssetsFromPeer.
  // ALSO drop deleted child issues from the manifest input — their
  // tombstones still ride along in `sanitizedIssues` (so the receiver
  // can finish its delete cascade), but shipping the deleted issues'
  // asset filenames would trigger needless / privacy-sensitive pulls
  // for bytes that are about to be orphaned on the receiver.
  // Tombstoned ephemeral issues (deleted=true + ephemeral=true) ALSO
  // stay out of the manifest input by this filter.
  const manifestIssues = childIssues.filter(
    (i) => i?.deleted !== true && i?.ephemeral !== true,
  );
  // Same collection-bundle reasoning as the universe branch: a "Series: X"
  // collection's item changes don't move the series record, so without
  // bundling the collection here the per-record push would short-circuit
  // and the receiver's collection would diverge.
  const linkedCollection = record.deleted === true
    ? null
    : await loadOrNotFound(() => findCollectionBySeriesId(sub.recordId));
  // Tombstone push at the series level: same reasoning as universe above.
  // When the series itself is deleted, send an empty asset manifest so
  // the receiver doesn't pull bytes for a record it's about to tombstone.
  const assetManifest = record.deleted === true
    ? []
    : await buildAssetManifestForSeries(record, manifestIssues, linkedCollection);
  // Bundle the manuscript-review sibling doc (the "Finish the draft" comment
  // set) so review-only edits — which don't move the series record — still
  // propagate. Same reasoning as the linkedCollection bundle above: the
  // review rides the payload AND the push hash, defeating the lastPushedHash
  // short-circuit. Skip for tombstones (a deleted series ships no review).
  const manuscriptReview = record.deleted === true
    ? null
    : await loadOrNotFound(() => getReview(sub.recordId));
  // Bundle the reverse-outline sibling doc (the scene-by-scene segmentation)
  // on the same terms as the review above: a regenerate-only change doesn't
  // move the series record, so without bundling it the per-record push would
  // short-circuit and the receiver's outline would diverge. Only a `complete`
  // outline is worth shipping. Skip for tombstones.
  const reverseOutline = record.deleted === true
    ? null
    : await loadOrNotFound(() => getStoredOutline(sub.recordId));
  // Same wire projection as the universe branch — see the note there.
  const bundledCollection = sanitizeRecordForWire('mediaCollection', linkedCollection);
  return {
    kind: 'series',
    record: sanitized,
    issues: sanitizedIssues,
    assetManifest,
    sourceInstanceId,
    portosMeta,
    ...(bundledCollection ? { linkedCollection: bundledCollection } : {}),
    ...(manuscriptReview && manuscriptReview.comments?.length ? { manuscriptReview } : {}),
    ...(reverseOutline && reverseOutline.status === 'complete' ? { reverseOutline } : {}),
  };
}

/**
 * Load the live record, sanitize for wire, build the asset manifest, and
 * assemble the push envelope `buildPortosMeta`/`pushRecordToPeer` sends.
 * Universe and series are bundle-aware (their manifest builders need extra
 * args the generic one-record builders don't take) and dispatch to their own
 * hooks above; the other 14 kinds share one generic load -> sanitize -> asset
 * manifest -> envelope path, with two post-hooks (musicVideoProject,
 * writersRoomWork) that bundle one extra field onto the generic envelope.
 */
export async function buildPushPayload(sub, sourceInstanceId, { collectionIntegrity = false } = {}) {
  const portosMeta = await buildPortosMeta();
  const desc = RECORD_KINDS[sub.recordKind];
  if (!desc) return null;
  if (sub.recordKind === 'universe') return buildUniversePushPayload(sub, sourceInstanceId, portosMeta);
  if (sub.recordKind === 'series') return buildSeriesPushPayload(sub, sourceInstanceId, portosMeta);
  const record = await loadOrNotFound(() => desc.load(sub.recordId));
  if (!record) return null;
  const sanitized = sanitizeRecordForWire(sub.recordKind, record);
  if (!sanitized) return null;
  if (collectionIntegrity && sub.recordKind === 'mediaCollection' && record.deleted !== true) {
    return { kind: sub.recordKind, record: sanitized, sourceInstanceId, ...await buildCollectionIntegrityAssets(sanitized) };
  }
  // Tombstone push ships no assets — the receiver is about to delete the
  // record, so pulling its bytes would be wasteful + privacy-sensitive (same
  // reasoning as the universe/series hooks above).
  const assetManifest = record.deleted === true
    ? []
    : (desc.buildAssetManifest ? await desc.buildAssetManifest(record) : []);
  const envelope = { kind: sub.recordKind, record: sanitized, assetManifest, sourceInstanceId, portosMeta };
  if (sub.recordKind === 'musicVideoProject') {
    // #1858: bundle the LINKED TRACK RECORD (create-UI projects store `trackId`,
    // not `uploadedAudioFilename`). The audio BYTES ride `assetManifest` above,
    // but the receiver's `resolveMasterAudioPath()` looks the track up by id
    // FIRST and throws "Linked track not found" without the record — so a peer
    // subscribed to `musicVideoProjects` only (no Tracks category) needs the
    // record itself to render. Additive optional key: an older receiver ignores
    // it (same as before), so no schema-version bump (mirrors `linkedCollection`).
    let linkedTrack = null;
    if (record.deleted !== true && isStr(record.trackId)) {
      const track = await loadOrNotFound(() => getTrack(record.trackId, { includeDeleted: true }));
      // Ship the linked track whether LIVE or a TOMBSTONE. A track delete fans
      // out to its linked music-video projects (collectSubscriptionsForUpdate),
      // and a musicVideoProjects-only peer needs the tombstone to converge
      // instead of keeping stale audio it can still (wrongly) render. The audio
      // BYTES are dropped for a deleted track (buildMusicVideoAssetManifest reads
      // it without includeDeleted), so only the tombstone record rides.
      if (track) linkedTrack = sanitizeRecordForWire('track', track);
    }
    return { ...envelope, ...(linkedTrack ? { linkedTrack } : {}) };
  }
  if (sub.recordKind === 'writersRoomWork') {
    const { buildWorkBibleManifest } = await import('../writersRoom/bibleSync.js');
    // The work manifest carries draft-version METADATA; the file-primary `.md`
    // prose bodies ride a separate `draftBodyManifest` (SHA256 per draft) the
    // receiver diffs + pulls. A tombstone ships neither asset manifest.
    const draftBodyManifest = record.deleted === true ? [] : await buildWorkBodyManifest(record);
    const bibleManifest = record.deleted === true ? [] : await buildWorkBibleManifest(record);
    return { ...envelope, draftBodyManifest, ...(bibleManifest.length ? { bibleManifest } : {}) };
  }
  return envelope;
}

/**
 * Build the catalog bundle (`{ ingredients, refs }`) that piggy-backs on a
 * universe record push. Catalog data lives in Postgres only — on a non-Postgres
 * install (or when the catalog tables don't exist yet) there's nothing to
 * bundle, so we gate on the backend and swallow any read failure: a missing
 * bundle is non-fatal (the universe record still replicates; the receiver's
 * backfill re-derives a lossy view, exactly as before this bundle existed).
 *
 * Returns `null` (omit the key) when there's nothing to ship — both the
 * non-Postgres case and the genuinely-empty case (a universe with no catalog
 * refs yet). Dynamic import keeps catalogDB's pg module graph off peerSync's
 * load path on installs that never touch Postgres.
 */
async function buildCatalogBundleForRef(refKind, refId) {
  const { getBackendName } = await import('../memory/memoryBackend.js');
  if (getBackendName() !== 'postgres') return null;
  const bundle = await getCatalogBundleForRef(refKind, refId).catch((err) => {
    console.log(`⚠️ peerSync: catalog bundle for ${refKind}/${refId} failed: ${err.message}`);
    return null;
  });
  if (!bundle) return null;
  const ingredients = Array.isArray(bundle.ingredients) ? bundle.ingredients : [];
  const refs = Array.isArray(bundle.refs) ? bundle.refs : [];
  if (ingredients.length === 0 && refs.length === 0) return null;
  return { ingredients, refs };
}

/**
 * Hash the FULL logical payload — record + bundled issues + linked collection
 * + every sidecar doc + asset/body manifests — not just the record, so an
 * issue-only edit, an asset-only re-render, a collection-only item add, or a
 * new image landing under the same series still propagates instead of
 * collapsing to `unchanged` because the parent record didn't move.
 *
 * The sidecar keys come from ENVELOPE_EXTENSIONS: a doc with no reconciliation
 * cycle of its own (`pendingKey` set) is delivered ONLY by this hash moving,
 * so a row added there rides the hash without a second listing. The
 * self-reconciling rows stay out — `portosMeta` is envelope metadata, and
 * hashing it would force a re-push every time instance metadata moved;
 * catalog sync reconciles `catalogBundle` — as does `sourceInstanceId`. The
 * keys are sorted so the object's key order, which `JSON.stringify` feeds the
 * hash, never depends on table order.
 */
function pushPayloadHash(payload) {
  const sidecarKeys = Object.keys(ENVELOPE_PENDING_KEYS).sort();
  return simplePayloadHash({
    record: payload.record,
    issues: payload.issues ?? null,
    linkedCollection: payload.linkedCollection ?? null,
    ...Object.fromEntries(sidecarKeys.map((k) => [k, payload[k] ?? null])),
    assetManifest: payload.assetManifest ?? [],
    draftBodyManifest: payload.draftBodyManifest ?? [],
  });
}

// Tiny stable-string hash for the push short-circuit. NOT a cryptographic
// hash — we just need "is this the same record we last pushed". Collisions
// at this size mean we MIGHT skip a real edit, but the snapshot sync would
// catch it within 60s, so the cost is bounded.
function simplePayloadHash(record) {
  // JSON.stringify is key-order sensitive, and sanitizeRecordForWire
  // guarantees a canonical key order — so two identical logical records
  // produce identical hashes here.
  const json = JSON.stringify(record);
  let h = 0;
  for (let i = 0; i < json.length; i++) {
    h = ((h << 5) - h + json.charCodeAt(i)) | 0;
  }
  return h.toString(16);
}
