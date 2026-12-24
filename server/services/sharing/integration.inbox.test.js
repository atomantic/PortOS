import { describe, it as vitestIt, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy, mockNoPeerSync, mockNoPeers, mockTestIdentity, ownTestBodies } from '../../lib/mockPathsDataRoot.js';
import { pngBytes, sha256Hex, simulateRemoteSender, tempBuckets } from './integration.testFixtures.js';

const fileUtilsMock = vi.hoisted(() => ({
  atomicWrite: vi.fn(), realAtomicWrite: null,
}));

// Universe builder evaluates `join(PATHS.data, …)` at module-top, so PATHS
// must point at a real dir from the very first import. Allocate a single
// root up-front; per-test setup wipes + reseeds inside it.
const tempData = mkdtempSync(join(tmpdir(), 'portos-sharing-roundtrip-data-'));

let tempBucket;

const owned = ownTestBodies(vitestIt);

const it = owned.it;

// Vitest cancellation ends its wait for a body, not the body's I/O. Settle
// fixture-owned import/export work before retiring any bucket (#12178).
async function cleanupBuckets() {
  try {
    await owned.drain();
  } finally {
    for (const bucket of tempBuckets) rmSync(bucket, { recursive: true, force: true });
    tempBuckets.clear();
  }
}

// makePathsProxy, not a hand-rolled one: this suite listed `data`/`images`/
// `videos` by hand, so `PATHS.imageRefs` — added later — still resolved to the
// install's live `data/image-refs`, and the importer's copyAssetsLocally
// created it and copied bundled reference sheets there on every run (#6176).
// The shared helper re-roots EVERY member that lives under `data/`, so a member
// added tomorrow is covered without touching this file.
vi.mock('../../lib/fileUtils.js', async () =>
  makePathsProxy(await vi.importActual('../../lib/fileUtils.js'), {
    dataRoot: tempData,
    overrides: { atomicWrite: fileUtilsMock.atomicWrite },
  }));

const fileUtilsActual = await vi.importActual('../../lib/fileUtils.js');

fileUtilsMock.realAtomicWrite = fileUtilsActual.atomicWrite;

fileUtilsMock.atomicWrite.mockImplementation((...args) => fileUtilsMock.realAtomicWrite(...args));

// Stub instanceIdentity.getInstanceId so the exporter doesn't try to read the
// real identity.json. Returns a fixed id for assertions.
vi.mock('../instances.js', () => mockNoPeers());

vi.mock('../instanceIdentity.js', () => mockTestIdentity({
  getInstanceId: () => Promise.resolve('test-instance-id'),
}));

vi.mock('./peerSync.js', () => mockNoPeerSync());

// Stub mediaJobQueue.getJob — exporter uses it for full-fidelity gen
// metadata on each shared imageJobId. Returns null so the exporter falls
// through to direct asset copy via imageRefs.
// importArchivedJobs is the importer's only write path into the queue; the
// media-job import test points it at the real queue to pin the persisted file.
const mediaQueue = vi.hoisted(() => ({ actual: null }));

vi.mock('../mediaJobQueue/index.js', () => ({
  getJob: () => null,
  importArchivedJobs: (...args) => mediaQueue.actual.importArchivedJobs(...args),
}));

const buckets = await import('./buckets.js');

const exporter = await import('./exporter.js');

const importer = await import('./importer.js');

const series = await import('../pipeline/series.js');

describe('sharing round-trip', () => {
beforeEach(() => {
    fileUtilsMock.atomicWrite.mockClear();
    fileUtilsMock.atomicWrite.mockImplementation((...args) => fileUtilsMock.realAtomicWrite(...args));
    // Wipe and re-seed the temp data dir + a fake asset for each test.
    rmSync(tempData, { recursive: true, force: true });
    mkdirSync(tempData, { recursive: true });
    mkdirSync(join(tempData, 'images'), { recursive: true });
    mkdirSync(join(tempData, 'videos'), { recursive: true });
    writeFileSync(join(tempData, 'images', 'fakeasset.png'), pngBytes('PNGSTUB'));
    tempBucket = mkdtempSync(join(tmpdir(), 'portos-sharing-roundtrip-bucket-'));
    tempBuckets.add(tempBucket);
  });

afterEach(cleanupBuckets);

// tempData is minted once (module scope) and reused across every test in
  // this file — beforeEach only wipes-and-recreates it, so the LAST test's
  // root is never removed. Clean it once here (#9032).
  afterAll(async () => {
    try {
      await cleanupBuckets();
    } finally {
      rmSync(tempData, { recursive: true, force: true });
    }
  });

it('inbox dedup keeps newer per-sender row when older legacy file processes after it (upgrade scenario)', async () => {
    // During the v1→v2 upgrade a bucket may briefly hold both the new
    // `sub-<kind>-<id>-<sender>.json` and the legacy `sub-<kind>-<id>.json`
    // for the same sender. Lexicographic backlog order visits the new file
    // (with `-`) before the legacy file (with `.`), so without a freshness
    // gate the older legacy manifest would clobber the newer inbox row.
    const bucket = await buckets.createBucket({ name: 'UpgradeBucket', path: tempBucket, mode: 'inbox' });
    const universeBuilder = await import('../universeBuilder.js');
    const u = await universeBuilder.createUniverse({ name: 'U-upgrade' });

    const manifestsDir = join(tempBucket, 'manifests');
    mkdirSync(manifestsDir, { recursive: true });

    // Hand-craft both manifests for the same (universe, sender) pair. The
    // legacy file is OLDER (5 minutes earlier) and uses the pre-v2 name.
    // The per-sender file is NEWER and uses the v2 name.
    const olderTs = '2026-01-01T00:00:00.000Z';
    const newerTs = '2026-01-01T00:05:00.000Z';
    const baseManifest = {
      schemaVersion: 1,
      sharingSchemaVersion: 1,
      producedByVersion: '1.0.0',
      kind: 'universe',
      subscription: { recordKind: 'universe', recordId: u.id },
      senderInstanceId: 'remote-peer-id',
      source: 'remote peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [u.id],
      assetRefs: [],
      collection: null,
      note: null,
    };
    const legacyName = `sub-universe-${u.id}.json`;
    const perSenderName = `sub-universe-${u.id}-remote-peer-id.json`;
    writeFileSync(join(manifestsDir, legacyName), JSON.stringify({
      ...baseManifest, id: 'mfst-legacy-old', createdAt: olderTs,
    }));
    writeFileSync(join(manifestsDir, perSenderName), JSON.stringify({
      ...baseManifest, id: 'mfst-per-sender-new', createdAt: newerTs,
    }));

    // Sanity: lex-sort puts the per-sender file first, legacy after — this is
    // the order the importer's backlog scan walks the directory in.
    expect([legacyName, perSenderName].sort()).toEqual([perSenderName, legacyName]);

    // Mirror records/ so processManifest can locate the universe payload.
    mkdirSync(join(tempBucket, 'records', 'universes'), { recursive: true });
    writeFileSync(
      join(tempBucket, 'records', 'universes', `${u.id}.json`),
      JSON.stringify({ ...u, updatedAt: newerTs }),
    );

    const r1 = await importer.processManifest(bucket.id, perSenderName);
    expect(r1.processed).toBe(true);
    const r2 = await importer.processManifest(bucket.id, legacyName);
    // The older legacy manifest should NOT replace the newer inbox row.
    expect(r2.outcome?.queued).toBe(false);
    expect(r2.outcome?.reason).toBe('inbox-has-newer');

    const finalInbox = await importer.listInbox(bucket.id);
    expect(finalInbox).toHaveLength(1);
    expect(finalInbox[0].manifestId).toBe('mfst-per-sender-new');
    expect(finalInbox[0].createdAt).toBe(newerTs);
  });

it('adopts an imported universe subscription so the source bucket is selected for sharing', async () => {
    const { listSubscriptions, subscriptionFilename, __resetForTests } = await import('./subscriptions.js');
    __resetForTests();
    const bucket = await buckets.createBucket({ name: 'CollabBucket', path: tempBucket, mode: 'auto-merge' });
    const universeBuilder = await import('../universeBuilder.js');
    const u = await universeBuilder.createUniverse({ name: 'Shared Universe' });

    const exp = await exporter.exportUniverse(u.id, bucket.id, {
      subscription: { recordKind: 'universe', recordId: u.id },
    });
    expect(exp.filename).toBe(subscriptionFilename({
      recordKind: 'universe', recordId: u.id, senderInstanceId: 'test-instance-id',
    }));

    await universeBuilder.deleteUniverse(u.id);
    expect(await listSubscriptions({ recordKind: 'universe', recordId: u.id })).toEqual([]);

    simulateRemoteSender(tempBucket, exp.filename);
    const result = await importer.processManifest(bucket.id, exp.filename);
    expect(result.processed).toBe(true);
    expect(result.outcome.adoptedSubscription).toMatchObject({
      bucketId: bucket.id,
      recordKind: 'universe',
      recordId: u.id,
    });

    const restored = await universeBuilder.getUniverse(u.id);
    expect(restored.id).toBe(u.id);
    const subs = await listSubscriptions({ recordKind: 'universe', recordId: u.id });
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      bucketId: bucket.id,
      recordKind: 'universe',
      recordId: u.id,
      adoptedFromImport: true,
      lastManifestId: exp.manifestId,
    });
    expect(subs[0].lastExportedAt).toBe(null);
  });

it('skips self-authored manifests on import and prunes pre-existing self-authored inbox items', async () => {
    const { sharingEvents } = await import('./importer.js');
    const bucket = await buckets.createBucket({ name: 'SelfBucket', path: tempBucket, mode: 'inbox' });

    // Author + export a series locally — the manifest is dropped into our own bucket.
    const s = await series.createSeries({ name: 'Mine', logline: 'Local-only' });
    const exp = await exporter.exportSeries(s.id, bucket.id);
    expect(exp.manifestId).toBeTruthy();

    // The watcher would now pick the manifest up. Process it manually and
    // verify it never enters the inbox — `senderInstanceId === localInstanceId`.
    const res = await importer.processManifest(bucket.id, exp.filename);
    expect(res.skipped).toBe(true);
    expect(res.reason).toBe('self-authored');
    expect(await importer.listInbox(bucket.id)).toEqual([]);

    // Second pass is the cursor's already-processed branch.
    const replay = await importer.processManifest(bucket.id, exp.filename);
    expect(replay.skipped).toBe(true);
    expect(replay.reason).toBe('already-processed');

    // Pre-fix bug: simulate a stale inbox entry from before the filter existed
    // (no senderInstanceId field). processBacklog should backfill from the
    // manifest file on disk and prune it.
    const fs = await import('node:fs');
    const inboxFile = join(tempData, 'sharing', 'inbox', `${bucket.id}.json`);
    mkdirSync(join(tempData, 'sharing', 'inbox'), { recursive: true });
    fs.writeFileSync(inboxFile, JSON.stringify({ items: [{
      manifestId: exp.manifestId,
      manifestFilename: exp.filename,
      kind: 'series',
      subscription: null,
      source: 'antic',
      sourceBio: null,
      createdAt: new Date().toISOString(),
      receivedAt: new Date().toISOString(),
      recordIds: [s.id],
      assetCount: 0,
    }] }));

    const updates = [];
    const onUpdate = (p) => updates.push(p);
    sharingEvents.on('inbox-updated', onUpdate);
    await importer.processBacklog(bucket.id);
    sharingEvents.off('inbox-updated', onUpdate);

    expect(await importer.listInbox(bucket.id)).toEqual([]);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ bucketId: bucket.id });
  });

it('processBacklog prunes orphaned inbox items whose manifest file is no longer in the bucket', async () => {
    const { sharingEvents } = await import('./importer.js');
    const bucket = await buckets.createBucket({ name: 'OrphanBucket', path: tempBucket, mode: 'inbox' });

    const fs = await import('node:fs');
    const inboxFile = join(tempData, 'sharing', 'inbox', `${bucket.id}.json`);
    mkdirSync(join(tempData, 'sharing', 'inbox'), { recursive: true });
    fs.writeFileSync(inboxFile, JSON.stringify({ items: [{
      manifestId: 'orphan-mid',
      manifestFilename: 'this-file-was-deleted-from-the-bucket.json',
      kind: 'universe',
      subscription: null,
      source: 'remote-peer',
      sourceBio: null,
      senderInstanceId: 'some-other-peer',
      createdAt: new Date().toISOString(),
      receivedAt: new Date().toISOString(),
      recordIds: ['u-orphan'],
      assetCount: 0,
    }] }));

    const updates = [];
    const onUpdate = (p) => updates.push(p);
    sharingEvents.on('inbox-updated', onUpdate);
    await importer.processBacklog(bucket.id);
    sharingEvents.off('inbox-updated', onUpdate);

    expect(await importer.listInbox(bucket.id)).toEqual([]);
    expect(updates).toHaveLength(1);
  });

// Rotation-orphan cull — peer reincarnates with a new senderInstanceId
  // (factory reset, new device), and the old identity's inbox row would
  // otherwise persist forever. Cull when same source + same record, but
  // different senderInstanceId, AND the existing row is older than 30 days.
  it('culls a rotation-orphan inbox row when the same source re-shares from a new senderInstanceId after 30+ days', async () => {
    const bucket = await buckets.createBucket({ name: 'RotateBucket', path: tempBucket, mode: 'inbox' });
    const universeBuilder = await import('../universeBuilder.js');
    const u = await universeBuilder.createUniverse({ name: 'Shared Universe' });

    // Pre-seed the inbox with a stale row from peer "Adam's old laptop"
    // (senderInstanceId inst-OLD) — same source as the incoming manifest,
    // same record, 60 days old.
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const fs = await import('node:fs');
    const inboxFile = join(tempData, 'sharing', 'inbox', `${bucket.id}.json`);
    mkdirSync(join(tempData, 'sharing', 'inbox'), { recursive: true });
    fs.writeFileSync(inboxFile, JSON.stringify({ items: [{
      manifestId: 'stale-mfst',
      manifestFilename: `sub-universe-${u.id}-inst-OLD.json`,
      kind: 'universe',
      subscription: { recordKind: 'universe', recordId: u.id },
      source: 'remote-peer',
      sourceBio: null,
      senderInstanceId: 'inst-OLD',
      createdAt: sixtyDaysAgo,
      receivedAt: sixtyDaysAgo,
      recordIds: [u.id],
      assetCount: 0,
    }] }));

    // Now export from the SAME source name but a fresh senderInstanceId.
    const exp = await exporter.exportUniverse(u.id, bucket.id, {
      subscription: { recordKind: 'universe', recordId: u.id },
    });
    simulateRemoteSender(tempBucket, exp.filename, 'inst-NEW');
    // The exporter stamps `source` from the bucket's display name resolver;
    // override on disk to match the pre-seeded row's source so the cull fires.
    const manifestPath = join(tempBucket, 'manifests', exp.filename);
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    m.source = 'remote-peer';
    fs.writeFileSync(manifestPath, JSON.stringify(m));

    await importer.processManifest(bucket.id, exp.filename);

    const after = await importer.listInbox(bucket.id);
    expect(after).toHaveLength(1);
    expect(after[0].senderInstanceId).toBe('inst-NEW');
    expect(after[0].manifestId).not.toBe('stale-mfst');
  });

it('preserves a same-source-different-sender row that is younger than the rotation cull window', async () => {
    const bucket = await buckets.createBucket({ name: 'FreshSourceBucket', path: tempBucket, mode: 'inbox' });
    const universeBuilder = await import('../universeBuilder.js');
    const u = await universeBuilder.createUniverse({ name: 'Co-shared Universe' });

    // Same source name, different senderInstanceId, only 2 days old —
    // could plausibly be a second device of the same user (both named
    // "MacBook") rather than a rotation orphan. Preserve it.
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const fs = await import('node:fs');
    const inboxFile = join(tempData, 'sharing', 'inbox', `${bucket.id}.json`);
    mkdirSync(join(tempData, 'sharing', 'inbox'), { recursive: true });
    fs.writeFileSync(inboxFile, JSON.stringify({ items: [{
      manifestId: 'fresh-other',
      manifestFilename: `sub-universe-${u.id}-inst-OTHER.json`,
      kind: 'universe',
      subscription: { recordKind: 'universe', recordId: u.id },
      source: 'shared-name',
      sourceBio: null,
      senderInstanceId: 'inst-OTHER',
      createdAt: twoDaysAgo,
      receivedAt: twoDaysAgo,
      recordIds: [u.id],
      assetCount: 0,
    }] }));

    const exp = await exporter.exportUniverse(u.id, bucket.id, {
      subscription: { recordKind: 'universe', recordId: u.id },
    });
    simulateRemoteSender(tempBucket, exp.filename, 'inst-ME');
    const manifestPath = join(tempBucket, 'manifests', exp.filename);
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    m.source = 'shared-name';
    fs.writeFileSync(manifestPath, JSON.stringify(m));

    await importer.processManifest(bucket.id, exp.filename);

    const after = await importer.listInbox(bucket.id);
    // Both rows should remain — fresh peer + new arrival.
    expect(after).toHaveLength(2);
    const senders = after.map((r) => r.senderInstanceId).sort();
    expect(senders).toEqual(['inst-ME', 'inst-OTHER']);
  });

it('persists a rotation-orphan cull even when the freshness gate forces an early inbox-has-newer return', async () => {
    // Regression: the cull mutates inbox.items before the freshness gate
    // runs. If an older manifest from the same sender arrives after the
    // newer one is already in the inbox, the freshness gate short-circuits
    // with `inbox-has-newer` — the cull removals on the OTHER (rotated)
    // sender's row must still be persisted, otherwise the orphan survives
    // until the next non-stale arrival.
    const bucket = await buckets.createBucket({ name: 'RotateAndStaleBucket', path: tempBucket, mode: 'inbox' });
    const universeBuilder = await import('../universeBuilder.js');
    const u = await universeBuilder.createUniverse({ name: 'Multi-state Universe' });

    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const fs = await import('node:fs');
    const inboxFile = join(tempData, 'sharing', 'inbox', `${bucket.id}.json`);
    mkdirSync(join(tempData, 'sharing', 'inbox'), { recursive: true });
    fs.writeFileSync(inboxFile, JSON.stringify({ items: [
      // Rotation orphan — different sender, same source, 60 days old.
      // Must be culled by the incoming manifest.
      {
        manifestId: 'rotation-orphan',
        manifestFilename: `sub-universe-${u.id}-inst-OLD.json`,
        kind: 'universe',
        subscription: { recordKind: 'universe', recordId: u.id },
        source: 'remote-peer',
        sourceBio: null,
        senderInstanceId: 'inst-OLD',
        createdAt: sixtyDaysAgo,
        receivedAt: sixtyDaysAgo,
        recordIds: [u.id],
        assetCount: 0,
      },
      // Same-sender row newer than the incoming manifest below — triggers
      // the freshness gate's `inbox-has-newer` early return.
      {
        manifestId: 'fresh-newer',
        manifestFilename: `sub-universe-${u.id}-inst-NEW.json`,
        kind: 'universe',
        subscription: { recordKind: 'universe', recordId: u.id },
        source: 'remote-peer',
        sourceBio: null,
        senderInstanceId: 'inst-NEW',
        createdAt: yesterday,
        receivedAt: yesterday,
        recordIds: [u.id],
        assetCount: 0,
      },
    ] }));

    // Synthesize an OLDER manifest from the same fresh sender so the
    // freshness gate fires (existing.createdAt > manifest.createdAt).
    const exp = await exporter.exportUniverse(u.id, bucket.id, {
      subscription: { recordKind: 'universe', recordId: u.id },
    });
    simulateRemoteSender(tempBucket, exp.filename, 'inst-NEW');
    const manifestPath = join(tempBucket, 'manifests', exp.filename);
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    m.source = 'remote-peer';
    // Older than the pre-seeded `fresh-newer` row.
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    m.createdAt = twoDaysAgo;
    fs.writeFileSync(manifestPath, JSON.stringify(m));

    const outcome = await importer.processManifest(bucket.id, exp.filename);
    expect(outcome.outcome?.queued).toBe(false);
    expect(outcome.outcome?.reason).toBe('inbox-has-newer');

    // Despite the early return, the cull must have persisted: only the
    // newer same-sender row remains.
    const after = await importer.listInbox(bucket.id);
    expect(after).toHaveLength(1);
    expect(after[0].manifestId).toBe('fresh-newer');
    expect(after[0].senderInstanceId).toBe('inst-NEW');
  });

it('preserves a different-source row even when older than the rotation cull window', async () => {
    const bucket = await buckets.createBucket({ name: 'OtherSourceBucket', path: tempBucket, mode: 'inbox' });
    const universeBuilder = await import('../universeBuilder.js');
    const u = await universeBuilder.createUniverse({ name: 'Public Universe' });

    // Different source name, different senderInstanceId — definitely a
    // different peer, regardless of age. Preserve.
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const fs = await import('node:fs');
    const inboxFile = join(tempData, 'sharing', 'inbox', `${bucket.id}.json`);
    mkdirSync(join(tempData, 'sharing', 'inbox'), { recursive: true });
    fs.writeFileSync(inboxFile, JSON.stringify({ items: [{
      manifestId: 'different-peer',
      manifestFilename: `sub-universe-${u.id}-inst-PEER-B.json`,
      kind: 'universe',
      subscription: { recordKind: 'universe', recordId: u.id },
      source: 'peer-bob',
      sourceBio: null,
      senderInstanceId: 'inst-PEER-B',
      createdAt: sixtyDaysAgo,
      receivedAt: sixtyDaysAgo,
      recordIds: [u.id],
      assetCount: 0,
    }] }));

    const exp = await exporter.exportUniverse(u.id, bucket.id, {
      subscription: { recordKind: 'universe', recordId: u.id },
    });
    simulateRemoteSender(tempBucket, exp.filename, 'inst-PEER-A');
    const manifestPath = join(tempBucket, 'manifests', exp.filename);
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    m.source = 'peer-alice';
    fs.writeFileSync(manifestPath, JSON.stringify(m));

    await importer.processManifest(bucket.id, exp.filename);

    const after = await importer.listInbox(bucket.id);
    expect(after).toHaveLength(2);
    const sources = after.map((r) => r.source).sort();
    expect(sources).toEqual(['peer-alice', 'peer-bob']);
  });

it('content-addressed blob is shared when two manifests reference identical bytes under different filenames', async () => {
    const bucket = await buckets.createBucket({ name: 'DedupBucket', path: tempBucket, mode: 'auto-merge' });
    const fs = await import('node:fs');
    const universeBuilder = await import('../universeBuilder.js');
    const mediaCollections = await import('../mediaCollections.js');

    // Two distinct filenames, identical bytes.
    const sharedBytes = pngBytes('SHARED-PNG-PAYLOAD');
    fs.writeFileSync(join(tempData, 'images', 'alpha.png'), sharedBytes);
    fs.writeFileSync(join(tempData, 'images', 'beta.png'), sharedBytes);
    const hash = sha256Hex(sharedBytes);

    // Universe A references alpha.png.
    const uniA = await universeBuilder.createUniverse({ name: 'UA' });
    const collA = await mediaCollections.findOrCreateCollectionByName({
      name: `Universe: ${uniA.name}`, description: '', universeId: uniA.id,
    });
    await mediaCollections.addItem(collA.id, { kind: 'image', ref: 'alpha.png' });
    const expA = await exporter.exportUniverse(uniA.id, bucket.id);

    // Universe B references beta.png — same bytes, different filename.
    const uniB = await universeBuilder.createUniverse({ name: 'UB' });
    const collB = await mediaCollections.findOrCreateCollectionByName({
      name: `Universe: ${uniB.name}`, description: '', universeId: uniB.id,
    });
    await mediaCollections.addItem(collB.id, { kind: 'image', ref: 'beta.png' });
    const expB = await exporter.exportUniverse(uniB.id, bucket.id);

    // Both manifests point at the same blob path; only one on-disk blob file exists
    // (the dotfile `.index.json` is the per-bucket source→hash cache, not a blob).
    expect(fs.existsSync(join(tempBucket, 'assets', 'blobs', hash))).toBe(true);
    // Filter out: dotfiles (.index.json source-hash cache) AND .metadata.json
    // sidecars (which mirror the source-side sidecars created by the new
    // cross-transport SHA-256 cache in lib/assetHash.js). The point of the
    // assertion is "only ONE actual blob exists for two manifests that share
    // bytes" — the sidecar is provenance metadata, not a duplicate blob.
    const blobs = fs.readdirSync(join(tempBucket, 'assets', 'blobs'))
      .filter((f) => !f.startsWith('.') && !f.endsWith('.metadata.json'));
    expect(blobs).toEqual([hash]);

    // Each manifest's assetRef carries the hash + its own original filename.
    const mA = JSON.parse(fs.readFileSync(join(tempBucket, 'manifests', expA.filename), 'utf-8'));
    const mB = JSON.parse(fs.readFileSync(join(tempBucket, 'manifests', expB.filename), 'utf-8'));
    expect(mA.assetRefs).toContainEqual({ kind: 'image', ref: 'alpha.png', hash });
    expect(mB.assetRefs).toContainEqual({ kind: 'image', ref: 'beta.png', hash });

    // Import path: each manifest restores its filename in the local data dir.
    fs.rmSync(join(tempData, 'images', 'alpha.png'), { force: true });
    fs.rmSync(join(tempData, 'images', 'beta.png'), { force: true });
    await mediaCollections.deleteCollection(collA.id);
    await mediaCollections.deleteCollection(collB.id);
    await universeBuilder.deleteUniverse(uniA.id);
    await universeBuilder.deleteUniverse(uniB.id);

    simulateRemoteSender(tempBucket, expA.filename);
    simulateRemoteSender(tempBucket, expB.filename);
    await importer.processManifest(bucket.id, expA.filename);
    await importer.processManifest(bucket.id, expB.filename);

    expect(fs.existsSync(join(tempData, 'images', 'alpha.png'))).toBe(true);
    expect(fs.existsSync(join(tempData, 'images', 'beta.png'))).toBe(true);
    expect(fs.readFileSync(join(tempData, 'images', 'alpha.png'))).toEqual(sharedBytes);
    expect(fs.readFileSync(join(tempData, 'images', 'beta.png'))).toEqual(sharedBytes);
  });

it('importer rejects manifest asset refs whose hash is not a 64-char hex string (path-traversal guard)', async () => {
    const bucket = await buckets.createBucket({ name: 'HostileBucket', path: tempBucket, mode: 'auto-merge' });
    const fs = await import('node:fs');
    const { SHARING_SCHEMA_VERSION } = await import('./version.js');

    // Plant a file outside the blob dir that a path-traversal attempt would target.
    const secretsDir = mkdtempSync(join(tmpdir(), 'portos-sharing-hostile-secret-'));
    const secretPath = join(secretsDir, 'secret.txt');
    fs.writeFileSync(secretPath, 'SECRET-CONTENT-DO-NOT-LEAK');

    // Compute the traversal that would escape <bucket>/assets/blobs/ and
    // land on the planted secret. Use forward slashes — path.join normalizes.
    const rel = ['..', '..', '..', '..', '..', '..', '..', '..', '..'].join('/')
      + secretPath.replace(/\\/g, '/');

    const universeBuilder = await import('../universeBuilder.js');
    const u = await universeBuilder.createUniverse({ name: 'Hostile Universe' });
    fs.mkdirSync(join(tempBucket, 'records', 'universes'), { recursive: true });
    fs.writeFileSync(join(tempBucket, 'records', 'universes', `${u.id}.json`), JSON.stringify({
      ...u,
      origin: {
        bucketId: bucket.id, bucketName: bucket.name,
        source: 'hostile-peer', sourceBio: null,
        manifestId: 'mfst-hostile', importedAt: new Date().toISOString(),
      },
    }));
    await universeBuilder.deleteUniverse(u.id);

    // Hostile manifest: hash is a relative path traversing out of the blob dir.
    const hostileManifest = {
      id: 'mfst-hostile',
      schemaVersion: SHARING_SCHEMA_VERSION,
      sharingSchemaVersion: SHARING_SCHEMA_VERSION,
      producedByVersion: '9.9.9',
      createdAt: new Date().toISOString(),
      kind: 'universe',
      senderInstanceId: 'hostile-peer',
      source: 'Hostile Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [u.id],
      assetRefs: [{ kind: 'image', ref: 'pwned.png', hash: rel }],
      note: null,
    };
    const filename = `2099-01-01T00-00-00-000Z-hostile-peer-${hostileManifest.id}.json`;
    fs.mkdirSync(join(tempBucket, 'manifests'), { recursive: true });
    fs.writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(hostileManifest));

    const result = await importer.processManifest(bucket.id, filename);
    // The universe record imports fine; the asset ref is dropped at the
    // manifest-parse boundary so no file copy is attempted.
    expect(result.processed).toBe(true);
    // The hostile file MUST NOT have been copied into the local data dirs.
    expect(fs.existsSync(join(tempData, 'images', 'pwned.png'))).toBe(false);
    expect(fs.existsSync(join(tempData, 'images', 'secret.txt'))).toBe(false);

    // The secret on disk should be untouched.
    expect(fs.readFileSync(secretPath, 'utf-8')).toBe('SECRET-CONTENT-DO-NOT-LEAK');

    rmSync(secretsDir, { recursive: true, force: true });
  });

it('bucketBlobPath / bucketBlobSidecarPath throw on malformed hash (defense-in-depth)', async () => {
    const bogus = [
      '../../../../etc/hosts',
      'ABCDEF', // uppercase — must be lowercase
      'g'.repeat(64), // not hex
      '0'.repeat(63), // wrong length
      '0'.repeat(65),
      '',
      null,
      undefined,
      42,
    ];
    for (const h of bogus) {
      expect(() => buckets.bucketBlobPath(tempBucket, h)).toThrow();
      expect(() => buckets.bucketBlobSidecarPath(tempBucket, h)).toThrow();
    }
    // Valid hash passes.
    const ok = sha256Hex('whatever');
    expect(buckets.bucketBlobPath(tempBucket, ok)).toBe(join(tempBucket, 'assets', 'blobs', ok));
    expect(buckets.bucketBlobSidecarPath(tempBucket, ok)).toBe(join(tempBucket, 'assets', 'blobs', `${ok}.metadata.json`));
  });

it('importer falls back to legacy assets/<kind>/<filename> when manifest asset ref omits hash (v1 compat)', async () => {
    const bucket = await buckets.createBucket({ name: 'LegacyImportBucket', path: tempBucket, mode: 'auto-merge' });
    const fs = await import('node:fs');
    const { SHARING_SCHEMA_VERSION } = await import('./version.js');

    // Hand-craft a v1-style bucket: blob lives at assets/images/<filename>,
    // manifest's assetRefs has no `hash` field, schemaVersion: 1.
    fs.mkdirSync(join(tempBucket, 'assets', 'images'), { recursive: true });
    fs.writeFileSync(join(tempBucket, 'assets', 'images', 'legacy-v1.png'), pngBytes('V1BYTES'));

    const universeBuilder = await import('../universeBuilder.js');
    const u = await universeBuilder.createUniverse({ name: 'Legacy v1 Universe' });
    fs.writeFileSync(join(tempBucket, 'records', 'universes', `${u.id}.json`), JSON.stringify({
      ...u,
      origin: {
        bucketId: bucket.id, bucketName: bucket.name,
        source: 'old-peer', sourceBio: null,
        manifestId: 'mfst-v1', importedAt: new Date().toISOString(),
      },
    }));
    await universeBuilder.deleteUniverse(u.id);

    const v1Manifest = {
      id: 'mfst-v1',
      schemaVersion: 1,
      sharingSchemaVersion: 1,
      producedByVersion: '1.0.0',
      createdAt: new Date().toISOString(),
      kind: 'universe',
      senderInstanceId: 'old-peer',
      source: 'Old Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [u.id],
      assetRefs: [{ kind: 'image', ref: 'legacy-v1.png' }],   // no hash
      note: null,
    };
    const filename = `2000-01-01T00-00-00-000Z-old-peer-${v1Manifest.id}.json`;
    fs.writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(v1Manifest));
    expect(SHARING_SCHEMA_VERSION).toBeGreaterThanOrEqual(2); // sanity

    const result = await importer.processManifest(bucket.id, filename);
    expect(result.processed).toBe(true);
    expect(result.pending).toBeFalsy();

    // Asset blob made it to the local data dir via the legacy path.
    expect(fs.existsSync(join(tempData, 'images', 'legacy-v1.png'))).toBe(true);
    expect(fs.readFileSync(join(tempData, 'images', 'legacy-v1.png'))).toEqual(pngBytes('V1BYTES'));
  });
});
