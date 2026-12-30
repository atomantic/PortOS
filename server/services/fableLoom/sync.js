/**
 * FableLoom federated sync entrypoints — merge records received from a peer and
 * hard-prune tombstones once the shared federation GC computes a safe cutoff.
 */

import { compareNewerWins } from '../../lib/lwwTimestamp.js';
import { stampRestoredRecord } from '../../lib/peer/restoredRecordStamp.js';
import { contentHashForRecord, deleteSyncBaseHash, flushBaseHashes, maybeJournalBeforeOverwrite, setSyncBaseHash, withBaseHashFlushBatch } from '../../lib/conflictJournal.js';
import { deleteRawMany, isValidLoomId, listTombstoneIdsBefore, queueLoomBatch, readRawMany, writeRawMany } from './store.js';
import { preserveLegacyReplayEvidence, preserveLegacyVisualProduction } from './legacySyncPreserve.js';
import { sanitizeLoom } from './sanitize.js';
import { emitRecordInvalidated } from '../sharing/recordEvents.js';

const SYNC_BATCH_CHUNK_SIZE = 100;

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
  const entries = [...byId.values()];
  const version = Number(senderSchemaVersions?.fableLoom) || 0;
  let changed = 0;
  for (let start = 0; start < entries.length; start += SYNC_BATCH_CHUNK_SIZE) {
    const chunk = entries.slice(start, start + SYNC_BATCH_CHUNK_SIZE);
    const chunkIds = chunk.map((remote) => remote.id);
    await queueLoomBatch(chunkIds, async () => {
      const rawById = await readRawMany(chunkIds);
      const toWrite = new Map();
      const inserted = [];
      for (const remote of chunk) {
        const local = sanitizeLoom(rawById.get(remote.id) ?? null);
        if (local && !compareNewerWins(remote.updatedAt, local.updatedAt)) continue;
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
          inserted.push(merged);
        }
        toWrite.set(merged.id, merged);
      }
      if (toWrite.size === 0) return;
      await writeRawMany(toWrite);
      for (const merged of inserted) {
        await setSyncBaseHash(
          'fableLoom',
          merged.id,
          contentHashForRecord('fableLoom', merged),
        );
      }
      for (const merged of toWrite.values()) {
        // UI-only: an 'updated' emit would push the merged record back to peers.
        emitRecordInvalidated('fableLoom', merged.id, { deleted: merged.deleted === true });
      }
      changed += toWrite.size;
    });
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
  // find zero candidates. The authoritative re-check inside each sorted batch
  // queue below still re-reads and re-sanitizes the records.
  const candidateIds = await listTombstoneIdsBefore(olderThanMs);
  if (candidateIds.length === 0) return { pruned: 0 };
  let pruned = 0;
  await withBaseHashFlushBatch(async () => {
    for (let start = 0; start < candidateIds.length; start += SYNC_BATCH_CHUNK_SIZE) {
      const chunk = candidateIds.slice(start, start + SYNC_BATCH_CHUNK_SIZE);
      const removedIds = await queueLoomBatch(chunk, async () => {
        const rawById = await readRawMany(chunk);
        const toDelete = [];
        for (const id of chunk) {
          const current = sanitizeLoom(rawById.get(id) ?? null);
          const deletedAtMs = Date.parse(current?.deletedAt || '');
          if (!current?.deleted || !Number.isFinite(deletedAtMs) || deletedAtMs >= olderThanMs) continue;
          toDelete.push(id);
        }
        if (toDelete.length === 0) return [];
        await deleteRawMany(toDelete);
        return toDelete;
      });
      for (const id of removedIds) await deleteSyncBaseHash('fableLoom', id);
      pruned += removedIds.length;
    }
  });
  return { pruned };
}

