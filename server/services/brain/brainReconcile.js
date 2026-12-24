/**
 * Brain Anti-Entropy Reconcile
 *
 * Brain peer-sync is delta-log-based (see brainSyncLog.js): a peer pulls change
 * entries since its cursor. That alone is NOT eventually-consistent — once a
 * record's create/update entry is compacted out of the log, a peer that never
 * pulled it (was offline, had a stale cursor, or had sync disabled during the
 * window) can never learn that record's state again. The two installs then
 * diverge silently and forever (issue #1077).
 *
 * This module adds the missing anti-entropy layer, mirroring the snapshot
 * reconcile that the `dataSync` snapshot categories already have:
 *
 *   - `getBrainChecksum()` — a deterministic hash over EVERY record across all
 *     brain stores, INCLUDING tombstones (their LWW `updatedAt` clock is part
 *     of the converged state). Two installs with identical brain state produce
 *     identical checksums regardless of key/insertion order.
 *   - `getBrainSnapshot()` — the raw `{ type: { id: record } }` map (live records
 *     + tombstones) plus that checksum, for a peer to LWW-merge.
 *   - `applyBrainSnapshot(snapshot)` — LWW-merges each record through
 *     `brainStorage.applyRemoteRecord`, so the apply is idempotent and obeys the
 *     same tombstone/echo guards as delta sync. Returns per-op counts.
 *
 * Brain has NO per-record push pipeline (unlike universe/pipeline/media), so
 * there is nothing to scope out per peer — the snapshot is always the full set,
 * applied idempotently. That keeps this layer simple and forward/backward
 * compatible: an older peer that never calls these endpoints just keeps using
 * delta sync; a newer peer reconciles on top.
 */

import { createHash } from 'node:crypto';
import { stripLinkMachineLocalFields } from '../../lib/brainLinkLocalFields.js';
import * as brainStorage from './brainStorage.js';
import { brainEvents } from './brainStorage.js';
import * as brainSyncLog from './brainSyncLog.js';

const { BRAIN_ENTITY_TYPES } = brainStorage;

// The checksum endpoint is polled on every peer sync cycle, so rebuilding it
// from every record file on every request turns a lightweight comparison into
// an O(N) disk walk. Cache the result until a persisted entity mutation fires.
//
// `checksumGeneration` is load-bearing: a mutation can land while buildRawMap
// is awaiting disk reads. That in-flight result is still safe for its original
// caller (the old implementation had the same point-in-time limitation), but
// it must never populate the cache after the mutation invalidated it.
let checksumGeneration = 0;
let cachedChecksum = null;
let checksumBuild = null;

function invalidateChecksum() {
  checksumGeneration += 1;
  cachedChecksum = null;
  checksumBuild = null;
}

for (const type of BRAIN_ENTITY_TYPES) {
  brainEvents.on(`${type}:upserted`, invalidateChecksum);
  brainEvents.on(`${type}:deleted`, invalidateChecksum);
}
brainEvents.on('record:changed', invalidateChecksum);

/**
 * Build the canonical `{ type: { id: record } }` map across all brain stores,
 * including tombstones. Types and ids are emitted in sorted order so the
 * serialization (and thus the checksum) is independent of object key order.
 */
async function buildRawMap() {
  const map = {};
  for (const type of [...BRAIN_ENTITY_TYPES].sort()) {
    const records = await brainStorage.getRawRecords(type);
    const sorted = {};
    for (const id of Object.keys(records).sort()) {
      // Machine-local link fields are neither shipped nor hashed: each install
      // holds its own values, so hashing them would never converge.
      sorted[id] = type === 'links' ? stripLinkMachineLocalFields(records[id]) : records[id];
    }
    map[type] = sorted;
  }
  return map;
}

/**
 * Stable JSON stringify: serialize object keys in sorted order at every depth,
 * so the output is independent of key-insertion order. Plain `JSON.stringify`
 * preserves insertion order, which would let two installs holding the SAME
 * logical record hash differently — e.g. `backfillOriginInstanceId` appends
 * `originInstanceId` last on a migrated record, while a freshly-created record
 * carries it mid-object. That benign field-order skew would otherwise force a
 * wasted snapshot fetch+merge every cycle. Arrays keep their order (significant);
 * only object keys are sorted. Records are JSON-safe (no Date/Map/Set/cycles).
 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/**
 * Strip machine-local fields that are NOT part of converged LWW state before
 * hashing. `deletedAt` is a tombstone's GC clock (when this machine first saw
 * the delete) — two peers stamp it at different wall-clock instants (and the
 * #080 cleanup migration sets it to its own run time), so it differs even when
 * both peers agree on the record's logical state (`_deleted` + `updatedAt`).
 * Hashing it would make the reconcile checksum permanently mismatch and force a
 * full snapshot exchange every cycle until GC prunes the tombstones. The delete
 * instant that actually matters for convergence is `updatedAt` (the LWW clock),
 * which IS hashed; `deletedAt` is still SENT in snapshots so the receiver can GC.
 */
function checksumView(rawMap) {
  const view = {};
  for (const type of Object.keys(rawMap)) {
    const records = {};
    for (const id of Object.keys(rawMap[type])) {
      const rec = rawMap[type][id];
      if (rec && typeof rec === 'object' && !Array.isArray(rec) && 'deletedAt' in rec) {
        const { deletedAt, ...rest } = rec;
        records[id] = rest;
      } else {
        records[id] = rec;
      }
    }
    view[type] = records;
  }
  return view;
}

/**
 * Deterministic md5 over the canonical brain record map. Matches `dataSync`'s
 * `computeChecksum` shape (md5 of a JSON string) but uses a key-sorted
 * serialization so two installs with identical brain state hash identically
 * regardless of per-record field order. `buildRawMap` sorts the type + id
 * levels; `stableStringify` extends order-independence into each record's fields;
 * `checksumView` drops the machine-local `deletedAt` GC clock from convergence.
 */
function computeChecksum(rawMap) {
  return createHash('md5').update(stableStringify(checksumView(rawMap))).digest('hex');
}

/**
 * Current brain reconcile checksum. Lightweight relative to the snapshot — a
 * peer fetches this first and only pulls the full snapshot on a mismatch.
 */
export async function getBrainChecksum() {
  if (cachedChecksum !== null) return cachedChecksum;
  if (checksumBuild?.generation === checksumGeneration) return checksumBuild.promise;

  const generation = checksumGeneration;
  const promise = buildRawMap().then(
    (rawMap) => {
      const checksum = computeChecksum(rawMap);
      if (checksumGeneration === generation) cachedChecksum = checksum;
      if (checksumBuild?.promise === promise) checksumBuild = null;
      return checksum;
    },
    (error) => {
      if (checksumBuild?.promise === promise) checksumBuild = null;
      throw error;
    },
  );
  checksumBuild = { generation, promise };
  return promise;
}

/**
 * Full brain snapshot: the canonical raw map + its checksum. The receiver
 * LWW-merges it; the checksum lets it cache + skip an unchanged peer next cycle.
 */
export async function getBrainSnapshot() {
  const records = await buildRawMap();
  return { records, checksum: computeChecksum(records) };
}

/**
 * LWW-merge a peer's brain snapshot into local state.
 *
 * Each record is applied through `brainStorage.applyRemoteRecord`, which is
 * idempotent and enforces the tombstone/LWW guards (a stale create can't
 * resurrect a newer delete; an equal/older `updatedAt` is skipped). A tombstone
 * record (`_deleted === true`) is applied as a delete so the deletion
 * propagates; everything else is an upsert. Unknown types are ignored
 * (forward-compat with a peer that adds a new store).
 *
 * Applied changes are relayed to OUR sync log so they propagate onward to other
 * peers and our delta cursor stays meaningful — mirroring `brainSync`'s relay,
 * and gated the same way: only APPLIED ops relay, plus ops our state already
 * reflects (`local_current`), relayed as OUR copy and deduplicated against the
 * log so an echo can't amplify. A stale (`local_newer`) op never relays.
 *
 * Crash safety (#8351, mirroring #8316): the record saves and the relay append
 * are separate writes. A rejected append THROWS (after `sync:applied` fires for
 * the saved records), so `syncBrainFromPeer` fails and never caches the peer
 * checksum — the next cycle fetches the snapshot again, sees each record as
 * `local_current`, and relays whatever the log still lacks, exactly once.
 *
 * @returns {Promise<{inserted:number, updated:number, deleted:number, skipped:number}>}
 */
export async function applyBrainSnapshot(snapshot) {
  // `inserted` stays 0 by design: brainStorage.applyRemoteRecord doesn't
  // distinguish insert vs update (it returns only `{ applied }`), so every
  // applied upsert is counted as `updated`. The key is kept for shape-parity
  // with brainSync.applyRemoteChanges; the caller sums all three so the total
  // is correct either way.
  let inserted = 0, updated = 0, deleted = 0, skipped = 0;
  const relayBatch = [];
  const appliedRecords = [];

  const records = snapshot?.records;
  if (!records || typeof records !== 'object') {
    return { inserted, updated, deleted, skipped };
  }

  for (const type of Object.keys(records)) {
    if (!BRAIN_ENTITY_TYPES.includes(type)) continue;
    const byId = records[type];
    if (!byId || typeof byId !== 'object') continue;

    for (const [id, record] of Object.entries(byId)) {
      // Skip dangerous prototype keys: a peer record under id `__proto__`
      // hits Object.prototype's setter (or is dropped by JSON.stringify on
      // write) — it can never persist or converge, but would still report
      // applied and emit a phantom relay entry. Reject up front.
      if (id === '__proto__' || id === 'constructor' || id === 'prototype') { skipped++; continue; }
      if (!record || !record.updatedAt) { skipped++; continue; }
      const op = record._deleted === true ? 'delete' : 'update';
      // For a delete, hand applyRemoteRecord the wire-shape tombstone fields
      // (it rebuilds the marker); for an upsert, pass the record through.
      const applyRecord = op === 'delete'
        ? { updatedAt: record.updatedAt, originInstanceId: record.originInstanceId }
        : record;
      const result = await brainStorage.applyRemoteRecord(type, id, applyRecord, op);
      if (result.applied) {
        if (op === 'delete') deleted++;
        else updated++;
        relayBatch.push({ op, type, id, record: result.record ?? applyRecord, originInstanceId: record.originInstanceId });
        appliedRecords.push({ type, id });
        continue;
      }
      skipped++;
      // Already reflected here — possibly saved by an earlier apply whose relay
      // append failed or was cut off by a crash. Relay our copy; the skipLogged
      // append drops it when the log already carries this op.
      if (result.reason === 'local_current') {
        const { current } = result;
        relayBatch.push({ op, type, id, record: current, originInstanceId: current.originInstanceId ?? record.originInstanceId });
      }
    }
  }

  let appendError = null;
  if (relayBatch.length > 0) {
    await brainSyncLog.appendChanges(relayBatch, { skipLogged: true }).catch((err) => {
      appendError = err;
      console.error(`❌ Brain reconcile relay append failed (${relayBatch.length} entries): ${err.message}`);
    });
  }
  if (appliedRecords.length > 0) {
    // Local-only signal so the memory bridge re-vectorizes reconciled records
    // (issue #1080) — same mechanism as brainSync.applyRemoteChanges. Anti-
    // entropy snapshot merges are exactly the case where a record can change
    // without ever flowing through a per-record event, so the bridge would
    // otherwise never learn of the reconciled state. Local embedding only,
    // never re-fed to the sync log (no #1077 echo). Newly applied records only.
    brainEvents.emit('sync:applied', { records: appliedRecords });
  }
  // The records are saved (and re-embedded above), but not relayed — fail so
  // the caller keeps its cached checksum stale and retries the snapshot.
  if (appendError) throw appendError;

  console.log(`🔄 Brain reconcile applied: ${updated} upserted, ${deleted} deleted, ${skipped} skipped`);
  return { inserted, updated, deleted, skipped };
}

/**
 * Boot-time relay sweep (#8351): append a sync-log entry for every stored
 * record — live or tombstoned — whose current state (`updatedAt` + delete-ness)
 * the log does not already carry.
 *
 * Covers the relays a crash or a failed append stranded on the local-write
 * path (whose in-memory retry queue a restart loses) and on the snapshot path.
 * The skipLogged append IS the "is this op logged" check, made under the log's
 * lock so it cannot race a concurrent write into a duplicate. The first run
 * after upgrade may add one entry per record that predates the sync log or
 * lost its entry to an old failure; every later run finds them logged.
 *
 * @returns {Promise<number>} entries appended
 */
export async function relayUnloggedRecords() {
  let relayed = 0;
  for (const type of BRAIN_ENTITY_TYPES) {
    const records = await brainStorage.getRawRecords(type);
    // Deletes last: a peer that pulls in batches must get a record that replaced others before their deletes.
    const entries = Object.entries(records)
      .filter(([, record]) => record?.updatedAt)
      .sort(([, a], [, b]) => Number(!!a._deleted) - Number(!!b._deleted))
      .map(([id, record]) => (record._deleted === true
        // Same wire shape as a local remove(): a delete carries only its clock.
        ? { op: 'delete', type, id, record: { updatedAt: record.updatedAt }, originInstanceId: record.originInstanceId }
        : { op: 'update', type, id, record, originInstanceId: record.originInstanceId }));
    relayed += (await brainSyncLog.appendChanges(entries, { skipLogged: true })).length;
  }
  if (relayed > 0) console.log(`🔄 Brain relay sweep appended ${relayed} unlogged records to the sync log`);
  return relayed;
}
