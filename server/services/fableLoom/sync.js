/**
 * FableLoom federated sync entrypoints — merge records received from a peer and
 * hard-prune tombstones once the shared federation GC computes a safe cutoff.
 */

import { compareNewerWins } from '../../lib/lwwTimestamp.js';
import { stampRestoredRecord } from '../../lib/peer/restoredRecordStamp.js';
import { contentHashForRecord, deleteSyncBaseHash, flushBaseHashes, maybeJournalBeforeOverwrite, setSyncBaseHash, withBaseHashFlushBatch } from '../../lib/conflictJournal.js';
import { deleteRaw, isValidLoomId, listTombstoneIdsBefore, queueLoomWrite, readRaw, writeRaw } from './store.js';
import { preserveLegacyReplayEvidence, preserveLegacyVisualProduction } from './legacySyncPreserve.js';
import { sanitizeLoom } from './sanitize.js';
import { emitRecordInvalidated } from '../sharing/recordEvents.js';

/**
 * Merge FableLoom records received from a federated peer. Records are
 * sanitized before persistence, unioned by id, and resolved by whole-record
 * LWW on `updatedAt`; tombstones travel through the same path.
 */
export async function mergeLoomsFromSync(
  remoteLooms,
  {
    source = { via: 'sync', peerId: null },
    senderSchemaVersions = { fableLoom: 9 },
  } = {},
) {
  if (!Array.isArray(remoteLooms)) return { applied: false, count: 0 };
  const byId = new Map();
  for (const raw of remoteLooms) {
    const remote = sanitizeLoom(raw);
    if (!remote || !isValidLoomId(remote.id) || byId.has(remote.id)) continue;
    byId.set(remote.id, remote);
  }
  let changed = 0;
  for (const remote of byId.values()) {
    const applied = await queueLoomWrite(remote.id, async () => {
      const local = sanitizeLoom(await readRaw(remote.id));
      if (local && !compareNewerWins(remote.updatedAt, local.updatedAt)) return false;
      const version = Number(senderSchemaVersions?.fableLoom) || 0;
      const legacy = preserveLegacyVisualProduction(
        remote,
        local,
        version,
      );
      const kept = preserveLegacyReplayEvidence(legacy, local, version, remote);
      const merged = stampRestoredRecord('fableLoom', kept, remote);
      if (local) {
        await maybeJournalBeforeOverwrite({
          kind: 'fableLoom', id: remote.id, local, remote: merged, source,
        });
      } else {
        await setSyncBaseHash(
          'fableLoom',
          merged.id,
          contentHashForRecord('fableLoom', merged),
        );
      }
      await writeRaw(merged.id, merged);
      // UI-only: an 'updated' emit would push the merged record back to peers.
      emitRecordInvalidated('fableLoom', merged.id, { deleted: merged.deleted === true });
      return true;
    });
    if (applied) changed += 1;
  }
  await flushBaseHashes();
  if (changed > 0) console.log(`🧶 FableLoom sync: merged ${changed} loom(s)`);
  return { applied: changed > 0, count: changed };
}

/** Hard-prune tombstones only after the shared federation GC computes a safe cutoff. */
export async function pruneTombstonedLooms(olderThanMs) {
  if (!Number.isFinite(olderThanMs)) return { pruned: 0 };
  // Id-only candidate scan — SQL projection on Postgres, hydrate+filter on the
  // file escape hatch. The sweep almost never finds a tombstone, so this must
  // not pay for every loom's JSONB body (episode graphs included) just to
  // find zero candidates. The authoritative re-check inside each per-id queue
  // below still re-reads and re-sanitizes the record.
  const candidateIds = await listTombstoneIdsBefore(olderThanMs);
  let pruned = 0;
  await withBaseHashFlushBatch(async () => {
    for (const id of candidateIds) {
      const removed = await queueLoomWrite(id, async () => {
        const current = sanitizeLoom(await readRaw(id));
        const deletedAtMs = Date.parse(current?.deletedAt || '');
        if (!current?.deleted || !Number.isFinite(deletedAtMs) || deletedAtMs >= olderThanMs) return false;
        await deleteRaw(id);
        await deleteSyncBaseHash('fableLoom', id);
        return true;
      });
      if (removed) pruned += 1;
    }
  });
  return { pruned };
}

