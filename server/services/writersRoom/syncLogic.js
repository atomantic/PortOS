import { isTimelineImportWorkId } from '../../lib/film/timelineImportIdentity.js';
/**
 * Writers Room — pure record transforms for cross-peer federation (#1565).
 *
 * Works federate via the per-record peer-sync push pipeline (record kind
 * `writersRoomWork`, sync category `writersRoomWorks`). A federated work record IS
 * the manifest local.js round-trips: metadata + active-draft pointer + version
 * history (`drafts[]` metadata). Draft PROSE BODIES stay file-primary
 * (`works/<workId>/drafts/<draftId>.md`) and replicate separately as assets via
 * the body manifest in sync.js.
 *
 * Storage-agnostic so the PostgreSQL backend (db.js) and the file backend
 * (store.js) can't drift in sanitizing or LWW-merging an incoming work. Mirrors
 * creativeDirector/projectsLogic.js.
 */

import { compareNewerWins, parseTsMs } from '../../lib/lwwTimestamp.js';
import { stampRestoredRecord } from '../../lib/peer/restoredRecordStamp.js';
import { sanitizeSoftDeleteFields, stripLocalFilmAudioCandidates } from '../../lib/syncWire.js';
import { WORK_ID_RE, DRAFT_ID_RE, FOLDER_ID_RE, EXERCISE_ID_RE } from './_shared.js';
import { isStr } from '../../lib/textUtils.js';
import { isSafeHref } from '../../lib/isSafeHref.js';
import { filmIngredientRatingsSchema, isFilmPosterFile } from '../../lib/writersRoomValidation.js';
import { finishingWireVersion, soundtrackWireVersion } from '../../lib/film/soundtrack/wireVersion.js';

// The peer-sync record kind + the asset kind its draft bodies ride. Exported so
// peerSync.js / sync.js reference one source of truth instead of bare strings.
export const WRITERS_ROOM_WORK_KIND = 'writersRoomWork';
export const WRITERS_ROOM_DRAFT_ASSET_KIND = 'writers-room-draft';
// Folders + exercises federate too (#1645): body-less records (no `.md`, no asset
// manifest), so the same per-record LWW push minus the draft-body machinery.
export const WRITERS_ROOM_FOLDER_KIND = 'writersRoomFolder';
export const WRITERS_ROOM_EXERCISE_KIND = 'writersRoomExercise';

/**
 * Normalize a raw work manifest into the canonical stored shape for a sync
 * round-trip. Null for a non-object or an id-less record (the drop-on-the-floor
 * contract every sanitizer shares). The work body is passed through verbatim;
 * the LWW key (`updatedAt`) and soft-delete trio are normalized so the wire/hash
 * shape is stable. Mirrors `sanitizeProjectForSync`.
 */
export function sanitizeWorkForSync(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // The id is a filesystem path segment (works/<id>/...): drop a peer-supplied id
  // failing WORK_ID_RE BEFORE merge/persist instead of throwing in saveManifest.
  if (!isStr(raw.id) || !WORK_ID_RE.test(raw.id) || isTimelineImportWorkId(raw.id) || raw.timelineImport) return null;
  const createdAt = isStr(raw.createdAt) ? raw.createdAt : new Date().toISOString();
  const updatedAt = isStr(raw.updatedAt) ? raw.updatedAt : createdAt;
  const { deleted, deletedAt } = sanitizeSoftDeleteFields(raw);
  // Draft-version ids are ALSO filesystem path segments, so ALWAYS normalize to a
  // filtered array (drop drafts whose id isn't DRAFT_ID_RE-valid; coerce a
  // missing/non-array `drafts` to []) or a malformed payload persists a work whose
  // body read throws in wrDraftPath(). Clamp the active pointer to a surviving
  // draft (or null). A no-op for legitimate works.
  const out = { ...raw, createdAt, updatedAt, deleted, deletedAt };
  const draftsArray = Array.isArray(raw.drafts) ? raw.drafts : [];
  out.drafts = draftsArray.filter((d) => d && typeof d === 'object' && isStr(d.id) && DRAFT_ID_RE.test(d.id));
  // releaseUrl renders as a link and is additive (an older peer keeps it as an unread field), so a peer value that is not http(s) is dropped, not rejected.
  if ('releaseUrl' in out && (!isSafeHref(out.releaseUrl) || out.releaseUrl.length > 500)) delete out.releaseUrl;
  // The Mood Board / universe links are bare ids (#25023): keep a well-formed string, drop anything else so a peer cannot ship an object or a blob.
  for (const key of ['moodBoardId', 'universeId']) {
    if (key in out && (!isStr(out[key]) || !out[key].trim() || out[key].length > 100)) delete out[key];
  }
  // posterFile names a gallery file the image routes serve, so a peer value that is not a plain image filename is dropped.
  if ('posterFile' in out && !isFilmPosterFile(out.posterFile)) delete out.posterFile;
  if ('filmIngredientRatings' in out && !filmIngredientRatingsSchema.safeParse(out.filmIngredientRatings).success) delete out.filmIngredientRatings;
  const ids = new Set(out.drafts.map((d) => d.id));
  out.activeDraftVersionId = isStr(raw.activeDraftVersionId) && ids.has(raw.activeDraftVersionId)
    ? raw.activeDraftVersionId
    : (out.drafts[0]?.id ?? null);
  return out;
}

/**
 * LWW merge decision for one incoming work record against the local copy (mirrors
 * `mergeProjectRecord` in creativeDirector/projectsLogic.js): the remote is
 * sanitized (malformed → `next: null`); no local → insert verbatim; both present →
 * newer `updatedAt` wins (`compareNewerWins`: unparseable-loses, tie → local),
 * tombstones included. The winner's manifest is taken whole, with two exceptions when
 * both copies are live: a remote win keeps what the sender's wire version cannot hold
 * (`keepFieldsSenderOmitted`; no version counts as 0) and is then stamped past the
 * sender, and draft versions combine by id (`combineDraftVersions`). Returns
 * `{ next, inserted, remoteWins, combined, changed }`: `combined` means `next` holds
 * versions one side lacked, so the caller must push it back; `changed` is false when
 * `next` is byte-identical to local, and can be true when local wins.
 */
export function mergeWorkRecord(local, remoteRaw, { senderSchemaVersions = null } = {}) {
  const remote = sanitizeWorkForSync(stripLocalFilmAudioCandidates(remoteRaw));
  if (!remote) return { next: null, inserted: false, remoteWins: false, changed: false };
  if (!local) return { next: remote, inserted: true, remoteWins: true, changed: true };
  const remoteWins = compareNewerWins(remote.updatedAt, local.updatedAt);
  // The remote arrives wire-stripped of `liveMode.usage`/`renderUsage` (local-only
  // daily budgets, see sanitizeRecordForWire). When the remote wins, carry the
  // RECEIVER's counters onto it so a peer's edit doesn't reset this machine's budget.
  let winner = remoteWins ? preserveLocalLiveCounters(remote, local) : local;
  if (remoteWins) {
    if (!local.deleted && !winner.deleted) {
      const received = { ...winner };
      keepFieldsSenderOmitted(winner, remoteRaw, local, Number(senderSchemaVersions?.writersRoomWorks) || 0);
      winner = stampRestoredRecord('writersRoomWork', winner, received);
    }
    // A peer edit must never restore a consumed preview or clear a running local task.
    const candidates = new Map((local.drafts ?? []).filter(draft => draft.audioCue).map(draft => [draft.id, draft.audioCue]));
    winner.drafts = winner.drafts.map(draft => candidates.has(draft.id) ? { ...draft, audioCue: candidates.get(draft.id) } : draft);
  }
  const next = combineDraftVersions(winner, local, remote);
  const changed = JSON.stringify(next) !== JSON.stringify(local);
  return { next, inserted: false, remoteWins, combined: next !== winner, changed };
}

// The order the PostgreSQL backend reads versions back in, so both backends and both peers store one list.
function byCreation(a, b) {
  const [aMs, bMs] = [a, b].map((draft) => parseTsMs(draft.createdAt) ?? Infinity);
  if (aMs !== bMs) return aMs < bMs ? -1 : 1;
  return a.id < b.id ? -1 : 1;
}

/**
 * Add the draft versions only the losing side has to the winner. PortOS has no action
 * that deletes one version, so a version missing from a live copy was never received
 * there; it was not removed (#25324). Returns `winner` itself when it already holds
 * every version, or when either side is a tombstone.
 */
function combineDraftVersions(winner, local, remote) {
  if (local.deleted === true || remote.deleted) return winner;
  const loser = winner === local ? remote : local;
  const held = new Set((winner.drafts ?? []).map((draft) => draft.id));
  const missing = (loser.drafts ?? []).filter((draft) => !held.has(draft.id));
  if (missing.length === 0) return winner;
  // A peer's edit must not switch this machine away from a version the peer has never seen.
  const keepLocalActive = loser === local && missing.some((draft) => draft.id === local.activeDraftVersionId);
  return {
    ...winner,
    drafts: [...(winner.drafts ?? []), ...missing].sort(byCreation),
    activeDraftVersionId: keepLocalActive
      ? local.activeDraftVersionId
      : (winner.activeDraftVersionId ?? loser.activeDraftVersionId),
    // Just past both sides rather than the current time, so the combined record beats both
    // but not a real edit another machine made since. The random part stops two machines that
    // combine at once from choosing the same time, a tie neither would accept. It stays under
    // the push debounce, so the sender's next edit is still newer.
    updatedAt: new Date(
      Math.max(parseTsMs(local.updatedAt) ?? 0, parseTsMs(remote.updatedAt) ?? 0) + 1 + Math.floor(Math.random() * 1000),
    ).toISOString(),
  };
}

// Per work key, the writersRoomWorks wire version from which a sender's omission means "cleared".
const WORK_KEPT_WHEN_OMITTED = { posterFile: 2, moodBoardId: 3, universeId: 3, filmIngredientRatings: 12 };

/**
 * Put back onto a winning remote what its sender could not have held: the newer
 * work keys it omitted (`raw` is the work as received) and each draft soundtrack
 * or finishing that needs a newer version than the sender's. Drafts match by id; one the
 * remote lacks is added back by `combineDraftVersions`.
 */
function keepFieldsSenderOmitted(next, raw, local, senderVersion) {
  for (const [key, clearsFrom] of Object.entries(WORK_KEPT_WHEN_OMITTED)) {
    if (senderVersion < clearsFrom && !Object.hasOwn(raw, key) && Object.hasOwn(local, key)) next[key] = local[key];
  }
  const newer = new Map((local.drafts ?? []).map((draft) => [draft.id, {
    ...(draft.soundtrack && soundtrackWireVersion(draft.soundtrack) > senderVersion ? { soundtrack: draft.soundtrack } : {}),
    ...(draft.finishing && finishingWireVersion(draft.finishing) > senderVersion ? { finishing: draft.finishing } : {}),
  }]));
  next.drafts = next.drafts.map((draft) => ({ ...draft, ...newer.get(draft.id) }));
}

/** Re-attach the receiver's local-only live-mode counters onto a winning remote. */
function preserveLocalLiveCounters(remote, local) {
  const localLive = local?.liveMode;
  if (!localLive || typeof localLive !== 'object' || Array.isArray(localLive)) return remote;
  const carried = {};
  if (localLive.usage !== undefined) carried.usage = localLive.usage;
  if (localLive.renderUsage !== undefined) carried.renderUsage = localLive.renderUsage;
  if (Object.keys(carried).length === 0) return remote;
  return { ...remote, liveMode: { ...(remote.liveMode || {}), ...carried } };
}

/**
 * The draft-version → file-body asset references a work carries, one per draft
 * whose id + work id are valid path segments. Pure: sync.js hashes the on-disk
 * `.md` per entry, and the receiver resolves `{ workId, draftId }` to
 * `works/<workId>/drafts/<draftId>.md`. Skips malformed ids so a corrupt manifest
 * can't smuggle a path-traversal filename into the asset pull.
 */
export function draftAssetEntries(work) {
  const drafts = Array.isArray(work?.drafts) ? work.drafts : [];
  const workId = work?.id;
  if (!isStr(workId) || !WORK_ID_RE.test(workId) || isTimelineImportWorkId(workId)) return [];
  const out = [];
  for (const d of drafts) {
    const draftId = d?.id;
    if (!isStr(draftId) || !DRAFT_ID_RE.test(draftId)) continue;
    out.push({ workId, draftId });
  }
  return out;
}

// ---------- folders + exercises (body-less records) ----------

/**
 * LWW merge decision for a body-less record (folder/exercise): same contract as
 * `mergeWorkRecord` minus the live-counter carry-forward. The remote is sanitized
 * (drop-on-floor → `next: null`), a missing local inserts, otherwise newer
 * `updatedAt` wins. Whole-record overwrite, hashed in full by `contentHashForRecord`.
 */
function mergeBodylessRecord(local, remoteRaw, sanitize) {
  const remote = sanitize(remoteRaw);
  if (!remote) return { next: null, inserted: false, remoteWins: false, changed: false };
  if (!local) return { next: remote, inserted: true, remoteWins: true, changed: true };
  // Derive the LOCAL lww key through the SAME sanitizer as the remote so the compare
  // is symmetric: exercises may carry no stored `updatedAt`, and an undefined local
  // key would lose to ANY parseable remote, letting a STALE push clobber a newer
  // local. Falls back to the raw key defensively.
  const localKey = sanitize(local)?.updatedAt ?? local.updatedAt;
  const remoteWins = compareNewerWins(remote.updatedAt, localKey);
  const next = remoteWins ? remote : local;
  const changed = JSON.stringify(next) !== JSON.stringify(local);
  return { next, inserted: false, remoteWins, changed };
}

/**
 * Normalize a raw folder into the canonical stored shape for a sync round-trip.
 * Drops a non-object or a record without a usable `wr-folder-` id. The body
 * passes through verbatim; the LWW key + soft-delete trio are normalized so the
 * wire/hash shape is stable.
 */
export function sanitizeFolderForSync(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!isStr(raw.id) || !FOLDER_ID_RE.test(raw.id)) return null;
  const createdAt = isStr(raw.createdAt) ? raw.createdAt : new Date().toISOString();
  const updatedAt = isStr(raw.updatedAt) ? raw.updatedAt : createdAt;
  const { deleted, deletedAt } = sanitizeSoftDeleteFields(raw);
  return { ...raw, createdAt, updatedAt, deleted, deletedAt };
}

/**
 * Normalize a raw exercise into the canonical stored shape for a sync round-trip.
 * Drops a non-object or a record without a usable `wr-ex-` id. Exercises predate
 * federation and carry no `updatedAt`/`createdAt`, so both derive from existing
 * timestamps (`startedAt` is creation; `finishedAt ?? startedAt` the last
 * mutation) for a stable LWW key. The soft-delete trio is normalized for the
 * tombstone-aware merge.
 */
export function sanitizeExerciseForSync(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!isStr(raw.id) || !EXERCISE_ID_RE.test(raw.id)) return null;
  const createdAt = isStr(raw.createdAt) ? raw.createdAt
    : (isStr(raw.startedAt) ? raw.startedAt : new Date().toISOString());
  const updatedAt = isStr(raw.updatedAt) ? raw.updatedAt
    : (isStr(raw.finishedAt) ? raw.finishedAt : createdAt);
  const { deleted, deletedAt } = sanitizeSoftDeleteFields(raw);
  return { ...raw, createdAt, updatedAt, deleted, deletedAt };
}

/** LWW merge decision for one incoming folder record. */
export function mergeFolderRecord(local, remoteRaw) {
  return mergeBodylessRecord(local, remoteRaw, sanitizeFolderForSync);
}

/** LWW merge decision for one incoming exercise record. */
export function mergeExerciseRecord(local, remoteRaw) {
  return mergeBodylessRecord(local, remoteRaw, sanitizeExerciseForSync);
}
