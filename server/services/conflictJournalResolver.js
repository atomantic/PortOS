/**
 * Resolve entries in the non-blocking conflict journal (server/lib/conflictJournal.js).
 * Each entry archives a local version that LWW overwrote:
 *   - restore-all: re-apply the snapshot's restorable fields as a fresh edit (bumped updatedAt) so it wins LWW and re-propagates.
 *   - merge-fields: overlay only the chosen fields onto the CURRENT live record.
 *   - discard: keep the current record; mark the entry resolved.
 *
 * Writes ALWAYS go through the normal `update*` service path so updatedAt bumps and the push pipeline propagates.
 *
 * restore-all is a FAITHFUL replace ("restore your whole version"): values an edit normally merges per
 * key (universe `categories`; series `exportSettings`; Music Video `concept`, `visualSpec`, `automation`
 * and the like) are replaced wholesale, dropping keys gained since the conflict. merge-fields stays
 * ADDITIVE, so a selected `categories` unions per-key.
 */

import { existsSync } from 'node:fs';
import { ABSENT_RESTORE_VALUES, conflictJournalStore, RESTORABLE_FIELDS, RESTORE_COMPANIONS, withCurrentDiff, WRITERS_ROOM_DRAFT_BODY_CONFLICT_KIND } from '../lib/conflictJournal.js';
import { updateUniverse, ERR_NOT_FOUND as UNIVERSE_NOT_FOUND } from './universeBuilder.js';
import { updateSeries, ERR_NOT_FOUND as SERIES_NOT_FOUND, ERR_VALIDATION as SERIES_INVALID } from './pipeline/series.js';
import { updateCollection, getCollection, ERR_NOT_FOUND as COLLECTION_NOT_FOUND } from './mediaCollections.js';
import { updateIssue, ERR_NOT_FOUND as ISSUE_NOT_FOUND } from './pipeline/issues.js';
import { restoreProject as restoreCreativeDirectorProject } from './creativeDirector/local.js';
import { restoreProject as restoreMusicVideoProject } from './musicVideo/projects/projects.js';
import { restoreBoard } from './moodBoard/index.js';
import { updateWork, saveDraftBody, restoreFolder, restoreExercise } from './writersRoom/local.js';
import { restoreCommissionFeedback } from './creativeCommissions/feedbackStore.js';
import { restoreCommission } from './creativeCommissions/store.js';
import { restoreDeck } from './decks.js';
import { restoreStoryboard } from './storyboards/index.js';
import { restoreLoom } from './fableLoom/records.js';
import { updateAuthor } from './authors/index.js';
import { updateArtist } from './artists/index.js';
import { updateAlbum } from './albums/index.js';
import { updateTrack } from './tracks/index.js';
import { LIVE_ID_LISTERS } from './sharing/liveRecordIds.js';
import { codedError } from '../lib/codedError.js';
import { isSafeRecordId } from '../lib/zodCompat.js';

export const ERR_NOT_FOUND = 'CONFLICT_JOURNAL_NOT_FOUND';
export const ERR_VALIDATION = 'CONFLICT_JOURNAL_VALIDATION';
// The entry exists but its target record was tombstoned since archive time (distinct from ERR_NOT_FOUND).
export const ERR_TARGET_GONE = 'CONFLICT_TARGET_GONE';

// RESTORABLE_FIELDS is owned by conflictJournal.js so diffSummary and this validator stay in lockstep.

// `kind` selects ABSENT_RESTORE_VALUES: an `in` check alone would make restoring "no value" a silent no-op.
const pick = (obj, fields, kind) => {
  const whenAbsent = ABSENT_RESTORE_VALUES[kind] || {};
  const companions = RESTORE_COMPANIONS[kind] || {};
  const out = {};
  for (const f of fields.flatMap((field) => [field, ...(companions[field] || [])])) {
    if (obj && f in obj) out[f] = obj[f];
    else if (Object.hasOwn(whenAbsent, f)) out[f] = whenAbsent[f];
  }
  return out;
};

const store = () => conflictJournalStore();

// Kinds whose journal id lives inside another kind's record: a bible is keyed by
// its work id, a draft body by `workId/draftId`.
const WORK_OWNED_KINDS = new Set(['writersRoomCharacters', 'writersRoomPlaces', 'writersRoomObjects', WRITERS_ROOM_DRAFT_BODY_CONFLICT_KIND]);

// Flag pending entries whose record is deleted. A kind that cannot be checked
// (unknown, or its listing failed) is left unflagged: unknown is not missing.
async function flagMissingRecords(entries) {
  const listings = new Map(); // listed kind → Promise<Set<id> | null>
  const liveIds = (kind) => {
    if (!listings.has(kind)) {
      listings.set(kind, Promise.resolve()
        .then(LIVE_ID_LISTERS[kind])
        .then((ids) => new Set(ids))
        .catch((err) => {
          console.log(`🪢 conflictJournal: could not list ${kind} records, leaving them unflagged: ${err.message}`);
          return null;
        }));
    }
    return listings.get(kind);
  };
  return Promise.all(entries.map(async (entry) => {
    if (entry.status !== 'pending') return entry;
    const workOwned = WORK_OWNED_KINDS.has(entry.recordKind);
    const kind = workOwned ? 'writersRoomWork' : entry.recordKind;
    if (!Object.hasOwn(LIVE_ID_LISTERS, kind)) return entry;
    const ids = await liveIds(kind);
    const id = workOwned ? String(entry.recordId).split('/')[0] : entry.recordId;
    return ids && !ids.has(id) ? { ...entry, recordMissing: true } : entry;
  }));
}

export async function listConflicts({ status = null } = {}) {
  const all = await store().loadAll();
  const filtered = status ? all.filter((e) => e.status === status) : all;
  const sorted = filtered.map(withCurrentDiff).sort((a, b) => (b.detectedAt || '').localeCompare(a.detectedAt || ''));
  return flagMissingRecords(sorted);
}

export async function getConflict(id) {
  const entry = await store().loadOne(id);
  if (!entry) throw codedError(`Conflict entry not found: ${id}`, ERR_NOT_FOUND);
  return withCurrentDiff(entry);
}

const goneError = (kind) => codedError(`The ${kind} this conflict targets no longer exists — discard the entry.`, ERR_TARGET_GONE);

// restore* helpers return null (not throw) for a missing record; surface it as ERR_TARGET_GONE (#2686).
const restoredOrGone = (kind) => (restored) => {
  if (!restored) throw goneError(kind);
};

// Dispatch map keyed by conflict kind. Each applier receives (recordId, patch, { replace }) and applies the patch
// through the service's update or restore path. `replace` (restore-all only) makes per-key-merged fields replace
// wholesale. Parity with RESTORABLE_FIELDS is pinned by a test so a kind cannot declare restorable fields
// without an applier.
const RECORD_APPLIERS = Object.assign(Object.create(null), {
  // Mutator form bypasses the literal-patch reference-sheet guard (the snapshot is the trusted writer);
  // `replace` swaps the additive categories merge for a wholesale replace.
  universe: (id, patch, { replace }) => updateUniverse(id, () => patch, { replaceCategories: replace }),
  series: (id, patch, { replace }) => updateSeries(id, patch, { replace }),
  // A linked collection (universeId/seriesId set) locks `name` to its owner: updateCollection rejects a
  // name change, and such a "conflict" is an owner-rename cascade artifact. Drop `name` for linked
  // collections so restore still applies the editable scalars instead of 500ing.
  mediaCollection: async (id, patch) => {
    const cur = await getCollection(id, { includeDeleted: true });
    const { name: _lockedName, ...withoutName } = patch;
    const effective = (cur?.universeId || cur?.seriesId) ? withoutName : patch;
    if (Object.keys(effective).length > 0) await updateCollection(id, effective);
  },
  // These services' update* take every RESTORABLE_FIELDS key through their PATCHABLE allow-list and throw
  // NOT_FOUND for a missing/tombstoned row.
  author: (id, patch) => updateAuthor(id, patch),
  artist: (id, patch) => updateArtist(id, patch),
  album: (id, patch) => updateAlbum(id, patch),
  track: (id, patch) => updateTrack(id, patch),
  // updateIssue merges `stages` per-key, but `sanitizeStages` seeds a CLOSED stage-id set with complete
  // shapes, so the snapshot always carries every stage and its value wins: restore-all equals a wholesale
  // replace without a flag. (`runHistory` is intentionally recomputed, not rolled back.)
  issue: (id, patch) => updateIssue(id, patch),
  // Wholesale values under the same guards as an edit (running Video production, status); rejects a
  // tombstoned row (generic 'NOT_FOUND').
  creativeDirectorProject: (id, patch) => restoreCreativeDirectorProject(id, patch),
  // restoreBoard applies name/description/items wholesale (the route's applyBoardPatch skips items[]).
  moodBoard: (id, patch) => restoreBoard(id, patch),
  // Not the edit path, which merges sub-fields and re-derives marks and style snapshots.
  musicVideoProject: (id, patch, { replace }) => restoreMusicVideoProject(id, patch, { replace })
    .then(({ effects }) => ({ restoreEffects: effects })),
  writersRoomCharacters: (id, patch) => restoreBible(id, 'writersRoomCharacters', patch),
  writersRoomPlaces: (id, patch) => restoreBible(id, 'writersRoomPlaces', patch),
  writersRoomObjects: (id, patch) => restoreBible(id, 'writersRoomObjects', patch),
  [WRITERS_ROOM_DRAFT_BODY_CONFLICT_KIND]: (recordId, patch) => {
    const [workId, draftId, ...rest] = recordId.split('/');
    if (!workId || !draftId || rest.length > 0 || typeof patch.body !== 'string') {
      throw codedError('Invalid Writers Room draft-body conflict', ERR_VALIDATION);
    }
    return saveDraftBody(workId, patch.body, { draftId });
  },
  // updateWork applies the RESTORABLE_FIELDS set through its allow-list and liveMode partial merge.
  // Draft-version structure and prose bodies are file-primary + lineage-managed, so not restorable here.
  writersRoomWork: (id, patch) => updateWork(id, patch),
  // Merges name/parentId/sortOrder and bumps updatedAt so the restore wins the next LWW and re-pushes.
  writersRoomFolder: (id, patch) => restoreFolder(id, patch),
  // Merges sprint fields (appendedText + config) and stamps updatedAt so the restore wins the next LWW.
  writersRoomExercise: (id, patch) => restoreExercise(id, patch),
  // Merges rating/note/tags, un-tombstones, bumps updatedAt.
  commissionFeedback: (id, patch) => restoreCommissionFeedback(id, patch).then(restoredOrGone('commissionFeedback')),
  // Merges brief fields, un-tombstones, bumps updatedAt; machine-local schedule/runs/assignment are kept.
  creativeCommission: (id, patch) => restoreCommission(id, patch).then(restoredOrGone('creativeCommission')),
  // Merges style-guide/identity fields, un-tombstones, bumps updatedAt. Null = hard-pruned by the tombstone sweep.
  deck: (id, patch) => restoreDeck(id, patch).then(restoredOrGone('deck')),
  // Overlays authored fields, un-tombstones, bumps updatedAt. Null = already hard-pruned.
  storyboard: (id, patch) => restoreStoryboard(id, patch).then(restoredOrGone('storyboard')),
  // Restore through the normal loom mutation path so the edit is sanitized, timestamped, and re-pushed.
  fableLoom: (id, patch) => restoreLoom(id, patch),
});

export const __SUPPORTED_CONFLICT_KINDSForTests = Object.freeze(Object.keys(RECORD_APPLIERS));

async function restoreBible(recordId, kind, patch) {
  const { restoreWorkBible, BIBLE_CONFLICT_KINDS } = await import('./writersRoom/bibleSync.js');
  const bibleKind = Object.keys(BIBLE_CONFLICT_KINDS).find((key) => BIBLE_CONFLICT_KINDS[key] === kind);
  return restoreWorkBible(recordId, bibleKind, patch);
}

const GONE_CODES = new Set([UNIVERSE_NOT_FOUND, SERIES_NOT_FOUND, COLLECTION_NOT_FOUND, ISSUE_NOT_FOUND,
  // Creative Director/music-video/author/artist/album/track updates throw a generic 'NOT_FOUND' when the row is missing or tombstoned.
  'NOT_FOUND']);

async function applyToRecord(kind, recordId, patch, { replace = false } = {}) {
  const applier = RECORD_APPLIERS[kind];
  if (!applier) throw codedError(`Unsupported conflict kind: ${kind}`, ERR_VALIDATION);
  // The target may have been tombstoned since archive time; map the services' not-found codes to
  // ERR_TARGET_GONE so the route returns a clean 409 instead of a 500.
  try {
    // Only an applier with something to report answers `restoreEffects`; the rest answer the record.
    return (await applier(recordId, patch, { replace }))?.restoreEffects ?? {};
  } catch (err) {
    if (GONE_CODES.has(err?.code)) throw goneError(kind);
    // A series refusal (a locked arc's design) is the user's to act on, not a server fault.
    if (err?.code === SERIES_INVALID) throw codedError(err.message, ERR_VALIDATION);
    throw err;
  }
}

/**
 * Resolve a conflict entry. `action` ∈ restore-all | merge-fields | discard.
 * `fields` (merge-fields only) selects which snapshot fields to overlay.
 */
export async function resolveConflict(id, { action, fields = [] } = {}) {
  const entry = await getConflict(id);
  if (entry.status !== 'pending') throw codedError(`Conflict already ${entry.status}`, ERR_VALIDATION);
  const allowed = RESTORABLE_FIELDS[entry.recordKind];
  if (!allowed) throw codedError(`Unsupported conflict kind: ${entry.recordKind}`, ERR_VALIDATION);
  const snapshot = entry.localSnapshot || {};

  let restoreEffects = {};
  if (action === 'restore-all') {
    // Faithful restore: replace the keyed fields (universe categories) wholesale.
    restoreEffects = await applyToRecord(entry.recordKind, entry.recordId, pick(snapshot, allowed, entry.recordKind), { replace: true });
  } else if (action === 'merge-fields') {
    if (!Array.isArray(fields) || fields.length === 0) {
      throw codedError('merge-fields requires a non-empty `fields` array', ERR_VALIDATION);
    }
    const invalid = fields.filter((f) => !allowed.includes(f));
    if (invalid.length) throw codedError(`Not restorable: ${invalid.join(', ')}`, ERR_VALIDATION);
    restoreEffects = await applyToRecord(entry.recordKind, entry.recordId, pick(snapshot, fields, entry.recordKind));
  } else if (action !== 'discard') {
    throw codedError(`Unknown resolution action: ${action}`, ERR_VALIDATION);
  }

  const resolved = { ...entry, status: 'resolved', resolution: action, resolvedAt: new Date().toISOString() };
  await store().saveOne(id, resolved);
  console.log(`🪢 conflictJournal: resolved ${id.slice(0, 12)} via ${action}`);
  // Answered to the caller, not journaled: it describes this request.
  return Object.keys(restoreEffects).length ? { ...resolved, restoreEffects } : resolved;
}

/** Permanently remove a journal entry (the "dismiss / clear" action). */
export async function deleteConflict(id) {
  // Validate the id BEFORE it reaches recordDir(id), or it becomes a path-traversal existence oracle.
  if (!isSafeRecordId(id)) throw codedError(`Conflict entry not found: ${id}`, ERR_NOT_FOUND);
  // Don't gate on getConflict(): a corrupt entry would 404 and become undeletable. Check raw directory existence (deleteOne is idempotent).
  if (!existsSync(store().recordDir(id))) throw codedError(`Conflict entry not found: ${id}`, ERR_NOT_FOUND);
  await store().deleteOne(id);
  return { id, deleted: true };
}
