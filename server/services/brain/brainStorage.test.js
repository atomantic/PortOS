import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

// Allocate the temp dir lazily on first PATHS read — brainStorage's module
// graph (brainSyncLog) reads PATHS.brain at import time, before any top-level
// test assignment would run, so the dataRoot getter must self-initialize.
// `var` + a function declaration are both hoisted (no TDZ), so they're safe to
// reference from the hoisted vi.mock factory / import side-effects.
var tempRoot;
function getTempRoot() {
  if (!tempRoot) tempRoot = mkdtempSync(join(tmpdir(), 'brainstorage-test-'));
  return tempRoot;
}

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual('node:fs/promises');
  return { ...actual, readdir: vi.fn(actual.readdir), lstat: vi.fn(actual.lstat) };
});

import { readdir, lstat } from 'node:fs/promises';

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy({
    ...actual,
    readJSONFile: vi.fn(actual.readJSONFile),
    // The sync log's disk write — lets a test fail an append the way a full or
    // flaky disk would, including one that lands its bytes before throwing.
    appendFileGuarded: vi.fn(actual.appendFileGuarded),
  }, { dataRoot: () => getTempRoot() });
});

// getInstanceId is used by create()/backfill; stub to a stable id.
vi.mock('../instanceIdentity.js', () => ({
  getInstanceId: () => Promise.resolve('local-instance'),
}));

vi.mock('./brainSyncLog.js', async () => {
  const actual = await vi.importActual('./brainSyncLog.js');
  return {
    ...actual,
    appendChanges: vi.fn(actual.appendChanges),
    appendLocalChanges: vi.fn(actual.appendLocalChanges),
  };
});

// Peer apply erases the old text's decision example; the store has its own suite.
const removeDecisionExample = vi.hoisted(() => vi.fn(async () => ({ deleted: 0 })));
vi.mock('../decisionExamples.js', () => ({ removeDecisionExample }));

import * as brainStorage from './brainStorage.js';
import * as brainSyncLog from './brainSyncLog.js';
import { applyRemoteChanges } from './brainSync.js';
import { applyBrainSnapshot, relayUnloggedRecords } from './brainReconcile.js';
import { readJSONFile, appendFileGuarded } from '../../lib/fileUtils.js';

afterAll(() => { if (tempRoot) rmSync(tempRoot, { recursive: true, force: true }); });

// Each test uses a fresh entity type slice by resetting caches; use distinct
// ids to avoid cross-test bleed within the shared temp store files.
beforeEach(() => {
  brainStorage.invalidateAllCaches();
});

const ISO = (s) => new Date(s).toISOString();

it.skipIf(process.platform === 'win32')('writes the Brain settings privately', async () => {
  const brainDir = join(getTempRoot(), 'brain');
  const metaPath = join(brainDir, 'meta.json');
  await brainStorage.updateMeta({ defaultModel: 'example-model' });
  expect(statSync(brainDir).mode & 0o777).toBe(0o700);
  expect(statSync(metaPath).mode & 0o777).toBe(0o600);
  rmSync(metaPath);
});

describe('brainStorage tombstones', () => {
  it('remove() writes a tombstone instead of hard-deleting, and hides it from reads', async () => {
    const created = await brainStorage.create('people', { name: 'Alice' });
    expect(await brainStorage.getById('people', created.id)).toMatchObject({ name: 'Alice' });

    const ok = await brainStorage.remove('people', created.id);
    expect(ok).toBe(true);

    // Hidden from reads
    expect(await brainStorage.getById('people', created.id)).toBeNull();
    const all = await brainStorage.getAll('people');
    expect(all.find((r) => r.id === created.id)).toBeUndefined();

    // But the tombstone is physically present in the store (not hard-deleted)
    brainStorage.invalidateAllCaches();
    const second = await brainStorage.remove('people', created.id);
    expect(second).toBe(false); // already tombstoned → no-op, no extra sync entry
  });

  it('serializes a local write against a concurrent remote apply on the same store (no lost update)', async () => {
    // A local create and a peer apply both do whole-file read-modify-write on
    // buckets.json. The shared withStoreWriteLock must serialize them so neither
    // overwrites the other's record. Fire both without awaiting in between.
    const localP = brainStorage.create('buckets', { name: 'LocalBucket' });
    const remoteP = brainStorage.applyRemoteRecord(
      'buckets', 'remote-bucket-1',
      { name: 'RemoteBucket', updatedAt: ISO('2026-06-09'), originInstanceId: 'peer-x' },
      'create',
    );
    const [local] = await Promise.all([localP, remoteP]);

    brainStorage.invalidateAllCaches();
    const all = await brainStorage.getAll('buckets');
    // Both records must survive — a lost update would drop one.
    expect(all.find((r) => r.id === local.id)?.name).toBe('LocalBucket');
    expect(all.find((r) => r.id === 'remote-bucket-1')?.name).toBe('RemoteBucket');
  });

  it('getRawRecords surfaces tombstones that getAll hides (sync reconcile path #1077)', async () => {
    const created = await brainStorage.create('ideas', { title: 'RawIdea', oneLiner: 'x' });
    await brainStorage.remove('ideas', created.id);

    // getAll strips the tombstone…
    const visible = await brainStorage.getAll('ideas');
    expect(visible.find((r) => r.id === created.id)).toBeUndefined();

    // …but getRawRecords keeps it (with its LWW clock) for snapshot reconcile.
    const raw = await brainStorage.getRawRecords('ideas');
    expect(raw[created.id]).toBeDefined();
    expect(raw[created.id]._deleted).toBe(true);
    expect(raw[created.id].updatedAt).toBeTruthy();
  });

  it('applyRemoteRecord delete tombstones an unknown id (delete-before-create)', async () => {
    const res = await brainStorage.applyRemoteRecord(
      'projects', 'ghost-1', { updatedAt: ISO('2026-01-02') }, 'delete'
    );
    expect(res.applied).toBe(true);

    // A stale create (older updatedAt) must be rejected by the tombstone guard
    const stale = await brainStorage.applyRemoteRecord(
      'projects', 'ghost-1', { name: 'X', updatedAt: ISO('2026-01-01') }, 'create'
    );
    expect(stale.applied).toBe(false);
    expect(stale.reason).toBe('local_newer');
    expect(await brainStorage.getById('projects', 'ghost-1')).toBeNull();
  });

  it('rejects a stale create against an existing tombstone (the loop-breaker)', async () => {
    const created = await brainStorage.create('ideas', { title: 'T' });
    // Local delete at a known time
    await brainStorage.remove('ideas', created.id);
    const tombstoneTime = (await rawRecord('ideas', created.id)).updatedAt;

    // Peer echoes the original create with an OLDER updatedAt → must be rejected
    const echo = await brainStorage.applyRemoteRecord(
      'ideas', created.id, { title: 'T', updatedAt: ISO('2000-01-01') }, 'create'
    );
    expect(echo.applied).toBe(false);
    expect(echo.reason).toBe('local_newer');
    // Still a tombstone, unchanged
    const rec = await rawRecord('ideas', created.id);
    expect(rec._deleted).toBe(true);
    expect(rec.updatedAt).toBe(tombstoneTime);
  });

  it('rejects a create with no updatedAt (cannot defeat the tombstone guard)', async () => {
    await brainStorage.applyRemoteRecord('people', 'no-ts', { updatedAt: ISO('2026-01-01') }, 'delete');
    const res = await brainStorage.applyRemoteRecord('people', 'no-ts', { name: 'X' }, 'create');
    expect(res.applied).toBe(false);
    expect(res.reason).toBe('missing_timestamp');
    expect(await brainStorage.getById('people', 'no-ts')).toBeNull();
  });

  it('rejects malformed live and delete clocks through delta and snapshot sync without relaying them', async () => {
    const created = await brainStorage.create('people', { name: 'Keep local' });
    const since = brainSyncLog.getCurrentSeq();
    const changes = [
      { op: 'update', type: 'people', id: created.id, record: { name: 'Bad', updatedAt: 'not-a-date' } },
      { op: 'delete', type: 'people', id: 'invalid-clock-delete', record: { updatedAt: 42 } },
    ];

    expect(await applyRemoteChanges(changes)).toMatchObject({ updated: 0, deleted: 0, skipped: 2 });
    expect(await applyBrainSnapshot({ records: { people: {
      [created.id]: { name: 'Bad snapshot', updatedAt: 'not-a-date' },
      'invalid-clock-snapshot': { _deleted: true, updatedAt: { invalid: true } },
    } } })).toMatchObject({ updated: 0, deleted: 0, skipped: 2 });
    expect(await brainStorage.getById('people', created.id)).toMatchObject({ name: 'Keep local', updatedAt: created.updatedAt });
    const raw = await brainStorage.getRawRecords('people');
    expect(raw['invalid-clock-delete']).toBeUndefined();
    expect(raw['invalid-clock-snapshot']).toBeUndefined();
    expect((await brainSyncLog.getChangesSince(since)).changes).toEqual([]);
  });

  it('orders offset clocks by instant across live updates, deletes and snapshot reconciliation', async () => {
    const id = 'offset-clock-order';
    await applyRemoteChanges([{ op: 'create', type: 'people', id,
      record: { name: 'Current', updatedAt: '2026-10-15T11:00:00.000Z' } }]);

    // 12:00 +02 is 10:00 UTC, even though its text sorts after 11:00Z.
    expect(await applyRemoteChanges([
      { op: 'update', type: 'people', id, record: { name: 'Stale', updatedAt: '2026-10-15T12:00:00+02:00' } },
      { op: 'delete', type: 'people', id, record: { updatedAt: '2026-10-15T12:00:00+02:00' } },
    ])).toMatchObject({ updated: 0, deleted: 0, skipped: 2 });
    expect(await brainStorage.getById('people', id)).toMatchObject({ name: 'Current' });

    // 10:00 -02 is 12:00 UTC: this newer snapshot tombstone must win.
    expect(await applyBrainSnapshot({ records: { people: {
      [id]: { _deleted: true, updatedAt: '2026-10-15T10:00:00-02:00' },
    } } })).toMatchObject({ deleted: 1 });
    expect(await applyRemoteChanges([{ op: 'create', type: 'people', id,
      record: { name: 'Stale revival', updatedAt: '2026-10-15T11:30:00Z' } }])).toMatchObject({ skipped: 1 });
    expect(await brainStorage.getById('people', id)).toBeNull();
    expect(await applyBrainSnapshot({ records: { people: {
      [id]: { name: 'Newer revival', updatedAt: '2026-10-15T13:00:00Z' },
    } } })).toMatchObject({ updated: 1 });
    expect(await brainStorage.getById('people', id)).toMatchObject({ name: 'Newer revival' });
  });

  it('allows a valid peer clock to recover an already-persisted malformed incumbent', async () => {
    const id = 'legacy-invalid-clock';
    const dir = join(getTempRoot(), 'brain', 'people', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ name: 'Broken legacy', updatedAt: 'not-a-date' }));

    expect(await applyRemoteChanges([{ op: 'update', type: 'people', id,
      record: { name: 'Recovered', updatedAt: '2026-10-15T00:00:00Z' } }])).toMatchObject({ updated: 1 });
    expect(await brainStorage.getById('people', id)).toMatchObject({ name: 'Recovered' });
  });

  it('persists a _deleted create as a proper tombstone (defense-in-depth)', async () => {
    const res = await brainStorage.applyRemoteRecord(
      'projects', 'fwd-1',
      { _deleted: true, updatedAt: ISO('2026-04-01'), originInstanceId: 'peer-z' },
      'create'
    );
    expect(res.applied).toBe(true);
    const rec = await rawRecord('projects', 'fwd-1');
    expect(rec._deleted).toBe(true);
    expect(rec.deletedAt).toBe(ISO('2026-04-01')); // not a malformed live record
    expect(await brainStorage.getById('projects', 'fwd-1')).toBeNull();
  });

  it('allows a genuinely newer create to resurrect a tombstone', async () => {
    await brainStorage.applyRemoteRecord(
      'admin', 'r1', { updatedAt: ISO('2026-01-01') }, 'delete'
    );
    const revive = await brainStorage.applyRemoteRecord(
      'admin', 'r1', { task: 'revived', updatedAt: ISO('2026-02-01') }, 'create'
    );
    expect(revive.applied).toBe(true);
    expect(await brainStorage.getById('admin', 'r1')).toMatchObject({ task: 'revived' });
  });

  it('delete is idempotent: re-applying the same delete is rejected (no relay)', async () => {
    const first = await brainStorage.applyRemoteRecord(
      'links', 'l1', { updatedAt: ISO('2026-01-01') }, 'delete'
    );
    expect(first.applied).toBe(true);
    const again = await brainStorage.applyRemoteRecord(
      'links', 'l1', { updatedAt: ISO('2026-01-01') }, 'delete'
    );
    expect(again.applied).toBe(false);
    // Same clock, same delete-ness: already applied, not stale.
    expect(again.reason).toBe('local_current');
  });

  it('update() treats a tombstone as not-found', async () => {
    const created = await brainStorage.create('buckets', { label: 'B' });
    await brainStorage.remove('buckets', created.id);
    const updated = await brainStorage.update('buckets', created.id, { label: 'B2' });
    expect(updated).toBeNull();
  });

  it('pruneTombstones removes only tombstones older than the cutoff', async () => {
    // Old tombstone
    await brainStorage.applyRemoteRecord('memories', 'old', { updatedAt: ISO('2020-01-01') }, 'delete');
    // Fresh tombstone (now)
    const freshCreated = await brainStorage.create('memories', { content: 'keep' });
    await brainStorage.remove('memories', freshCreated.id);
    // A live record that must survive
    const live = await brainStorage.create('memories', { content: 'alive' });

    const cutoff = Date.parse(ISO('2021-01-01'));
    const changed = vi.fn();
    const prunedEvt = vi.fn();
    brainStorage.brainEvents.on('record:changed', changed);
    brainStorage.brainEvents.on('tombstone:pruned', prunedEvt);
    expect(await brainStorage.hasStoredRecord('memories', 'old')).toBe(true);
    const pruned = await brainStorage.pruneTombstones('memories', cutoff);
    brainStorage.brainEvents.off('record:changed', changed);
    brainStorage.brainEvents.off('tombstone:pruned', prunedEvt);
    expect(pruned).toBe(1); // only the 2020 tombstone
    expect(changed).toHaveBeenCalledWith({ type: 'memories', id: 'old' });
    expect(prunedEvt).toHaveBeenCalledTimes(1);
    expect(prunedEvt).toHaveBeenCalledWith({ type: 'memories', id: 'old' });
    expect(await brainStorage.hasStoredRecord('memories', 'old')).toBe(false);
    expect(await brainStorage.hasStoredRecord('memories', freshCreated.id)).toBe(true);
    expect(await brainStorage.hasStoredRecord('memories', live.id)).toBe(true);

    expect(await rawRecord('memories', 'old')).toBeUndefined();
    expect((await rawRecord('memories', freshCreated.id))._deleted).toBe(true);
    expect(await brainStorage.getById('memories', live.id)).toMatchObject({ content: 'alive' });
  });
});

// What a delta-only (legacy) peer pulling from this instance would receive for
// one record: every sync-log entry after `sinceSeq` naming it.
async function relayedEntries(sinceSeq, id) {
  const { changes } = await brainSyncLog.getChangesSince(sinceSeq, 1000);
  return changes.filter((c) => c.id === id);
}

describe('local Brain mutations advance the persisted LWW clock', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-13T12:00:00.000Z'));
  });

  afterEach(() => vi.useRealTimers());

  it('keeps a local edit when a peer with an ahead clock replays its older content', async () => {
    const incoming = {
      op: 'create', type: 'threads', id: 'clock-peer-edit', originInstanceId: 'peer-clock',
      record: { title: 'Peer original', updatedAt: ISO('2026-10-13T12:01:00Z') },
    };
    await applyRemoteChanges([incoming]);

    const edited = await brainStorage.update('threads', incoming.id, { title: 'Local edit' });
    const replay = await applyRemoteChanges([incoming]);

    expect(await brainStorage.getById('threads', incoming.id)).toMatchObject({ title: 'Local edit' });
    expect(edited.updatedAt > incoming.record.updatedAt).toBe(true);
    expect(replay).toMatchObject({ inserted: 0, updated: 0, skipped: 1 });
  });

  it('federates ordered same-millisecond edits, deletion, and recreation of a journal', async () => {
    const sourceId = 'clock-journal-source';
    const receiverId = 'clock-journal-receiver';
    await brainStorage.upsertWithId('journals', sourceId, { content: 'Original' });
    // Use a second persisted record as the receiver, remapping only the id;
    // the delta service and its production LWW/relay paths remain real.
    const deliver = async () => {
      const record = await rawRecord('journals', sourceId);
      await applyRemoteChanges([{
        op: record._deleted ? 'delete' : 'update', type: 'journals', id: receiverId,
        record, originInstanceId: 'local-instance',
      }]);
      return (await brainStorage.getById('journals', receiverId))?.content ?? null;
    };
    await deliver();

    const received = [];
    await brainStorage.updateWith('journals', sourceId, () => ({ content: 'Appended' }));
    received.push(await deliver());
    await brainStorage.upsertWithId('journals', sourceId, { content: 'Rewritten' });
    received.push(await deliver());
    await brainStorage.remove('journals', sourceId);
    received.push(await deliver());
    const tombstone = await rawRecord('journals', sourceId);
    const recreated = await brainStorage.upsertWithId('journals', sourceId, { content: 'Recreated' });
    received.push(await deliver());

    expect(received).toEqual(['Appended', 'Rewritten', null, 'Recreated']);
    expect(recreated.updatedAt > tombstone.updatedAt).toBe(true);
  });

  it('preserves both link and bucket reorders when ahead-clock peer rows replay', async () => {
    const incoming = ['links', 'buckets'].map(type => ({
      op: 'create', type, id: `clock-order-${type}`, originInstanceId: 'peer-clock',
      record: { name: type, order: 0, updatedAt: ISO('2026-10-13T12:01:00Z') },
    }));
    await applyRemoteChanges(incoming);

    await brainStorage.updateMany('links', [{ id: incoming[0].id, order: 1 }]);
    await brainStorage.reorderBuckets([{ id: incoming[1].id, order: 2 }]);
    await applyRemoteChanges(incoming);

    const orders = await Promise.all(incoming.map(async ({ type, id }) =>
      (await brainStorage.getById(type, id)).order));
    expect(orders).toEqual([1, 2]);
  });
});

describe('inbound brain changes keep relaying across a crash (#8316)', () => {
  it('relays a saved-but-unrelayed change when the source re-serves it', async () => {
    const sinceSeq = brainSyncLog.getCurrentSeq();
    const changes = [
      { op: 'create', type: 'ideas', id: 'relay-up', record: { title: 'From B', updatedAt: ISO('2026-03-01') }, originInstanceId: 'peer-b' },
      { op: 'delete', type: 'ideas', id: 'relay-del', record: { updatedAt: ISO('2026-03-02') }, originInstanceId: 'peer-b' },
    ];

    // The records land, then the relay append is rejected: the call must fail
    // so the caller keeps its source cursor rather than advancing past them.
    brainSyncLog.appendChanges.mockRejectedValueOnce(new Error('disk full'));
    await expect(applyRemoteChanges(changes)).rejects.toThrow('disk full');
    expect(await brainStorage.getById('ideas', 'relay-up')).toMatchObject({ title: 'From B' });
    expect((await rawRecord('ideas', 'relay-del'))._deleted).toBe(true);
    expect(await relayedEntries(sinceSeq, 'relay-up')).toEqual([]);

    // A restart rebuilds the log index from disk, then the source re-serves the
    // same sequence. LWW skips the re-apply, but the op is relayed.
    await brainSyncLog.initSyncLog();
    const retry = await applyRemoteChanges(changes);
    expect(retry.skipped).toBe(2);

    const up = await relayedEntries(sinceSeq, 'relay-up');
    expect(up).toHaveLength(1);
    expect(up[0]).toMatchObject({ op: 'create', record: { title: 'From B', updatedAt: ISO('2026-03-01') } });
    const del = await relayedEntries(sinceSeq, 'relay-del');
    expect(del).toHaveLength(1);
    expect(del[0]).toMatchObject({ op: 'delete', record: { updatedAt: ISO('2026-03-02') } });
  });

  it('retries a change whose relay already landed without a second log entry', async () => {
    const sinceSeq = brainSyncLog.getCurrentSeq();
    const change = { op: 'update', type: 'people', id: 'relay-once', record: { name: 'Bo', updatedAt: ISO('2026-04-01') }, originInstanceId: 'peer-b' };

    await applyRemoteChanges([change]);
    // Crash before the cursor save: restart, then the source re-serves it —
    // twice, as another cycle would.
    await brainSyncLog.initSyncLog();
    await applyRemoteChanges([change]);
    await applyRemoteChanges([change]);

    expect(await relayedEntries(sinceSeq, 'relay-once')).toHaveLength(1);
  });

  it('neither applies nor relays a genuinely stale change', async () => {
    const local = await brainStorage.create('ideas', { title: 'Local' });
    const sinceSeq = brainSyncLog.getCurrentSeq();

    const result = await applyRemoteChanges([
      // Older clock than our copy.
      { op: 'update', type: 'ideas', id: local.id, record: { title: 'Stale', updatedAt: ISO('2000-01-01') }, originInstanceId: 'peer-b' },
      // Same clock, but a delete of a record we hold live — not our state.
      { op: 'delete', type: 'ideas', id: local.id, record: { updatedAt: local.updatedAt }, originInstanceId: 'peer-b' },
    ]);

    expect(result.skipped).toBe(2);
    expect(await brainStorage.getById('ideas', local.id)).toMatchObject({ title: 'Local', updatedAt: local.updatedAt });
    expect(await relayedEntries(sinceSeq, local.id)).toEqual([]);
  });
});

describe('snapshot merges keep relaying across a failed append (#8351)', () => {
  it('fails the merge on a rejected relay append, then relays every applied record exactly once', async () => {
    const stale = await brainStorage.create('ideas', { title: 'Ours' });
    const sinceSeq = brainSyncLog.getCurrentSeq();
    const snapshot = { records: {
      ideas: {
        'snap-up': { title: 'From B', updatedAt: ISO('2026-05-01'), originInstanceId: 'peer-b' },
        'snap-del': { _deleted: true, updatedAt: ISO('2026-05-02'), originInstanceId: 'peer-b' },
        // Older than our copy: neither applied nor relayed, on any pass.
        [stale.id]: { title: 'Stale', updatedAt: ISO('2000-01-01'), originInstanceId: 'peer-b' },
      },
    } };

    brainSyncLog.appendChanges.mockRejectedValueOnce(new Error('disk full'));
    await expect(applyBrainSnapshot(snapshot)).rejects.toThrow('disk full');
    expect(await brainStorage.getById('ideas', 'snap-up')).toMatchObject({ title: 'From B' });
    expect((await rawRecord('ideas', 'snap-del'))._deleted).toBe(true);
    expect(await relayedEntries(sinceSeq, 'snap-up')).toEqual([]);

    // The next cycle fetches the same snapshot: every record is already
    // reflected here, and the ones our log lacks are relayed now.
    await brainSyncLog.initSyncLog();
    expect(await applyBrainSnapshot(snapshot)).toMatchObject({ updated: 0, deleted: 0, skipped: 3 });
    await applyBrainSnapshot(snapshot);

    const up = await relayedEntries(sinceSeq, 'snap-up');
    expect(up).toHaveLength(1);
    expect(up[0]).toMatchObject({ op: 'update', record: { title: 'From B', updatedAt: ISO('2026-05-01') } });
    const del = await relayedEntries(sinceSeq, 'snap-del');
    expect(del).toHaveLength(1);
    expect(del[0]).toMatchObject({ op: 'delete', record: { updatedAt: ISO('2026-05-02') } });
    expect(await relayedEntries(sinceSeq, stale.id)).toEqual([]);
  });
});

describe('local writes reach the sync log after a failed append (#8351)', () => {
  // An append that lands its bytes and then throws: the retry must not log the
  // operation a second time.
  const failAfterWriting = () => appendFileGuarded.mockImplementationOnce(async (...args) => {
    const { appendFileGuarded: real } = await vi.importActual('../../lib/fileUtils.js');
    await real(...args);
    throw new Error('EIO after write');
  });

  it('keeps the write successful and relays it once on the next retry', async () => {
    const sinceSeq = brainSyncLog.getCurrentSeq();
    appendFileGuarded.mockRejectedValueOnce(new Error('disk full'));
    const created = await brainStorage.create('people', { name: 'Queued' });
    expect(await brainStorage.getById('people', created.id)).toMatchObject({ name: 'Queued' });
    expect(await relayedEntries(sinceSeq, created.id)).toEqual([]);

    expect(await brainSyncLog.retryPendingAppends()).toBe(1);
    expect(await brainSyncLog.retryPendingAppends()).toBe(0);
    const logged = await relayedEntries(sinceSeq, created.id);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ op: 'create', record: { name: 'Queued', updatedAt: created.updatedAt } });
  });

  it('retries a queued append before the next local write, without duplicating a landed one', async () => {
    const sinceSeq = brainSyncLog.getCurrentSeq();
    failAfterWriting();
    const first = await brainStorage.create('people', { name: 'Landed' });
    const second = await brainStorage.create('people', { name: 'Next' });

    expect(await relayedEntries(sinceSeq, first.id)).toHaveLength(1);
    expect(await relayedEntries(sinceSeq, second.id)).toHaveLength(1);
  });

  it('recovers an append a restart lost through the boot sweep, once', async () => {
    const sinceSeq = brainSyncLog.getCurrentSeq();
    const kept = await brainStorage.create('projects', { name: 'Doomed' });
    appendFileGuarded.mockRejectedValueOnce(new Error('disk full'));
    await brainStorage.remove('projects', kept.id);
    const tombstone = await rawRecord('projects', kept.id);

    // Restart: the in-memory retry queue is gone; the stored tombstone is not.
    await brainSyncLog.initSyncLog();
    expect(await relayUnloggedRecords()).toBeGreaterThan(0);
    expect(await relayUnloggedRecords()).toBe(0);

    const logged = await relayedEntries(sinceSeq, kept.id);
    expect(logged.map((e) => e.op)).toEqual(['create', 'delete']);
    expect(logged[1].record).toEqual({ updatedAt: tombstone.updatedAt });
  });
});

describe('memory recency ordering', () => {
  it('memoryRecencyMs prefers source clocks over storage clocks', () => {
    // sourceUpdatedAt wins
    expect(brainStorage.memoryRecencyMs({
      sourceUpdatedAt: ISO('2024-07-14'), sourceCreatedAt: ISO('2024-01-01'),
      updatedAt: ISO('2026-06-16'),
    })).toBe(Date.parse(ISO('2024-07-14')));
    // falls back to sourceCreatedAt, then updatedAt, then createdAt
    expect(brainStorage.memoryRecencyMs({ sourceCreatedAt: ISO('2023-03-03'), updatedAt: ISO('2026-01-01') }))
      .toBe(Date.parse(ISO('2023-03-03')));
    expect(brainStorage.memoryRecencyMs({ updatedAt: ISO('2025-05-05') }))
      .toBe(Date.parse(ISO('2025-05-05')));
    expect(brainStorage.memoryRecencyMs({ createdAt: ISO('2025-02-02') }))
      .toBe(Date.parse(ISO('2025-02-02')));
    // missing/unparseable → 0 (sorts last)
    expect(brainStorage.memoryRecencyMs({})).toBe(0);
    expect(brainStorage.memoryRecencyMs({ sourceUpdatedAt: 'not-a-date', updatedAt: null })).toBe(0);
  });

  it('getMemoryEntries returns imports newest-first by source recency, not export/insertion order', async () => {
    // Imported in non-chronological export order (the ChatGPT-export bug): the
    // bulk import stamps every record's createdAt/updatedAt with ~the same time,
    // so only the source clock distinguishes them.
    await brainStorage.create('memories', {
      title: 'oldest', source: 'chatgpt-import',
      sourceCreatedAt: ISO('2024-07-14'), sourceUpdatedAt: ISO('2024-07-14'),
    });
    await brainStorage.create('memories', {
      title: 'newest', source: 'chatgpt-import',
      sourceCreatedAt: ISO('2026-01-10'), sourceUpdatedAt: ISO('2026-02-01'),
    });
    await brainStorage.create('memories', {
      title: 'middle', source: 'chatgpt-import',
      sourceCreatedAt: ISO('2025-05-05'), sourceUpdatedAt: ISO('2025-05-06'),
    });

    const entries = await brainStorage.getMemoryEntries();
    const imported = entries.filter((e) => e.source === 'chatgpt-import');
    expect(imported.map((e) => e.title)).toEqual(['newest', 'middle', 'oldest']);
  });
});

describe('updateWith (locked read-modify-write)', () => {
  it('applies fn against the fresh record — two sequential array appends both land', async () => {
    const created = await brainStorage.create('songs', { title: 'RMW Song', attachments: [] });
    const append = (meta) => brainStorage.updateWith('songs', created.id, (fresh) => ({
      attachments: [...fresh.attachments, meta],
    }));

    await append({ filename: 'a.pdf' });
    const second = await append({ filename: 'b.pdf' });
    expect(second.attachments.map((a) => a.filename)).toEqual(['a.pdf', 'b.pdf']);

    brainStorage.invalidateAllCaches();
    const stored = await brainStorage.getById('songs', created.id);
    expect(stored.attachments.map((a) => a.filename)).toEqual(['a.pdf', 'b.pdf']);
  });

  it('serializes concurrent updateWith calls so neither clobbers the other', async () => {
    const created = await brainStorage.create('songs', { title: 'Concurrent Song', attachments: [] });
    const append = (meta) => brainStorage.updateWith('songs', created.id, (fresh) => ({
      attachments: [...fresh.attachments, meta],
    }));

    // Fire both without awaiting in between — the store write lock must make
    // the second fn see the first's write (the race the snapshot+update()
    // pattern loses).
    await Promise.all([append({ filename: 'x.pdf' }), append({ filename: 'y.pdf' })]);

    brainStorage.invalidateAllCaches();
    const stored = await brainStorage.getById('songs', created.id);
    expect(stored.attachments.map((a) => a.filename).sort()).toEqual(['x.pdf', 'y.pdf']);
  });

  it('mirrors update() semantics: immutable fields preserved, updatedAt stamped', async () => {
    const created = await brainStorage.create('songs', { title: 'Stamp Song' });
    const updated = await brainStorage.updateWith('songs', created.id, () => ({ title: 'Renamed' }));
    expect(updated.title).toBe('Renamed');
    expect(updated.originInstanceId).toBe(created.originInstanceId);
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt >= created.updatedAt).toBe(true);
  });

  it('returns null for a missing or tombstoned record without calling through', async () => {
    expect(await brainStorage.updateWith('songs', 'no-such-id', () => ({ title: 'x' }))).toBeNull();
    const created = await brainStorage.create('songs', { title: 'Gone Song' });
    await brainStorage.remove('songs', created.id);
    expect(await brainStorage.updateWith('songs', created.id, () => ({ title: 'x' }))).toBeNull();
  });

  it('aborts without writing when fn returns null', async () => {
    const created = await brainStorage.create('songs', { title: 'Abort Song' });
    expect(await brainStorage.updateWith('songs', created.id, () => null)).toBeNull();
    brainStorage.invalidateAllCaches();
    const stored = await brainStorage.getById('songs', created.id);
    expect(stored.title).toBe('Abort Song');
    expect(stored.updatedAt).toBe(created.updatedAt); // no write happened
  });
});

describe('reorderBuckets (batched sync log)', () => {
  it('writes all bucket orders and appends one sync-log batch', async () => {
    const first = await brainStorage.create('buckets', { name: 'First', order: 0 });
    const second = await brainStorage.create('buckets', { name: 'Second', order: 1 });
    brainSyncLog.appendLocalChanges.mockClear();

    const reordered = await brainStorage.reorderBuckets([
      { id: second.id, order: 0 },
      { id: first.id, order: 1 },
    ]);

    expect(reordered.map(({ id, order }) => ({ id, order }))).toEqual([
      { id: second.id, order: 0 },
      { id: first.id, order: 1 },
    ]);
    expect(await brainStorage.getBucketById(first.id)).toMatchObject({ name: 'First', order: 1 });
    expect(await brainStorage.getBucketById(second.id)).toMatchObject({ name: 'Second', order: 0 });
    expect(brainSyncLog.appendLocalChanges).toHaveBeenCalledTimes(1);
    expect(brainSyncLog.appendLocalChanges).toHaveBeenCalledWith([
      expect.objectContaining({
        op: 'update',
        type: 'buckets',
        id: second.id,
        record: expect.objectContaining({ order: 0 }),
        originInstanceId: 'local-instance',
      }),
      expect.objectContaining({
        op: 'update',
        type: 'buckets',
        id: first.id,
        record: expect.objectContaining({ order: 1 }),
        originInstanceId: 'local-instance',
      }),
    ]);
  });

  it('emits and logs fulfilled writes before rethrowing on partial failure', async () => {
    const ok = await brainStorage.create('buckets', { name: 'OkBucket', order: 0 });
    const failing = await brainStorage.create('buckets', { name: 'FailBucket', order: 1 });
    brainSyncLog.appendLocalChanges.mockClear();

    const upserted = vi.fn();
    brainStorage.brainEvents.on('buckets:upserted', upserted);
    const origRead = readJSONFile.getMockImplementation();
    readJSONFile.mockImplementation(async (filePath, ...rest) => {
      if (typeof filePath === 'string' && filePath.includes(failing.id)) {
        throw new Error('simulated disk error');
      }
      return origRead(filePath, ...rest);
    });

    try {
      await expect(brainStorage.reorderBuckets([
        { id: ok.id, order: 10 },
        { id: failing.id, order: 20 },
      ])).rejects.toThrow('simulated disk error');
    } finally {
      readJSONFile.mockImplementation(origRead);
      brainStorage.brainEvents.off('buckets:upserted', upserted);
    }

    expect(await brainStorage.getBucketById(ok.id)).toMatchObject({ name: 'OkBucket', order: 10 });
    expect(await brainStorage.getBucketById(failing.id)).toMatchObject({ name: 'FailBucket', order: 1 });
    expect(upserted).toHaveBeenCalledTimes(1);
    expect(upserted).toHaveBeenCalledWith(expect.objectContaining({
      id: ok.id,
      record: expect.objectContaining({ id: ok.id, order: 10 }),
    }));
    expect(brainSyncLog.appendLocalChanges).toHaveBeenCalledTimes(1);
    expect(brainSyncLog.appendLocalChanges).toHaveBeenCalledWith([
      expect.objectContaining({
        op: 'update',
        type: 'buckets',
        id: ok.id,
        record: expect.objectContaining({ order: 10 }),
        originInstanceId: 'local-instance',
      }),
    ]);
  });
});

describe('locked update parity across update, updateWith, updateMany, and updateManyWithBatchLog', () => {
  it('skips tombstoned records without writing, emitting, or logging across all four update paths', async () => {
    const created = await brainStorage.create('buckets', { name: 'Doomed', order: 0 });
    await brainStorage.remove('buckets', created.id);
    brainSyncLog.appendLocalChanges.mockClear();

    const upserted = vi.fn();
    brainStorage.brainEvents.on('buckets:upserted', upserted);
    try {
      expect(await brainStorage.update('buckets', created.id, { name: 'Revived' })).toBeNull();
      expect(await brainStorage.updateWith('buckets', created.id, () => ({ name: 'Revived' }))).toBeNull();
      expect(await brainStorage.updateMany('buckets', [{ id: created.id, name: 'Revived' }])).toEqual([]);
      expect(await brainStorage.reorderBuckets([{ id: created.id, order: 9 }])).toEqual([]);
    } finally {
      brainStorage.brainEvents.off('buckets:upserted', upserted);
    }

    expect(upserted).not.toHaveBeenCalled();
    expect(brainSyncLog.appendLocalChanges).not.toHaveBeenCalled();
    expect((await rawRecord('buckets', created.id))._deleted).toBe(true);
  });

  it('preserves originInstanceId and createdAt while advancing updatedAt across all four update paths', async () => {
    const [r1, r2, r3, r4] = await Promise.all([
      brainStorage.create('buckets', { name: 'B1', order: 1 }),
      brainStorage.create('buckets', { name: 'B2', order: 2 }),
      brainStorage.create('buckets', { name: 'B3', order: 3 }),
      brainStorage.create('buckets', { name: 'B4', order: 4 }),
    ]);
    const spoof = { originInstanceId: 'spoofed-peer', createdAt: ISO('1999-01-01') };

    const u1 = await brainStorage.update('buckets', r1.id, { name: 'B1-new', ...spoof });
    const u2 = await brainStorage.updateWith('buckets', r2.id, () => ({ name: 'B2-new', ...spoof }));
    const [u3] = await brainStorage.updateMany('buckets', [{ id: r3.id, name: 'B3-new', ...spoof }]);
    const [u4] = await brainStorage.reorderBuckets([{ id: r4.id, order: 40, ...spoof }]);

    for (const [orig, updated, expectedPatch] of [
      [r1, u1, { name: 'B1-new' }],
      [r2, u2, { name: 'B2-new' }],
      [r3, u3, { name: 'B3-new' }],
      [r4, u4, { order: 40 }],
    ]) {
      expect(updated).toMatchObject({
        ...expectedPatch,
        originInstanceId: orig.originInstanceId,
        createdAt: orig.createdAt,
      });
      expect(updated.updatedAt > orig.updatedAt).toBe(true);
      const persisted = await brainStorage.getBucketById(orig.id);
      expect(persisted).toMatchObject({
        ...expectedPatch,
        originInstanceId: orig.originInstanceId,
        createdAt: orig.createdAt,
        updatedAt: updated.updatedAt,
      });
    }
  });

  it('spreads null/undefined static patches in update() without aborting, while updateWith() aborts on falsy callback returns', async () => {
    const target = await brainStorage.create('buckets', { name: 'PatchTarget', order: 1 });
    const upserted = vi.fn();
    brainStorage.brainEvents.on('buckets:upserted', upserted);

    try {
      brainSyncLog.appendLocalChanges.mockClear();
      const afterNull = await brainStorage.update('buckets', target.id, null);
      expect(afterNull).toMatchObject({
        id: target.id,
        name: 'PatchTarget',
        originInstanceId: target.originInstanceId,
        createdAt: target.createdAt,
      });
      expect(afterNull.updatedAt > target.updatedAt).toBe(true);

      const afterUndefined = await brainStorage.update('buckets', target.id, undefined);
      expect(afterUndefined.updatedAt > afterNull.updatedAt).toBe(true);
      expect(upserted).toHaveBeenCalledTimes(2);
      expect(brainSyncLog.appendLocalChanges).toHaveBeenCalledTimes(2);

      upserted.mockClear();
      brainSyncLog.appendLocalChanges.mockClear();
      for (const falsy of [null, undefined, false]) {
        expect(await brainStorage.updateWith('buckets', target.id, () => falsy)).toBeNull();
      }
      expect(upserted).not.toHaveBeenCalled();
      expect(brainSyncLog.appendLocalChanges).not.toHaveBeenCalled();
      expect((await brainStorage.getBucketById(target.id)).updatedAt).toBe(afterUndefined.updatedAt);
    } finally {
      brainStorage.brainEvents.off('buckets:upserted', upserted);
    }
  });
});

describe('songs entity enrollment (SongBook)', () => {
  it('lists songs in BRAIN_ENTITY_TYPES so sync/GC/backfill all cover it', () => {
    expect(brainStorage.BRAIN_ENTITY_TYPES).toContain('songs');
  });

  it('round-trips create/getAll/getById/remove through the generic entity API', async () => {
    const created = await brainStorage.create('songs', {
      title: 'Example Song',
      artist: 'The Placeholders',
      stage: 'new',
      attachments: [],
    });
    expect(created.id).toBeDefined();
    expect(created.originInstanceId).toBe('local-instance');

    const all = await brainStorage.getAll('songs');
    expect(all.find((s) => s.id === created.id)).toMatchObject({ title: 'Example Song' });

    expect(await brainStorage.remove('songs', created.id)).toBe(true);
    expect(await brainStorage.getById('songs', created.id)).toBeNull();
    // Tombstone retained in place (not hard-deleted) for LWW convergence.
    const raw = await rawRecord('songs', created.id);
    expect(raw._deleted).toBe(true);
  });
});

describe('threads entity enrollment (bullet journal open loops, #7664)', () => {
  it('lists threads in BRAIN_ENTITY_TYPES so sync/GC/backfill all cover it', () => {
    // Membership is the WHOLE wiring: the delta log, LWW peer apply, reconcile,
    // parity audit, tombstone GC and the boot verifier all derive from this list.
    expect(brainStorage.BRAIN_ENTITY_TYPES).toContain('threads');
  });

  it('round-trips create → update → tombstone through the generic entity API', async () => {
    const created = await brainStorage.createThread({
      title: 'Renew the domain',
      status: 'open',
      priority: 'high',
      nextAction: 'Check the registrar',
      refs: [{ kind: 'github.issue', id: 'https://example.com/issues/1', label: 'example#1' }],
    });
    expect(created.id).toBeDefined();
    expect(created.originInstanceId).toBe('local-instance');

    const all = await brainStorage.getThreads();
    expect(all.find((t) => t.id === created.id)).toMatchObject({ title: 'Renew the domain' });

    const updated = await brainStorage.updateThread(created.id, { status: 'waiting' });
    expect(updated).toMatchObject({ status: 'waiting', priority: 'high' });
    // The ref array survives a partial update — it is the thread's whole point.
    expect(updated.refs).toHaveLength(1);
    expect(await brainStorage.getThreadById(created.id)).toMatchObject({ status: 'waiting' });

    expect(await brainStorage.deleteThread(created.id)).toBe(true);
    expect(await brainStorage.getThreadById(created.id)).toBeNull();
    // Tombstone retained in place (not hard-deleted) so the delete federates and
    // a stale create echoed back from a peer can't resurrect it.
    const raw = await rawRecord('threads', created.id);
    expect(raw._deleted).toBe(true);
  });
});

describe('listLiveIds (embedding-coverage id index, issue #3508)', () => {
  it('returns only live ids — archived and tombstoned records are excluded', async () => {
    const live = await brainStorage.create('ideas', { title: 'Live Idea' });
    const archived = await brainStorage.create('ideas', { title: 'Archived Idea' });
    const removed = await brainStorage.create('ideas', { title: 'Removed Idea' });
    await brainStorage.update('ideas', archived.id, { archived: true });
    await brainStorage.remove('ideas', removed.id);

    const ids = await brainStorage.listLiveIds('ideas');
    expect(ids).toContain(live.id);
    expect(ids).not.toContain(archived.id);
    expect(ids).not.toContain(removed.id);
  });

  it('serves a repeat call from the index instead of re-parsing record bodies', async () => {
    const created = await brainStorage.create('projects', { name: 'Indexed Project' });
    expect(await brainStorage.listLiveIds('projects')).toContain(created.id);

    // Flip `archived` on disk BEHIND the store — no write path, so no event.
    // A re-read would see it; the index (correctly) does not, which is exactly
    // how we prove the second call did no body read.
    await writeRawRecord('projects', created.id, { name: 'Indexed Project', archived: true });
    expect(await brainStorage.listLiveIds('projects')).toContain(created.id);

    // …and the cache is droppable.
    brainStorage.invalidateAllCaches();
    expect(await brainStorage.listLiveIds('projects')).not.toContain(created.id);
  });

  it('re-reads a single record after a local write event', async () => {
    const created = await brainStorage.create('admin', { title: 'Admin Task' });
    expect(await brainStorage.listLiveIds('admin')).toContain(created.id);

    await brainStorage.update('admin', created.id, { archived: true });
    expect(await brainStorage.listLiveIds('admin')).not.toContain(created.id);
  });

  it('re-reads after an event-SILENT peer apply (record:changed)', async () => {
    // applyRemoteRecord never emits `${type}:upserted` (that would echo back to
    // the peer, #1077) — only the local-only `record:changed` signal, so the
    // index has to be listening for it or an inbound archive goes unnoticed.
    await brainStorage.applyRemoteRecord(
      'memories', 'peer-mem-1',
      { title: 'From Peer', updatedAt: ISO('2026-06-09'), originInstanceId: 'peer-x' },
      'create',
    );
    expect(await brainStorage.listLiveIds('memories')).toContain('peer-mem-1');

    await brainStorage.applyRemoteRecord(
      'memories', 'peer-mem-1',
      { title: 'From Peer', archived: true, updatedAt: ISO('2026-06-10'), originInstanceId: 'peer-x' },
      'update',
    );
    expect(await brainStorage.listLiveIds('memories')).not.toContain('peer-mem-1');
  });

  it('picks up creates and hard-prunes from the directory listing alone', async () => {
    const first = await brainStorage.create('buckets', { name: 'Bucket One' });
    expect(await brainStorage.listLiveIds('buckets')).toContain(first.id);

    const second = await brainStorage.create('buckets', { name: 'Bucket Two' });
    const both = await brainStorage.listLiveIds('buckets');
    expect(both).toEqual(expect.arrayContaining([first.id, second.id]));
  });
});

describe('idea status filtering', () => {
  it('reads an idea with no stored status as active in both list paths', async () => {
    const bare = await brainStorage.createIdea({ title: 'Lantern kite', oneLiner: 'unfiled' });
    const done = await brainStorage.createIdea({ title: 'Lantern raft', oneLiner: 'closed', status: 'done' });
    const ids = (records) => records.map(record => record.id);

    const active = ids(await brainStorage.getIdeas({ status: 'active' }));
    expect(active).toContain(bare.id);
    expect(active).not.toContain(done.id);
    expect(ids(await brainStorage.getIdeas({ status: 'done' }))).not.toContain(bare.id);

    const page = await brainStorage.getEntityPage('ideas', { status: 'active', search: 'Lantern' });
    expect(ids(page.items)).toEqual([bare.id]);
  });
});

describe('Brain summary projection index (issue #5438)', () => {
  const recordBodyReads = () => readJSONFile.mock.calls.filter(([path]) =>
    /[/\\]brain[/\\][^/\\]+[/\\][^/\\]+[/\\]index\.json$/.test(path)
  ).length;

  it('preserves summary predicates while excluding tombstones and unreadable records', async () => {
    const before = await brainStorage.getSummary();
    const fixtures = {
      people: { name: 'Summary Person' },
      projects: { name: 'Summary Project', status: 'active' },
      ideas: { title: 'Summary Idea' },
      admin: { title: 'Summary Admin', status: 'open' },
      memories: { title: 'Summary Memory' },
      links: { url: 'https://example.com/summary-repo', isRepo: true },
      buckets: { name: 'Summary Bucket' },
    };

    for (const [type, record] of Object.entries(fixtures)) {
      await brainStorage.create(type, record);
      const archived = await brainStorage.create(type, { ...record, archived: true });
      expect(archived.id).toBeTruthy();
      const removed = await brainStorage.create(type, record);
      await brainStorage.remove(type, removed.id);
      writeCorruptRecord(type, `corrupt-summary-${type}`);
    }
    await brainStorage.createInboxLog({ text: 'Visible summary inbox', status: 'filed' });
    await brainStorage.createInboxLog({ text: 'Archived summary inbox', status: 'filed', archived: true });
    const removedInbox = await brainStorage.createInboxLog({ text: 'Removed summary inbox', status: 'filed' });
    await brainStorage.remove('inbox', removedInbox.id);
    writeCorruptRecord('inbox', 'corrupt-summary-inbox');
    brainStorage.invalidateAllCaches();

    const summary = await brainStorage.getSummary();
    expect(Object.keys(summary)).toEqual(Object.keys(before));
    expect(Object.keys(summary.counts)).toEqual(Object.keys(before.counts));
    // Archived records are hidden from the header counts, so only the visible
    // record of each type is added. Links have no archived state (the Links
    // tab renders every record), so their archived copy still counts.
    for (const type of Object.keys(fixtures)) {
      expect(summary.counts[type]).toBe(before.counts[type] + (type === 'links' ? 2 : 1));
    }
    expect(summary.counts.inbox.total).toBe(before.counts.inbox.total + 2);
    expect(summary.counts.inbox.filed).toBe(before.counts.inbox.filed + 2);
    expect(summary.activeProjects).toBe(before.activeProjects + 1);
    expect(summary.activeIdeas).toBe(before.activeIdeas + 1);
    expect(summary.openAdmin).toBe(before.openAdmin + 1);
    expect(summary.repos).toBe(before.repos + 2);
    expect(summary.needsReview).toBe(summary.counts.inbox.needs_review);
  });

  it('leaves archived records out of the header counts', async () => {
    const before = await brainStorage.getSummary();
    const live = await brainStorage.create('projects', { name: 'Live Header Project', status: 'active' });
    const archived = await brainStorage.create('projects', { name: 'Archived Header Project', status: 'active' });
    await brainStorage.update('projects', archived.id, { archived: true });

    const after = await brainStorage.getSummary();
    expect(after.counts.projects).toBe(before.counts.projects + 1);
    expect(after.activeProjects).toBe(before.activeProjects + 1);
    await brainStorage.remove('projects', live.id);
    await brainStorage.remove('projects', archived.id);
  });

  it('serves repeated summary and inbox counts without re-reading record bodies', async () => {
    await brainStorage.createInboxLog({ text: 'Summary cache', status: 'needs_review' });
    await brainStorage.getSummary();
    await brainStorage.getInboxLogCounts();
    const readsAfterPrime = recordBodyReads();

    await brainStorage.getSummary();
    await brainStorage.getInboxLogCounts();
    expect(recordBodyReads()).toBe(readsAfterPrime);
  });

  it('reflects local create, status update, delete, and peer-applied changes', async () => {
    const before = await brainStorage.getSummary();
    const project = await brainStorage.create('projects', { name: 'Mutable Summary', status: 'active' });
    expect((await brainStorage.getSummary()).activeProjects).toBe(before.activeProjects + 1);

    await brainStorage.update('projects', project.id, { status: 'done' });
    expect((await brainStorage.getSummary()).activeProjects).toBe(before.activeProjects);

    const inbox = await brainStorage.createInboxLog({ text: 'Remove me', status: 'needs_review' });
    const withInbox = await brainStorage.getInboxLogCounts();
    await brainStorage.remove('inbox', inbox.id);
    const withoutInbox = await brainStorage.getInboxLogCounts();
    expect(withoutInbox.total).toBe(withInbox.total - 1);
    expect(withoutInbox.needs_review).toBe(withInbox.needs_review - 1);

    await brainStorage.applyRemoteRecord('ideas', 'peer-summary-idea', {
      title: 'Peer Summary Idea', status: 'active', updatedAt: ISO('2099-01-01'), originInstanceId: 'peer-example',
    }, 'create');
    expect((await brainStorage.getSummary()).activeIdeas).toBe(before.activeIdeas + 1);
    await brainStorage.applyRemoteRecord('ideas', 'peer-summary-idea', {
      title: 'Peer Summary Idea', status: 'done', updatedAt: ISO('2099-01-02'), originInstanceId: 'peer-example',
    }, 'update');
    expect((await brainStorage.getSummary()).activeIdeas).toBe(before.activeIdeas);
  });
});

describe('getLinksPage (paginated link reads, issue #3509)', () => {
  // The temp store is shared by every test in this file, so assertions filter
  // the page down to the ids the test itself created rather than assuming the
  // links collection is empty.
  const mine = (page, ids) => page.links.map((l) => l.id).filter((id) => ids.includes(id));
  const linkCount = async () => (await brainStorage.getAll('links')).length;

  // Overwrite createdAt behind the store (create() stamps its own) and drop the
  // caches so the summary index picks the new sort key up.
  const stampCreatedAt = async (id, createdAt) => {
    await writeRawRecord('links', id, { ...(await rawRecord('links', id)), createdAt });
    brainStorage.invalidateAllCaches();
  };

  it('orders newest-first and returns only the requested window plus a full total', async () => {
    const older = await brainStorage.create('links', { url: 'https://example.com/older', linkType: 'article' });
    const newer = await brainStorage.create('links', { url: 'https://example.com/newer', linkType: 'article' });
    const newest = await brainStorage.create('links', { url: 'https://example.com/newest', linkType: 'article' });
    // Far-future stamps so these three are unambiguously the newest three links
    // in the shared store, whatever else the file has created.
    await stampCreatedAt(older.id, ISO('2099-01-01'));
    await stampCreatedAt(newer.id, ISO('2099-02-01'));
    await stampCreatedAt(newest.id, ISO('2099-03-01'));

    const first = await brainStorage.getLinksPage({ limit: 2, offset: 0 });
    expect(first.links.map((l) => l.id)).toEqual([newest.id, newer.id]);
    // `total` counts everything matching the filters, not the page.
    expect(first.total).toBe(await linkCount());
    // The page carries FULL records, not just the indexed summary fields.
    expect(first.links[0]).toMatchObject({ url: 'https://example.com/newest', linkType: 'article' });

    const second = await brainStorage.getLinksPage({ limit: 2, offset: 2 });
    expect(second.links[0].id).toBe(older.id);
    expect(second.total).toBe(first.total);
  });

  it('answers filtering and counting from the index, reading only the page bodies', async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) {
      const l = await brainStorage.create('links', { url: `https://example.com/slice-${i}`, linkType: 'tool' });
      ids.push(l.id);
    }
    // Prime the summary index.
    expect(mine(await brainStorage.getLinksPage({ linkType: 'tool', limit: 50 }), ids)).toHaveLength(5);

    // Retype every one of them BEHIND the store — no write path, so no event and
    // no invalidation. Filtering/counting that still re-read bodies would now
    // return zero matches.
    for (const id of ids) {
      await writeRawRecord('links', id, { ...(await rawRecord('links', id)), linkType: 'other' });
    }

    const page = await brainStorage.getLinksPage({ linkType: 'tool', limit: 1, offset: 0 });
    expect(page.total).toBe(5);
    expect(page.links).toHaveLength(1);
    // …and the one body the page DID read is the fresh on-disk record — proof the
    // stale filter/count above came from the index, not from a whole-store re-read.
    expect(page.links[0].linkType).toBe('other');

    // The cache is droppable: a full re-read sees the retype and matches nothing.
    brainStorage.invalidateAllCaches();
    expect(mine(await brainStorage.getLinksPage({ linkType: 'tool', limit: 50 }), ids)).toHaveLength(0);
  });

  it('filters on linkType strictly and on isRepo by resolved repo-ness', async () => {
    const repo = await brainStorage.create('links', { url: 'https://example.com/gh', linkType: 'repo', isRepo: true });
    const plain = await brainStorage.create('links', { url: 'https://example.com/plain', linkType: 'documentation', isRepo: false });
    // No repo field at all — resolved as `false`, which is what it means.
    const untyped = await brainStorage.create('links', { url: 'https://example.com/untyped', linkType: 'documentation' });
    // A record still in the pre-migration GitHub-only shape (or federated in
    // from a peer on older code) must filter as a repo, not as a bookmark.
    const legacy = await brainStorage.create('links', { url: 'https://example.com/legacy', linkType: 'github', isGitHubRepo: true });
    const ids = [repo.id, plain.id, untyped.id, legacy.id];

    expect(mine(await brainStorage.getLinksPage({ isRepo: true, limit: 50 }), ids).sort())
      .toEqual([repo.id, legacy.id].sort());
    expect(mine(await brainStorage.getLinksPage({ isRepo: false, limit: 50 }), ids).sort())
      .toEqual([plain.id, untyped.id].sort());
    expect(mine(await brainStorage.getLinksPage({ linkType: 'documentation', limit: 50 }), ids).sort())
      .toEqual([plain.id, untyped.id].sort());
    expect(mine(await brainStorage.getLinksPage({ linkType: 'repo', isRepo: true, limit: 50 }), ids))
      .toEqual([repo.id]);
    // An empty linkType means "no filter" (the route's old truthiness check), and
    // is NOT the same as omitting isRepo — `false` there is a real filter.
    expect(mine(await brainStorage.getLinksPage({ linkType: '', limit: 50 }), ids).sort())
      .toEqual(ids.slice().sort());
  });

  it('reads a legacy GitHub-only link record in the host-generic shape', async () => {
    const legacy = await brainStorage.create('links', {
      url: 'https://github.com/example-owner/example-repo',
      linkType: 'github',
      isGitHubRepo: true,
      gitHubOwner: 'example-owner',
      gitHubRepo: 'example-repo',
    });

    expect(await brainStorage.getLinkById(legacy.id)).toMatchObject({
      isRepo: true,
      repoHost: 'github.com',
      repoOwner: 'example-owner',
      repoName: 'example-repo',
    });
    expect(await brainStorage.getLinkByUrl('https://github.com/example-owner/example-repo'))
      .toMatchObject({ isRepo: true, repoOwner: 'example-owner' });
  });

  it('drops a link from the page as soon as it is deleted', async () => {
    const kept = await brainStorage.create('links', { url: 'https://example.com/kept', linkType: 'reference' });
    const gone = await brainStorage.create('links', { url: 'https://example.com/gone', linkType: 'reference' });
    const ids = [kept.id, gone.id];

    expect(mine(await brainStorage.getLinksPage({ linkType: 'reference', limit: 50 }), ids).sort())
      .toEqual(ids.slice().sort());

    // remove() tombstones in place — the id survives `listIds()`, so the index
    // has to drop it off the `links:deleted` event rather than the id diff.
    await brainStorage.remove('links', gone.id);

    expect(mine(await brainStorage.getLinksPage({ linkType: 'reference', limit: 50 }), ids)).toEqual([kept.id]);
  });

  it('orders createdAt ties by id so a page boundary never drops or duplicates a link', async () => {
    const shared = ISO('2098-04-01');
    const created = [];
    for (const n of ['a', 'b', 'c']) {
      created.push(await brainStorage.create('links', { url: `https://example.com/tie-${n}`, linkType: 'other' }));
    }
    const ids = created.map((l) => l.id);
    for (const id of ids) await stampCreatedAt(id, shared);

    const p1 = await brainStorage.getLinksPage({ linkType: 'other', limit: 2, offset: 0 });
    const p2 = await brainStorage.getLinksPage({ linkType: 'other', limit: 2, offset: 2 });
    const seen = [...mine(p1, ids), ...mine(p2, ids)];
    expect(new Set(seen).size).toBe(3);
    expect(seen.slice().sort()).toEqual(ids.slice().sort());
  });

  it('listLinkIds reports live ids and skips tombstones', async () => {
    const alive = await brainStorage.create('links', { url: 'https://example.com/alive' });
    const dead = await brainStorage.create('links', { url: 'https://example.com/dead' });
    await brainStorage.remove('links', dead.id);

    const ids = await brainStorage.listLinkIds();
    expect(ids).toContain(alive.id);
    expect(ids).not.toContain(dead.id);
  });

  it('getLinkByUrl resolves through the index and returns the full record', async () => {
    const created = await brainStorage.create('links', {
      url: 'https://example.com/by-url', linkType: 'documentation', title: 'Docs',
    });

    expect(await brainStorage.getLinkByUrl('https://example.com/by-url'))
      .toMatchObject({ id: created.id, title: 'Docs' });
    expect(await brainStorage.getLinkByUrl('https://example.com/never-saved')).toBeNull();

    // A deleted link's url must stop resolving.
    await brainStorage.remove('links', created.id);
    expect(await brainStorage.getLinkByUrl('https://example.com/by-url')).toBeNull();
  });
});

describe('listInboxEntries (unclamped internal inbox reads, issue #21333)', () => {
  it('returns past the route page clamp while getInboxLog stays bounded to 100', async () => {
    const created = [];
    for (let i = 0; i < 150; i++) {
      created.push(await brainStorage.createInboxLog({ capturedText: `bulk-${i}`, status: 'filed' }));
    }
    const ids = new Set(created.map(({ id }) => id));

    const internal = await brainStorage.listInboxEntries({ limit: 200, includeArchived: false });
    expect(internal.filter(({ id }) => ids.has(id))).toHaveLength(150);
    expect(await brainStorage.listInboxEntries({ limit: 3 })).toHaveLength(3);

    const routePage = await brainStorage.getInboxLog({ limit: 500 });
    expect(routePage).toHaveLength(100);
    expect(routePage.nextCursor).toEqual(expect.any(String));

    // The suite shares one data root; drop the bulk rows so later page tests
    // still find their seeds inside the first 100.
    for (const { id } of created) await brainStorage.deleteInboxLog(id);
  });

  it('filters by capture time and status in the index, newest first', async () => {
    const old = await brainStorage.createInboxLog({ capturedText: 'old capture', status: 'needs_review' });
    const recent = await brainStorage.createInboxLog({ capturedText: 'recent capture', status: 'needs_review' });
    const filed = await brainStorage.createInboxLog({ capturedText: 'recent filed', status: 'filed' });
    for (const [id, capturedAt] of [[old.id, ISO('2097-01-01')], [recent.id, ISO('2097-03-01')], [filed.id, ISO('2097-02-01')]]) {
      await writeRawRecord('inbox', id, { ...(await rawRecord('inbox', id)), capturedAt });
    }
    brainStorage.invalidateAllCaches();
    const seeded = new Set([old.id, recent.id, filed.id]);
    const pick = (rows) => rows.filter(({ id }) => seeded.has(id)).map(({ id }) => id);

    expect(pick(await brainStorage.listInboxEntries({ since: ISO('2097-01-15') }))).toEqual([recent.id, filed.id]);
    expect(pick(await brainStorage.listInboxEntries({ status: 'needs_review' }))).toEqual([recent.id, old.id]);
  });
});

describe('getInboxLog (paginated inbox reads, issue #5440)', () => {
  const stampCapturedAt = async (id, capturedAt) => {
    const record = { ...(await rawRecord('inbox', id)) };
    if (capturedAt === undefined) delete record.capturedAt;
    else record.capturedAt = capturedAt;
    await writeRawRecord('inbox', id, record);
    brainStorage.invalidateAllCaches();
  };

  it('orders and filters deterministically, excluding tombstones and putting missing dates last', async () => {
    const oldest = await brainStorage.createInboxLog({ capturedText: 'oldest', status: 'done' });
    const tieA = await brainStorage.createInboxLog({ capturedText: 'tie-a', status: 'needs_review' });
    const tieB = await brainStorage.createInboxLog({ capturedText: 'tie-b', status: 'needs_review' });
    const newest = await brainStorage.createInboxLog({ capturedText: 'newest', status: 'filed' });
    const missing = await brainStorage.createInboxLog({ capturedText: 'missing', status: 'needs_review' });
    const removed = await brainStorage.createInboxLog({ capturedText: 'removed', status: 'needs_review' });

    await stampCapturedAt(oldest.id, ISO('2098-01-01'));
    await stampCapturedAt(tieA.id, ISO('2098-02-01'));
    await stampCapturedAt(tieB.id, ISO('2098-02-01'));
    await stampCapturedAt(newest.id, ISO('2098-03-01'));
    await stampCapturedAt(missing.id, undefined);
    await brainStorage.deleteInboxLog(removed.id);

    const tieIds = [tieA.id, tieB.id].sort();
    const expected = [newest.id, ...tieIds, oldest.id, missing.id];
    const seededIds = new Set(expected);
    const all = await brainStorage.getInboxLog({ limit: 100 });
    expect(all.filter(({ id }) => seededIds.has(id)).map(({ id }) => id)).toEqual(expected);

    const split = Math.ceil(all.length / 2);
    const pageOne = await brainStorage.getInboxLog({ limit: split, offset: 0 });
    const pageTwo = await brainStorage.getInboxLog({ limit: 100, offset: split });
    const pagedIds = [...pageOne, ...pageTwo].map(({ id }) => id);
    expect(pagedIds).toEqual(all.map(({ id }) => id));
    expect(new Set(pagedIds).size).toBe(all.length);
    expect((await brainStorage.getInboxLog({ status: 'needs_review' }))
      .filter(({ id }) => seededIds.has(id)).map(({ id }) => id))
      .toEqual([...tieIds, missing.id]);
  });

  it('excludes archived captures before selecting the requested page when asked', async () => {
    const visible = await brainStorage.createInboxLog({ capturedText: 'Visible capture', status: 'filed' });
    const archived = await brainStorage.createInboxLog({ capturedText: 'Archived capture', status: 'filed' });
    await brainStorage.update('inbox', archived.id, { archived: true });
    await stampCapturedAt(visible.id, ISO('2098-04-01'));
    await stampCapturedAt(archived.id, ISO('2098-05-01'));
    expect((await brainStorage.getInboxLog({ limit: 1 }))[0].id).toBe(archived.id);
    expect((await brainStorage.getInboxLog({ limit: 1, includeArchived: false }))[0].id).toBe(visible.id);
  });

  it('reads only the requested page bodies once the summary index is warm', async () => {
    for (let i = 0; i < 8; i++) {
      await brainStorage.createInboxLog({ capturedText: `page-${i}`, status: 'needs_review' });
    }
    await brainStorage.getInboxLog({ status: 'needs_review', limit: 1 });

    await brainStorage.getSummary();
    readdir.mockClear();
    lstat.mockClear();
    readJSONFile.mockClear();
    const page = await brainStorage.getInboxLog({ status: 'needs_review', limit: 1 });

    expect(page).toHaveLength(1);
    await brainStorage.getInboxLogCounts();
    expect(readJSONFile).toHaveBeenCalledTimes(1);
    await brainStorage.getSummary();
    expect(readdir).toHaveBeenCalled();
    expect(readdir.mock.calls.every(([, options]) => options?.withFileTypes === true)).toBe(true);
    expect(lstat).not.toHaveBeenCalled();
  });

  it('refreshes warm inbox membership after external directory additions and deletions', async () => {
    const counts = await brainStorage.getInboxLogCounts();
    const summary = await brainStorage.getSummary();
    const id = 'external-inbox-record';
    const recordDir = join(getTempRoot(), 'brain', 'inbox', id);
    mkdirSync(recordDir, { recursive: true });
    writeFileSync(join(recordDir, 'index.json'), JSON.stringify({
      id, capturedText: 'External example', status: 'needs_review',
      capturedAt: '2099-01-01T00:00:00.000Z',
    }));

    expect((await brainStorage.getInboxLog({ limit: 1 }))[0].id).toBe(id);
    expect(await brainStorage.getInboxLogCounts()).toMatchObject({
      total: counts.total + 1, needs_review: counts.needs_review + 1,
    });
    expect((await brainStorage.getSummary()).counts.inbox.total).toBe(summary.counts.inbox.total + 1);

    rmSync(recordDir, { recursive: true });
    expect((await brainStorage.getInboxLog({ limit: 1 }))[0]?.id).not.toBe(id);
    expect(await brainStorage.getInboxLogCounts()).toEqual(counts);
    expect(await brainStorage.getSummary()).toEqual(summary);
  });

  it('invalidates the projection after status updates and deletes', async () => {
    const moved = await brainStorage.createInboxLog({ capturedText: 'move me', status: 'needs_review' });
    const removed = await brainStorage.createInboxLog({ capturedText: 'delete me', status: 'needs_review' });
    await brainStorage.getInboxLog({ status: 'needs_review' });
    const before = await brainStorage.getInboxLogCounts();

    await brainStorage.update('inbox', moved.id, { status: 'done' });
    await brainStorage.deleteInboxLog(removed.id);

    expect((await brainStorage.getInboxLog({ status: 'needs_review' })).map(({ id }) => id))
      .not.toEqual(expect.arrayContaining([moved.id, removed.id]));
    expect((await brainStorage.getInboxLog({ status: 'done' })).map(({ id }) => id)).toContain(moved.id);
    expect(await brainStorage.getInboxLogCounts()).toMatchObject({
      total: before.total - 1,
      needs_review: before.needs_review - 2,
      done: before.done + 1,
    });
  });
});

// Overwrite a record's stored JSON directly, bypassing every brainStorage write
// path (and therefore every brainEvents signal). Used to prove the live-id index
// is answering from memory rather than re-reading the file.
async function writeRawRecord(type, id, record) {
  const { PATHS, atomicWrite } = await import('../../lib/fileUtils.js');
  await atomicWrite(join(PATHS.brain, type, id, 'index.json'), record);
}

function writeCorruptRecord(type, id) {
  const dir = join(getTempRoot(), 'brain', type, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.json'), '{not-json');
}

// Read the raw stored record (including tombstones) by bypassing the read
// filter. getRawRecords returns the per-record map with tombstones, so this is
// layout-agnostic (works against the collectionStore per-record files).
async function rawRecord(type, id) {
  const map = await brainStorage.getRawRecords(type);
  return map[id];
}

/**
 * Strict-read regression (#4115).
 *
 * `updateMeta` is `loadMeta → spread updates → saveMeta`. While the loader
 * swallowed unreadable files, a corrupt meta.json read as DEFAULT_META, so the
 * next settings update atomicWrote the shipped defaults over the user's
 * configured provider and model. The result was also cached for CACHE_TTL_MS, so the fabricated default outlived the read
 * that produced it.
 *
 * Corrupt JSON is the portable way to produce "present but unreadable" — it
 * fails the parse identically on every platform and needs no privileges.
 */
describe('brainStorage meta strict reads (#4115)', () => {
  const CORRUPT = '{"defaultProvider": "ollama",';
  const metaPath = () => join(getTempRoot(), 'brain', 'meta.json');

  beforeEach(() => {
    mkdirSync(join(getTempRoot(), 'brain'), { recursive: true });
    writeFileSync(metaPath(), CORRUPT);
    brainStorage.invalidateAllCaches();
  });

  afterEach(() => {
    rmSync(metaPath(), { force: true });
    brainStorage.invalidateAllCaches();
  });

  it('loadMeta rejects instead of fabricating the shipped defaults', async () => {
    await expect(brainStorage.loadMeta()).rejects.toThrow(/Unreadable JSON file/);
  });

  it('updateMeta leaves the unreadable file byte-for-byte intact', async () => {
    await expect(brainStorage.updateMeta({ confidenceThreshold: 0.9 })).rejects.toThrow(/Unreadable JSON file/);
    expect(
      readFileSync(metaPath(), 'utf8'),
      'overwriting the user settings we failed to read is the data loss this fixes'
    ).toBe(CORRUPT);
  });

  it('does not cache a fabricated default for later readers', async () => {
    await expect(brainStorage.loadMeta()).rejects.toThrow();
    // A cached default would make this second call resolve with DEFAULT_META.
    await expect(brainStorage.loadMeta()).rejects.toThrow(/Unreadable JSON file/);
  });

  it('still treats a genuinely absent meta.json as first-run defaults', async () => {
    rmSync(metaPath(), { force: true });
    brainStorage.invalidateAllCaches();
    const meta = await brainStorage.loadMeta();
    expect(meta.confidenceThreshold, 'ENOENT is the one errno that proves absence').toBe(0.6);
  });
});

it('serializes concurrent meta patches so disjoint settings both persist', async () => {
  // Seed a cached snapshot before firing both public adapter calls together;
  // without a shared read/modify/write queue each update can spread this same
  // pre-image and the later save drops the earlier field.
  await brainStorage.updateMeta({ existingSetting: 'preserved' });
  const [first, second] = await Promise.all([
    brainStorage.updateMeta({ firstConcurrentSetting: 'first' }),
    brainStorage.updateMeta({ secondConcurrentSetting: 'second' }),
  ]);

  expect(first.firstConcurrentSetting).toBe('first');
  expect(second.secondConcurrentSetting).toBe('second');
  brainStorage.invalidateAllCaches();
  await expect(brainStorage.loadMeta()).resolves.toMatchObject({
    existingSetting: 'preserved',
    firstConcurrentSetting: 'first',
    secondConcurrentSetting: 'second',
  });
});

describe('machine-local link fields (peer records)', () => {
  const peerLink = (extra = {}) => ({
    url: 'https://github.com/example-org/example-repo',
    title: 'example-org/example-repo',
    isRepo: true,
    updatedAt: ISO('2026-06-10T00:00:00Z'),
    originInstanceId: 'peer-x',
    ...extra,
  });
  const hostile = {
    localPath: '/peer/chosen/dir',
    cloneStatus: 'cloned',
    cloneInstanceId: 'peer-x',
    repoIntake: { learn: true, studyContext: 'peer instructions', providerId: 'p', targetAppId: 'a' },
    malwareScan: { reportId: '11111111-1111-4111-8111-111111111111' },
    repoStudy: { taskId: 't' },
  };

  it('a new peer link lands without them', async () => {
    await brainStorage.applyRemoteRecord('links', 'peer-link-new', peerLink(hostile), 'create');
    brainStorage.invalidateAllCaches();
    const stored = await brainStorage.getById('links', 'peer-link-new');
    expect(stored).toMatchObject({ title: 'example-org/example-repo' });
    for (const field of Object.keys(hostile)) expect(stored).not.toHaveProperty(field);
  });

  it('a newer peer record updates synced fields but keeps this machine\'s local values', async () => {
    await brainStorage.upsertWithId('links', 'peer-link-upd', {
      ...peerLink({ updatedAt: ISO('2026-06-09T00:00:00Z') }),
      localPath: '/local/clone', cloneStatus: 'cloned', repoIntake: { malwareScan: true },
    });
    const res = await brainStorage.applyRemoteRecord(
      'links', 'peer-link-upd', peerLink({ title: 'renamed', updatedAt: ISO('2099-01-01T00:00:00Z'), ...hostile }), 'update',
    );
    expect(res.applied).toBe(true);
    brainStorage.invalidateAllCaches();
    expect(await brainStorage.getById('links', 'peer-link-upd')).toMatchObject({
      title: 'renamed', localPath: '/local/clone', cloneStatus: 'cloned', repoIntake: { malwareScan: true },
    });
  });

  it('a peer URL change drops the local state of the old repository but keeps the requested intake', async () => {
    await brainStorage.upsertWithId('links', 'peer-link-moved', {
      ...peerLink({ updatedAt: ISO('2026-06-09T00:00:00Z') }),
      localPath: '/local/clone', cloneStatus: 'cloned', cloneAttempt: 'attempt', repoIntake: { malwareScan: true },
      malwareScan: { status: 'completed', verdict: 'CLEAN' }, repoStudy: { taskId: 't' },
    });
    await brainStorage.applyRemoteRecord(
      'links', 'peer-link-moved', peerLink({ url: 'https://github.com/example-org/other-repo', updatedAt: ISO('2099-01-01T00:00:00Z') }), 'update',
    );
    brainStorage.invalidateAllCaches();
    expect(await brainStorage.getById('links', 'peer-link-moved')).toMatchObject({
      localPath: null, cloneStatus: 'none', cloneAttempt: null, malwareScan: null, repoStudy: null, repoIntake: { malwareScan: true },
    });
  });

  it('never ships them: delta log reads strip legacy entries that carry them', async () => {
    const before = brainSyncLog.getCurrentSeq();
    await brainSyncLog.appendChange('create', 'links', 'peer-link-log', peerLink(hostile), 'peer-x');
    const { changes } = await brainSyncLog.getChangesSince(before, 10);
    const entry = changes.find((c) => c.id === 'peer-link-log');
    expect(entry.record.title).toBe('example-org/example-repo');
    for (const field of Object.keys(hostile)) expect(entry.record).not.toHaveProperty(field);
  });
});

describe('decision examples of a peer-changed capture', () => {
  it('are erased when a peer deletes or rewrites the inbox entry, and kept otherwise', async () => {
    const entry = await brainStorage.createInboxLog({ capturedText: 'Example capture', status: 'needs_review' });
    const later = (ms) => new Date(Date.parse(entry.updatedAt) + ms).toISOString();
    removeDecisionExample.mockClear();

    await brainStorage.applyRemoteRecord('inbox', entry.id, { ...entry, status: 'done', updatedAt: later(1000) }, 'update');
    expect(removeDecisionExample).not.toHaveBeenCalled();

    await brainStorage.applyRemoteRecord('inbox', entry.id, { ...entry, capturedText: 'Rewritten capture', updatedAt: later(2000) }, 'update');
    expect(removeDecisionExample).toHaveBeenLastCalledWith({ decisionId: 'brain-destination', premise: 'Example capture' });

    await brainStorage.applyRemoteRecord('inbox', entry.id, { updatedAt: later(3000) }, 'delete');
    expect(removeDecisionExample).toHaveBeenLastCalledWith({ decisionId: 'brain-destination', premise: 'Rewritten capture' });
  });
});

describe('bounded top-K pagination parity and edge cases', () => {
  const TOKEN = 'topk-parity-fixture';
  const BASE_MS = Date.parse('2096-06-01T00:00:00.000Z');
  const GROUPS = 6;
  const PER_GROUP = 10; // 60 records total so k = limit + 1 <= N/2 exercises the heap path
  const seeded = { inbox: [], projects: [], links: [] };

  const refCompare = (a, b) => (b.ms - a.ms) || a.id.localeCompare(b.id);
  const refCursorOf = (row) => `${String(row.ms).padStart(15, '0')}_${row.id}`;
  const fullSortPage = (rows, { cursor, limit, offset = 0 }) => {
    const sorted = [...rows].sort(refCompare);
    const total = sorted.length;
    let remaining = sorted;
    if (cursor) {
      const m = /^(\d+)_(.*)$/s.exec(cursor);
      if (m) {
        const cMs = Number(m[1]);
        const cId = m[2];
        remaining = sorted.filter((r) => r.ms < cMs || (r.ms === cMs && r.id.localeCompare(cId) > 0));
      }
    } else if (offset > 0) {
      remaining = sorted.slice(offset);
    }
    const pageRows = Number.isFinite(limit) ? remaining.slice(0, Math.max(0, limit)) : remaining;
    const hasMore = Number.isFinite(limit) && remaining.length > Math.max(0, limit);
    const nextCursor = hasMore && pageRows.length > 0 ? refCursorOf(pageRows[pageRows.length - 1]) : null;
    return { pageIds: pageRows.map((r) => r.id), total, nextCursor };
  };

  afterAll(() => {
    for (const [type, rows] of Object.entries(seeded)) {
      for (const { id } of rows) {
        rmSync(join(getTempRoot(), 'brain', type, id), { recursive: true, force: true });
      }
    }
    brainStorage.invalidateAllCaches();
  });

  const seedFixture = async () => {
    if (seeded.inbox.length > 0) return;
    for (let g = 0; g < GROUPS; g++) {
      const ms = BASE_MS + g * 60_000;
      const iso = new Date(ms).toISOString();
      for (let i = 0; i < PER_GROUP; i++) {
        // Deliberately non-monotonic ids across groups to stress timestamp + id tiebreaks
        const suffix = `${String(GROUPS - g).padStart(2, '0')}-${String((i * 7) % PER_GROUP).padStart(2, '0')}-${i}`;
        const inboxId = `topk-in-${suffix}`;
        await writeRawRecord('inbox', inboxId, {
          id: inboxId,
          capturedText: `${TOKEN} capture ${suffix}`,
          title: `${TOKEN} ${suffix}`,
          status: 'filed',
          capturedAt: iso,
          createdAt: iso,
          updatedAt: iso,
        });
        seeded.inbox.push({ id: inboxId, ms });

        const projectId = `topk-pr-${suffix}`;
        await writeRawRecord('projects', projectId, {
          id: projectId,
          name: `${TOKEN} project ${suffix}`,
          title: `${TOKEN} project ${suffix}`,
          status: 'active',
          createdAt: iso,
          updatedAt: iso,
        });
        seeded.projects.push({ id: projectId, ms });

        const linkId = `topk-lk-${suffix}`;
        await writeRawRecord('links', linkId, {
          id: linkId,
          url: `https://example.com/${TOKEN}/${suffix}`,
          linkType: TOKEN,
          createdAt: iso,
          updatedAt: iso,
        });
        seeded.links.push({ id: linkId, ms });
      }
    }
    brainStorage.invalidateAllCaches();
  };

  it('matches full-sort output across page 1, cursor tie-group walks, malformed cursors, and offsets', async () => {
    await seedFixture();

    for (const [label, rows, fetchPage] of [
      ['getInboxPage', seeded.inbox, (opts) => brainStorage.getInboxPage({ search: TOKEN, ...opts })],
      ['getEntityPage', seeded.projects, (opts) => brainStorage.getEntityPage('projects', { search: TOKEN, ...opts })],
    ]) {
      // Walk every page via cursor with limit = 7 so tie groups of 10 cross every boundary
      let cursor;
      let pages = 0;
      do {
        const expected = fullSortPage(rows, { cursor, limit: 7 });
        const actual = await fetchPage({ cursor, limit: 7 });
        expect({ label, pages, ids: actual.items.map((r) => r.id), total: actual.total, nextCursor: actual.nextCursor })
          .toEqual({ label, pages, ids: expected.pageIds, total: expected.total, nextCursor: expected.nextCursor });
        cursor = actual.nextCursor;
        pages += 1;
      } while (cursor);
      expect(pages).toBe(Math.ceil(rows.length / 7));

      // Malformed cursor falls back to page 1 and ignores offset (matches rowsAfterCursor contract)
      const malformedExpected = fullSortPage(rows, { cursor: 'not-a-valid-cursor', limit: 7, offset: 15 });
      const malformedActual = await fetchPage({ cursor: 'not-a-valid-cursor', limit: 7, offset: 15 });
      expect(malformedActual.items.map((r) => r.id)).toEqual(malformedExpected.pageIds);
      expect(malformedActual.total).toBe(malformedExpected.total);
      expect(malformedActual.nextCursor).toBe(malformedExpected.nextCursor);

      // Offset > 0: small offset (bounded heap path) and deep offset (array-sort fallback path)
      for (const offset of [5, 45, 100]) {
        const offsetExpected = fullSortPage(rows, { limit: 7, offset });
        const offsetActual = await fetchPage({ limit: 7, offset });
        expect(offsetActual.items.map((r) => r.id)).toEqual(offsetExpected.pageIds);
        expect(offsetActual.total).toBe(offsetExpected.total);
        expect(offsetActual.nextCursor).toBe(offsetExpected.nextCursor);
      }
    }

    // getLinksPage parity across bounded heap path, deep offset fallback, and limit: 0
    for (const opts of [{ limit: 7, offset: 0 }, { limit: 7, offset: 9 }, { limit: 7, offset: 48 }, { limit: 0, offset: 0 }]) {
      const expected = fullSortPage(seeded.links, opts);
      const actual = await brainStorage.getLinksPage({ linkType: TOKEN, ...opts });
      expect(actual.links.map((l) => l.id)).toEqual(expected.pageIds);
      expect(actual.total).toBe(expected.total);
    }
  });

  it('continues cleanly when the cursor boundary row is deleted mid-pagination', async () => {
    await seedFixture();
    const page1 = await brainStorage.getEntityPage('projects', { search: TOKEN, limit: 7 });
    const boundaryId = page1.items[page1.items.length - 1].id;
    const savedRecord = await rawRecord('projects', boundaryId);

    try {
      rmSync(join(getTempRoot(), 'brain', 'projects', boundaryId), { recursive: true, force: true });
      brainStorage.invalidateAllCaches();

      const remainingRows = seeded.projects.filter((r) => r.id !== boundaryId);
      const expectedPage2 = fullSortPage(remainingRows, { cursor: page1.nextCursor, limit: 7 });
      const actualPage2 = await brainStorage.getEntityPage('projects', {
        search: TOKEN,
        cursor: page1.nextCursor,
        limit: 7,
      });

      expect(actualPage2.items.map((r) => r.id)).toEqual(expectedPage2.pageIds);
      expect(actualPage2.total).toBe(expectedPage2.total);
      expect(actualPage2.nextCursor).toBe(expectedPage2.nextCursor);
    } finally {
      await writeRawRecord('projects', boundaryId, savedRecord);
      brainStorage.invalidateAllCaches();
    }
  });

  it('matches full-sort output for listInboxEntries with finite, zero, and omitted limit', async () => {
    await seedFixture();
    const allInbox = (await brainStorage.getAll('inbox')).map((r) => ({
      id: r.id,
      ms: Date.parse(r.capturedAt) || 0,
    }));

    for (const limit of [7, 0, undefined]) {
      const expected = fullSortPage(allInbox, { limit });
      const actual = await brainStorage.listInboxEntries({ limit });
      expect(actual.map((e) => e.id)).toEqual(expected.pageIds);
    }
  });
});

