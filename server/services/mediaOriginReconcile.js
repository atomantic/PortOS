/**
 * Settle the origin of federated media copies no record can attribute (#14133).
 * A video row or gallery image with no `originInstanceId`, no supplier and no
 * hosted entry is either made here or a copy pulled before suppliers were
 * recorded. Paired peers report each held file's modify time in their hosted
 * media inventory; this machine stamps the earliest holder as the origin only
 * when every paired peer reported and that holder is strictly earliest
 * (lib/mediaOriginClaim.js). All holders run the same rule, so they agree.
 *
 * The same proof corrects a claim naming THIS machine that the evidence does
 * not support (migration 450 on an install whose peers were all removed, #15664):
 * a file written well after its record's `createdAt`, or a record without one,
 * is re-attributed when the proof names an earlier holder. An origin naming
 * another machine is never replaced, and nothing changes without a proof.
 *
 * What each peer last reported lives with the holders in `data/media-holders.json`
 * (services/mediaHolders.js): machine-local, never federated.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { GALLERY_IMAGE_EXTENSIONS, isSafeFilename } from '../lib/pathSafety.js';
import { PATHS } from '../lib/fileUtils.js';
import { isPlainObject } from '../lib/objects.js';
import { isNonBlankStr } from '../lib/textUtils.js';
import { completeReportCovers, earliestHolderOrigin, localOriginMayBeReplaced } from '../lib/mediaOriginClaim.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { sanitizeAssetFilename } from './sharing/buckets.js';
import { getPeers, peerMayDeleteMedia } from './instances.js';
import { peerIsPaired } from './mediaTombstoneAuthorization.js';
import { listHostedEntries, hostedKey } from './peer/peerHostedMedia.js';
import { mutateVideoHistory, loadHistory, historyRevision, HISTORY_UNCHANGED } from './videoGen/history.js';
import { emitMediaHistoryChanged } from './peer/peerSyncEventBus.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from './instanceIdentity.js';

// A report older than this no longer proves what the peer holds; treated as unreported.
const REPORT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// A gallery scan's outcome is reused for this long rather than repeated every sync cycle.
const SCAN_RECHECK_MS = 10 * 60 * 1000;
// A proof that keeps this machine's own claims stands, so they alone re-ask a
// peer for its gallery-wide library only once its last answer is a day old
// (well inside REPORT_MAX_AGE_MS).
const LOCAL_CLAIM_RECHECK_MS = 24 * 60 * 60 * 1000;
const KINDS = { video: () => PATHS.videos, image: () => PATHS.images };
const IMAGE_SCAN_CONCURRENCY = 16;
// Cache the scan promise too, so overlapping sync requests share one gallery walk.
const scanCache = new Map();

/** Record one peer's inventory scope with its file times (the shared holdings record, services/mediaHolders.js). */
export async function recordPeerHoldings(peerId, kind, category, report) {
  const { recordPeerReport } = await import('./mediaHolders.js');
  return recordPeerReport(peerId, kind, category, report);
}

const mtimeOf = (kind, filename) => stat(join(KINDS[kind](), filename)).then((s) => s.mtimeMs, () => null);

async function resolveLocalId() {
  const id = await getInstanceId().catch(() => null);
  return isNonBlankStr(id) && id !== UNKNOWN_INSTANCE_ID ? id : null;
}

// A record with no origin, or one whose claim naming this machine the proof may replace.
const isAttributable = (originInstanceId, localId, mtimeMs, createdAt) => !isNonBlankStr(originInstanceId)
  || (originInstanceId === localId && localOriginMayBeReplaced({ mtimeMs, createdAt }));
const candidate = (file, originInstanceId) => (isNonBlankStr(originInstanceId) ? { ...file, replacesLocal: true } : file);

/**
 * Held files the earliest-holder proof may attribute: `[{ filename, mtimeMs, id?, replacesLocal? }]`.
 * `replacesLocal` marks a claim naming this machine (`localId`) that may be replaced.
 */
async function unattributedFiles(kind, localId) {
  const hosted = await listHostedEntries();
  const out = [];
  if (kind === 'video') {
    const rows = await loadHistory().catch(() => []);
    for (const row of Array.isArray(rows) ? rows : []) {
      const filename = typeof row?.filename === 'string' ? sanitizeAssetFilename(row.filename) : null;
      if (!filename || typeof row.id !== 'string' || isNonBlankStr(row.suppliedByInstanceId)) continue;
      if (isNonBlankStr(row.originInstanceId) && row.originInstanceId !== localId) continue;
      if (hosted[hostedKey('video', filename)]) continue;
      const mtimeMs = await mtimeOf('video', filename);
      if (mtimeMs && isAttributable(row.originInstanceId, localId, mtimeMs, row.createdAt)) out.push(candidate({ id: row.id, filename, mtimeMs }, row.originInstanceId));
    }
    return out;
  }
  const { readImageSidecar } = await import('./imageGen/sidecarStore.js');
  // The whole gallery, not only collection-referenced images (#14137).
  const filenames = (await readdir(PATHS.images, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isFile() && isSafeFilename(e.name, GALLERY_IMAGE_EXTENSIONS)).map((e) => e.name);
  const files = await mapWithConcurrency(filenames, IMAGE_SCAN_CONCURRENCY, async (filename) => {
    if (hosted[hostedKey('image', filename)]) return null;
    const { metadata } = await readImageSidecar(filename);
    const { suppliedByInstanceId, originInstanceId, createdAt } = isPlainObject(metadata) ? metadata : {};
    if (isNonBlankStr(suppliedByInstanceId) || (isNonBlankStr(originInstanceId) && originInstanceId !== localId)) return null;
    const mtimeMs = await mtimeOf('image', filename);
    return mtimeMs && isAttributable(originInstanceId, localId, mtimeMs, createdAt)
      ? candidate({ filename, mtimeMs }, originInstanceId) : null;
  });
  return files.filter(Boolean);
}

async function scanCandidates(kind, localId) {
  const nowMs = Date.now();
  const [dirMtimeMs, history] = await Promise.all([
    stat(KINDS[kind]()).then((info) => info.mtimeMs, () => null),
    kind === 'video' ? historyRevision().catch(() => null) : null,
  ]);
  const cached = scanCache.get(kind);
  if (cached && cached.until > nowMs && cached.dirMtimeMs === dirMtimeMs && cached.history === history && cached.localId === localId) {
    return cached.scan;
  }
  const scan = unattributedFiles(kind, localId).then((candidates) => ({
    candidates,
    hasUnclaimed: candidates.some((file) => !file.replacesLocal),
  })).catch((error) => {
    if (scanCache.get(kind)?.scan === scan) scanCache.delete(kind);
    throw error;
  });
  scanCache.set(kind, { until: nowMs + SCAN_RECHECK_MS, dirMtimeMs, history, localId, scan });
  return scan;
}

/** Check for local work even when the incoming holdings report is unchanged. */
export async function hasMediaOriginCandidates(kind) {
  if (!KINDS[kind]) return false;
  const localId = await resolveLocalId();
  return Boolean(localId && (await scanCandidates(kind, localId)).candidates.length);
}

// Has `peerId` answered a gallery-wide library inventory recently? Only images have one.
async function libraryReportedRecently(peerId, kind, nowMs) {
  const reports = await import('./mediaHolders.js').then((m) => m.readPeerReports()).catch(() => null);
  const at = Date.parse(reports?.[peerId]?.[kind]?.imageLibrary?.at);
  return Number.isFinite(at) && nowMs - at < LOCAL_CLAIM_RECHECK_MS;
}

/**
 * Cheap gate for the sync cycle: is the gallery-wide inventory worth asking
 * `peerId` for? Yes while anything of `kind` here has no origin, and for
 * replaceable claims naming this machine until that peer's last library answer
 * is fresh, so a failed request or an offline peer is asked again next time.
 */
export async function hasUnattributedMedia(kind, { peerId = null } = {}) {
  if (!KINDS[kind]) return false;
  const nowMs = Date.now();
  const { candidates, hasUnclaimed } = await scanCandidates(kind, await resolveLocalId());
  return hasUnclaimed || (candidates.length > 0 && isNonBlankStr(peerId) && !(await libraryReportedRecently(peerId, kind, nowMs)));
}

// Re-checked under the writer: a supplier recorded since the scan wins, and a
// claim is only replaced while it still names this machine on the same evidence.
const stillAttributable = (record, claim, localId) => !isNonBlankStr(record.suppliedByInstanceId) && (claim.replacesLocal
  ? record.originInstanceId === localId && localOriginMayBeReplaced({ mtimeMs: claim.mtimeMs, createdAt: record.createdAt })
  : !isNonBlankStr(record.originInstanceId));

// `stampOrigin: false`: the writer must not restore the claim this replaces.
const stampVideoOrigins = async (claims, localId) => {
  const byId = new Map(claims.map((c) => [c.id, c]));
  const stamped = [];
  await mutateVideoHistory((rows) => {
    let changed = false;
    const next = rows.map((row) => {
      const claim = byId.get(row?.id);
      if (!claim || row.filename !== claim.filename || !stillAttributable(row, claim, localId)) return row;
      changed = true;
      stamped.push(row.id);
      return { ...row, originInstanceId: claim.origin };
    });
    return changed ? next : HISTORY_UNCHANGED;
  }, { stampOrigin: false });
  if (stamped.length > 0) {
    scanCache.delete('video');
    emitMediaHistoryChanged({ kind: 'video', op: 'upsert', ids: stamped });
  }
  return stamped.length;
};

const stampImageOrigin = async (claim, localId) => {
  const { editImageSidecar } = await import('./imageGen/sidecarStore.js');
  const { filename, origin } = claim;
  const changed = await editImageSidecar(filename, (metadata) => {
    if (!isPlainObject(metadata) || Object.keys(metadata).length === 0 || !stillAttributable(metadata, claim, localId)) return null;
    metadata.originInstanceId = origin;
    return true;
  });
  if (changed === true) scanCache.delete('image');
  return changed === true;
};

/**
 * Stamp the origin of every unattributed file of `kind` (or replaceable claim
 * naming this machine) whose earliest holder is provable. Returns the number stamped. A file is only attributed when EVERY
 * enabled paired peer has a fresh report that examined it.
 */
export async function reconcileMediaOrigins(kind, { nowMs = Date.now() } = {}) {
  if (!KINDS[kind]) return 0;
  const localId = await resolveLocalId();
  if (!localId) return 0;
  const { candidates } = await scanCandidates(kind, localId);
  if (candidates.length === 0) return 0;
  const peers = (await getPeers().catch(() => [])).filter((p) => p?.enabled !== false && peerIsPaired(p) && isNonBlankStr(p.instanceId));
  if (peers.length === 0) return 0;
  const holdings = await import('./mediaHolders.js').then((m) => m.readPeerReports()).catch(() => null);
  if (!holdings) return 0;
  // Fresh scope reports per peer; one speaks for a file only if the peer examined its name.
  const peerScopes = peers.map((peer) => ({
    peer,
    scopes: Object.values(isPlainObject(holdings[peer.instanceId]?.[kind]) ? holdings[peer.instanceId][kind] : {})
      .filter((scope) => isPlainObject(scope?.mtimes) && Array.isArray(scope.checked))
      .map((scope) => ({ ...scope, at: Date.parse(scope.at), checked: new Set(scope.checked) }))
      .filter((scope) => nowMs - scope.at <= REPORT_MAX_AGE_MS)
      .sort((a, b) => b.at - a.at),
  }));
  const claims = [];
  for (const file of candidates) {
    const holders = [];
    let covered = true;
    for (const { peer, scopes } of peerScopes) {
      const newest = scopes.find((scope) => scope.checked.has(file.filename) || Object.hasOwn(scope.mtimes, file.filename) || completeReportCovers(scope, file.filename));
      // A peer that did not examine the file is unreported for it: nobody claims.
      if (!newest) { covered = false; break; }
      if (newest.mtimes[file.filename] !== undefined) holders.push({ peerId: peer.instanceId, mtimeMs: newest.mtimes[file.filename], mayDelete: peerMayDeleteMedia(peer) });
    }
    if (!covered) continue;
    const origin = earliestHolderOrigin({ localId, localMtimeMs: file.mtimeMs, holders });
    // A proof naming this machine leaves its own claim as it is.
    if (origin && !(file.replacesLocal && origin === localId)) claims.push({ ...file, origin });
  }
  if (claims.length === 0) return 0;
  // Cached candidates can outlive an in-place edit to the bytes or a host handoff.
  // Recheck only the files for which the peer evidence actually proves an origin.
  const hosted = await listHostedEntries();
  const current = (await mapWithConcurrency(claims, IMAGE_SCAN_CONCURRENCY, async (claim) =>
    !hosted[hostedKey(kind, claim.filename)] && await mtimeOf(kind, claim.filename) === claim.mtimeMs ? claim : null))
    .filter(Boolean);
  if (current.length !== claims.length) scanCache.delete(kind);
  if (current.length === 0) return 0;
  const stamped = kind === 'video'
    ? await stampVideoOrigins(current, localId)
    : (await mapWithConcurrency(current, IMAGE_SCAN_CONCURRENCY, (claim) => stampImageOrigin(claim, localId))).filter(Boolean).length;
  if (stamped > 0) console.log(`🧭 mediaOrigin: attributed ${stamped} ${kind}(s) to their earliest holder`);
  return stamped;
}
