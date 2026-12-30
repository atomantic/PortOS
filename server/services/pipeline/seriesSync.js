/**
 * Pipeline — Series federation LWW sync merge, additive-field preservation,
 * id listings, and tombstone garbage collection.
 *
 * Extracted from `series.js` (#21780).
 */

import { sanitizeArc } from '../../lib/story/storyArc.js';
import { compareNewerWins } from '../../lib/lwwTimestamp.js';
import { stampRestoredRecord } from '../../lib/peer/restoredRecordStamp.js';
import {
  maybeJournalBeforeOverwrite, setSyncBaseHash, contentHashForRecord, flushBaseHashes,
  deleteSyncBaseHash, withBaseHashFlushBatch,
} from '../../lib/conflictJournal.js';
import { getCommittedBatchIds } from '../../lib/dualCollectionStore.js';
import { emitRecordDeleted } from '../sharing/recordEvents.js';
import { unlinkCollectionsForSeries } from '../mediaCollections.js';
import { isStr } from '../../lib/textUtils.js';
import { seriesStore as store, sanitizeSeries, SERIES_ID_RE } from './seriesSanitize.js';

const SYNC_BATCH_CHUNK_SIZE = 100;

/**
 * Cascade orphan cleanup for a series whose soft-delete arrived via peer
 * sync. Mirrors the post-queue cleanup in deleteSeries so a synced delete on
 * the receiver leaves the same orphan-free state as a local delete.
 */
async function cascadeDeleteSideEffects(id) {
  await unlinkCollectionsForSeries(id).catch((err) => {
    console.error(`❌ unlink media collections for synced-delete series ${id} failed: ${err?.message || err}`);
  });
  emitRecordDeleted('series', id);
}

// Top-level additive content fields whose ABSENCE in a remote payload must not
// erase a locally-authored value. `sanitizeSeries` collapses an absent key to
// the same null/[]/'' as an explicit clear, so on the sync-merge path we
// consult the RAW remote payload to tell the two apart: key absent → preserve
// local; key present (even null/empty) → honor the intentional clear. Mirrors
// the `universeId` hierarchy guard. See issue #1361.
const ADDITIVE_SERIES_FIELDS = ['arc', 'seasons', 'styleGuide', 'styleNotes', 'characterArcs', 'factReference', 'factCritical', 'editorialCheckConfig', 'severityWeights', 'blockingSeverities', 'exportSettings', 'imageMode', 'imageModelId'];
// Additive sub-fields nested inside `arc`. A peer that predates these (readerMap
// shipped at schema v2, tickingClock at #1289/v3, foreshadowing at #2172/v10)
// still sends an `arc` object — just without these keys — so the erasure for
// them happens one level down. (The v10 gate rejects OLDER peers; this list
// additionally guards a SAME-version peer whose arc simply omits the key.)
const ADDITIVE_ARC_FIELDS = ['readerMap', 'tickingClock', 'foreshadowing', 'seriesDesign'];

const keyAbsent = (obj, key) => !obj || typeof obj !== 'object' || !(key in obj) || obj[key] === undefined;

/**
 * Re-inject locally-authored additive fields into a freshly-sanitized remote
 * record when the RAW remote payload omitted the key entirely. Mutates and
 * returns `sanitized`. Skips tombstones (a deleted record carries no content to
 * protect). Operates both at the top level and on the additive sub-fields nested
 * inside `arc`. An explicitly-present null/empty from an up-to-date peer is left
 * untouched so an intentional clear still applies. See issue #1361.
 */
export const preserveAbsentAdditiveFields = (sanitized, rawRemote, local) => {
  if (!sanitized || sanitized.deleted || !local || typeof local !== 'object') return sanitized;
  for (const field of ADDITIVE_SERIES_FIELDS) {
    if (keyAbsent(rawRemote, field)) sanitized[field] = local[field];
  }
  // An older arc containing no remaining identifying fields sanitizes to null.
  // Recover authored design before the nested merge so omission still preserves it.
  if (!sanitized.arc && rawRemote.arc && typeof rawRemote.arc === 'object'
    && keyAbsent(rawRemote.arc, 'seriesDesign') && local.arc?.seriesDesign) {
    sanitized.arc = sanitizeArc({ ...rawRemote.arc, seriesDesign: local.arc.seriesDesign });
  }
  // Nested arc sub-fields: only when the remote DID send an `arc` object (so the
  // top-level preserve above didn't already restore the whole arc) and both the
  // sanitized result and the local record carry an arc object to merge into.
  if (!keyAbsent(rawRemote, 'arc')
    && sanitized.arc && typeof sanitized.arc === 'object'
    && local.arc && typeof local.arc === 'object') {
    for (const sub of ADDITIVE_ARC_FIELDS) {
      if (keyAbsent(rawRemote.arc, sub)) sanitized.arc[sub] = local.arc[sub];
    }
  }
  return sanitized;
};

/**
 * Sync-orchestrator entry point. Merges a remote peer's series array into
 * local state through per-record collection-store queues. Each incoming record
 * passes through `sanitizeSeries` for shape enforcement. LWW by `updatedAt`;
 * returns `{ applied, count }` where `count` is the number of series actually
 * changed/added.
 */
export async function mergeSeriesFromSync(remoteSeries, { source = { via: 'sync', peerId: null } } = {}) {
  if (!Array.isArray(remoteSeries)) return { applied: false, count: 0 };
  const s = store();
  const validRemotes = remoteSeries.filter(
    (remote) => remote && typeof remote === 'object' && isStr(remote.id) && SERIES_ID_RE.test(remote.id),
  );
  // Series IDs that transitioned to deleted via this merge — cascade fires
  // after the write queue releases (mirrors local-delete contract).
  //
  // Edit-merges (no delete-transition) DO NOT call `emitRecordUpdated` here —
  // see `mergeUniversesFromSync` for the rationale (the Stage 2 per-record
  // peer-sync push owns sync-time edit emits).
  const transitionedToDeleted = [];
  let changed = 0;
  try {
    for (let start = 0; start < validRemotes.length; start += SYNC_BATCH_CHUNK_SIZE) {
      const chunk = validRemotes.slice(start, start + SYNC_BATCH_CHUNK_SIZE);
      const chunkIds = [...new Set(chunk.map((r) => r.id))];
      await s.queueRecordBatch(chunkIds, async () => {
        const initialById = await s.loadMany(chunkIds);
        const currentById = new Map(initialById);
        const toWrite = new Map();
        let chunkChanged = 0;
        const chunkDeleted = new Set();
        for (const remote of chunk) {
          const sanitized = sanitizeSeries(remote);
          if (!sanitized) continue;
          // Strip inbound `ephemeral` — see mergeUniversesFromSync.
          if ('ephemeral' in sanitized) delete sanitized.ephemeral;
          // Strip inbound `importDraft` (issue #727) — local-only GC marker; a peer
          // must not be able to mark our records GC-eligible.
          if ('importDraft' in sanitized) delete sanitized.importDraft;
          const local = currentById.get(sanitized.id) ?? null;
          if (!local) {
            // See universeBuilder.mergeUniversesFromSync — no local means no
            // cascade work, regardless of inbound tombstone state.
            currentById.set(sanitized.id, sanitized);
            toWrite.set(sanitized.id, sanitized);
            chunkChanged++;
          } else if (local.ephemeral === true) {
            // Local-ephemeral series are immune to inbound merges. See
            // mergeUniversesFromSync for the contract.
            continue;
          } else if (compareNewerWins(sanitized.updatedAt, local.updatedAt)) {
            // As sent: the restores below write into the record and its arc.
            const received = { ...sanitized, arc: sanitized.arc && { ...sanitized.arc } };
            // Hierarchy invariant on the sync path: an older peer (or a peer that
            // cleared the link before the rule shipped) can push a newer series
            // payload with universeId:null. updateSeries refuses to unlink, but
            // this merge writes directly — so preserve the local link here too,
            // or LWW would silently orphan a linked series. A *move* to a
            // different non-empty universe still applies. Mirrors the importer's
            // mergeOne guard.
            if (!sanitized.deleted && !sanitized.universeId && local.universeId) {
              sanitized.universeId = local.universeId;
            }
            // Additive content fields: a behind/legacy peer (or one that never
            // authored the field) pushes a newer payload that simply OMITS the
            // key. `sanitizeSeries` already flattened that absence to null/[]/'',
            // so re-inject the local value from the raw remote payload — otherwise
            // LWW silently erases styleGuide/readerMap/tickingClock/styleNotes/
            // seasons. An explicit null/empty from an up-to-date peer still
            // applies. See issue #1361.
            preserveAbsentAdditiveFields(sanitized, remote, local);
            const stored = stampRestoredRecord('series', sanitized, received);
            currentById.set(stored.id, stored);
            toWrite.set(stored.id, stored);
            if (sanitized.deleted && !local.deleted) chunkDeleted.add(sanitized.id);
            else if (!sanitized.deleted) chunkDeleted.delete(sanitized.id);
            chunkChanged++;
          }
        }
        if (toWrite.size === 0) return;
        for (const [id, stored] of toWrite) {
          const initialLocal = initialById.get(id) ?? null;
          if (initialLocal) {
            // Non-blocking conflict journal — archive the losing local version on
            // a true 3-way divergence; base hash is stamped only after durable write. Never throws.
            await maybeJournalBeforeOverwrite({ kind: 'series', id, local: initialLocal, remote: stored, source, stampBase: false });
          }
        }
        const finalizeWritten = async (writtenIds) => {
          for (const id of writtenIds) {
            const rec = toWrite.get(id);
            if (!rec) continue;
            await setSyncBaseHash('series', id, contentHashForRecord('series', rec));
            if (chunkDeleted.has(id)) transitionedToDeleted.push(id);
          }
        };
        try {
          await s.saveManyNow(toWrite);
        } catch (err) {
          const committedIds = getCommittedBatchIds(err);
          if (committedIds.length > 0) await finalizeWritten(committedIds);
          throw err;
        }
        // Stamp base hashes only after durable persistence succeeds.
        await finalizeWritten([...toWrite.keys()]);
        changed += chunkChanged;
      });
    }
  } finally {
    await flushBaseHashes();
    for (const id of transitionedToDeleted) {
      await cascadeDeleteSideEffects(id);
    }
  }
  return changed === 0 ? { applied: false, count: 0 } : { applied: true, count: changed };
}

/**
 * Series id listers for the tombstone-sweep's orphan resolvers
 * (server/services/sharing/tombstoneGc.js). Both are id-only projections — no
 * record hydration, no sanitize — so a sweep that only checks set membership
 * never pays for a series' JSONB body, let alone every one of them.
 *
 * `listLiveIds` excludes tombstones (LIVE_ID_LISTERS — a record stops
 * protecting its base hash once tombstoned); `listIds` includes them
 * (ALL_ID_LISTERS — a tombstone still owns its peer subscription until the
 * record is hard-deleted).
 */
export async function listLiveIds() {
  return store().listLiveIds();
}
export async function listIds() {
  return store().listIds();
}

/**
 * Garbage-collect series tombstones older than `beforeMs`. See
 * `pruneTombstonedUniverses` in universeBuilder.js for the contract — the
 * caller owns the ack-cursor + grace-period math and just tells us the
 * cutoff timestamp. Tombstones with unparseable `deletedAt` are kept.
 */
export async function pruneTombstonedSeries(beforeMs) {
  if (!Number.isFinite(beforeMs)) return { pruned: 0 };
  const s = store();
  // Id-only candidate scan — SQL projection on Postgres, hydrate+filter on the
  // file escape hatch. The sweep almost never finds a tombstone, so this must
  // not pay for every series' JSONB body just to find zero candidates.
  const candidates = await s.listTombstoneIdsBefore(beforeMs);
  if (candidates.length === 0) return { pruned: 0 };
  // Re-check the tombstone status INSIDE each sorted batch queue. A concurrent
  // mergeSeriesFromSync could have un-deleted a record (newer remote
  // `updatedAt`, `deleted: false`) between our out-of-queue snapshot and the
  // queued delete; without the re-check we'd rm -rf a freshly un-deleted
  // record. Uses deleteManyNow inside queueRecordBatch to avoid re-entrancy.
  let pruned = 0;
  await withBaseHashFlushBatch(async () => {
    for (let start = 0; start < candidates.length; start += SYNC_BATCH_CHUNK_SIZE) {
      const chunk = candidates.slice(start, start + SYNC_BATCH_CHUNK_SIZE);
      try {
        const removedIds = await s.queueRecordBatch(chunk, async () => {
          const loaded = await s.loadMany(chunk);
          const toDelete = [];
          for (const id of chunk) {
            const fresh = loaded.get(id);
            if (!fresh?.deleted) continue; // un-deleted between snapshot and queue
            const t = Date.parse(fresh.deletedAt || '');
            if (!Number.isFinite(t) || t >= beforeMs) continue;
            toDelete.push(id);
          }
          if (toDelete.length === 0) return [];
          try {
            await s.deleteManyNow(toDelete);
          } catch (err) {
            const committedIds = getCommittedBatchIds(err);
            for (const id of committedIds) await deleteSyncBaseHash('series', id);
            pruned += committedIds.length;
            throw err;
          }
          for (const id of toDelete) await deleteSyncBaseHash('series', id);
          return toDelete;
        });
        pruned += removedIds.length;
      } catch (err) {
        console.log(`⚠️ pruneTombstonedSeries: delete failed: ${err?.message || err}`);
      }
    }
  });
  return { pruned };
}
