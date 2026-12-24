import { describe, it as vitestIt, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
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

const issues = await import('../pipeline/issues.js');

const universeSvc = await import('../universeBuilder.js');

const manuscriptReview = await import('../pipeline/manuscriptReview.js');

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

it('keeps a manifest retryable when the bundled review merge fails (no silent drop)', async () => {
    const bucket = await buckets.createBucket({ name: 'ReviewFailBucket', path: tempBucket, mode: 'auto-merge' });
    const s = await series.createSeries({ name: 'Review Fail Series', logline: 'A' });
    await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
    await manuscriptReview.seedReviewFromFindings(s.id, [
      { problem: 'Act II sags', severity: 'medium', anchorQuote: 'the road', issueNumber: 1 },
    ]);
    const exp = await exporter.exportSeries(s.id, bucket.id);
    await series.deleteSeries(s.id);

    // Force a transient review-merge failure on the FIRST import attempt.
    const spy = vi.spyOn(manuscriptReview, 'mergeReviewFromSync').mockRejectedValueOnce(new Error('disk full'));
    simulateRemoteSender(tempBucket, exp.filename);
    const r1 = await importer.processManifest(bucket.id, exp.filename);
    // Manifest stays pending (cursor un-advanced) so the watcher retries —
    // the review is NOT silently dropped.
    expect(r1.pending).toBe(true);
    expect(r1.outcome.pendingReviewMergeFailures).toContain(s.id);
    spy.mockRestore();

    // Re-process (manifest was kept retryable) — now the review lands.
    const r2 = await importer.processManifest(bucket.id, exp.filename);
    expect(r2.pending).toBeFalsy();
    const restored = await manuscriptReview.getReview(s.id);
    expect(restored.comments).toHaveLength(1);
  });

it('a remote orphan series (universeId null) preserves the local universe link instead of aborting the import', async () => {
    const bucket = await buckets.createBucket({ name: 'OrphanLinkBucket', path: tempBucket, mode: 'auto-merge' });
    const u = await universeSvc.createUniverse({ name: 'Linked Universe' });
    const s = await series.createSeries({ name: 'Linked Series', universeId: u.id });
    const exp = await exporter.exportSeries(s.id, bucket.id);

    // Rewrite the exported series record to look like an ORPHAN (no universeId)
    // with a newer updatedAt — mimics an older/cleared peer. Before the fix this
    // tripped updateSeries's "cannot unlink" guard and threw, aborting the whole
    // manifest import; now the importer preserves the local link.
    const seriesRecPath = join(tempBucket, 'records', 'series', `${s.id}.json`);
    const rec = JSON.parse(readFileSync(seriesRecPath, 'utf-8'));
    rec.universeId = null;
    rec.updatedAt = '2999-01-01T00:00:00.000Z';
    writeFileSync(seriesRecPath, JSON.stringify(rec, null, 2));

    simulateRemoteSender(tempBucket, exp.filename);
    const r = await importer.processManifest(bucket.id, exp.filename);
    expect(r.processed).toBe(true);
    expect(r.outcome.recordImportFailures).toBeFalsy();

    // Link preserved (not unlinked), and the series survived the import.
    const after = await series.getSeries(s.id);
    expect(after.universeId).toBe(u.id);
    // Kept fields move the clock past the sender's, so it takes them back.
    expect(after.updatedAt).toBe('2999-01-01T00:00:00.001Z');
  });

it('seeds a conflict-journal base hash when a series is first imported (so its first divergence is journaled)', async () => {
    const bucket = await buckets.createBucket({ name: 'BaseSeedBucket', path: tempBucket, mode: 'auto-merge' });
    const u = await universeSvc.createUniverse({ name: 'Seed Universe' });
    const s = await series.createSeries({ name: 'Seed Series', universeId: u.id });
    const exp = await exporter.exportSeries(s.id, bucket.id);

    // Drop the local copy so the import is a fresh INSERT (the branch that
    // previously skipped base-hash seeding).
    await series.deleteSeries(s.id);
    simulateRemoteSender(tempBucket, exp.filename);
    await importer.processManifest(bucket.id, exp.filename);

    const baseHashPath = join(tempData, 'sharing', 'sync_base_hashes.json');
    const baseHashes = JSON.parse(readFileSync(baseHashPath, 'utf-8'));
    expect(baseHashes[`series:${s.id}`]).toBeTruthy();
  });

it('re-importing the same manifest is a no-op (cursor dedup)', async () => {
    const bucket = await buckets.createBucket({ name: 'D', path: tempBucket, mode: 'auto-merge' });
    const s = await series.createSeries({ name: 'X' });
    const exp = await exporter.exportSeries(s.id, bucket.id);
    await series.deleteSeries(s.id);
    simulateRemoteSender(tempBucket, exp.filename);

    const r1 = await importer.processManifest(bucket.id, exp.filename);
    expect(r1.processed).toBe(true);

    const r2 = await importer.processManifest(bucket.id, exp.filename);
    expect(r2.skipped).toBe(true);
    expect(r2.reason).toBe('already-processed');
  });

it('universe export bundles the linked collection — recipient gains the items', async () => {
    const bucket = await buckets.createBucket({ name: 'CollabBucket', path: tempBucket, mode: 'auto-merge' });
    const universeBuilder = await import('../universeBuilder.js');
    const mediaCollections = await import('../mediaCollections.js');
    const u = await universeBuilder.createUniverse({ name: 'Linked Universe' });

    // Pretend universe-builder rendered two images and filed them into a
    // collection. Each item.ref points at a real file in tempData/images
    // (we seeded 'fakeasset.png' in beforeEach, but for variety, add another).
    const fs = await import('node:fs');
    fs.writeFileSync(join(tempData, 'images', 'second.png'), pngBytes('PNG2'));
    const collection = await mediaCollections.findOrCreateCollectionByName({
      name: `Universe: ${u.name}`, description: 'Linked', universeId: u.id,
    });
    await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'fakeasset.png' });
    await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'second.png' });

    // Export the universe — manifest should carry the collection payload
    // and assets should land in the bucket.
    const exp = await exporter.exportUniverse(u.id, bucket.id);
    expect(exp.assetCount).toBeGreaterThanOrEqual(2);
    const manifestFile = exp.filename;
    const manifest = JSON.parse(fs.readFileSync(join(tempBucket, 'manifests', manifestFile), 'utf-8'));
    expect(manifest.collection).toMatchObject({ universeId: u.id });
    expect(manifest.collection.items).toHaveLength(2);
    expect(fs.existsSync(join(tempBucket, 'assets', 'blobs', sha256Hex(pngBytes('PNG2'))))).toBe(true);

    // Drop the local collection + universe, then re-process: the importer
    // should recreate both, find-or-create the local collection by
    // universeId, and merge the items in.
    await mediaCollections.deleteCollection(collection.id);
    await universeBuilder.deleteUniverse(u.id);
    expect((await mediaCollections.listCollections()).find((c) => c.universeId === u.id)).toBeUndefined();

    simulateRemoteSender(tempBucket, manifestFile);
    const r = await importer.processManifest(bucket.id, manifestFile);
    expect(r.processed).toBe(true);
    expect(r.outcome.collectionItemsAdded).toBe(2);

    const localCollections = await mediaCollections.listCollections();
    const restoredCollection = localCollections.find((c) => c.universeId === u.id);
    expect(restoredCollection).toBeTruthy();
    expect(restoredCollection.items.map((i) => i.ref).sort()).toEqual(['fakeasset.png', 'second.png']);
    // Asset blobs are back in the local data/images pool.
    expect(fs.existsSync(join(tempData, 'images', 'second.png'))).toBe(true);
  });

it('series export bundles the per-series collection when the series has no universe', async () => {
    // A series without a universeId — covers auto-file into a per-series
    // "Series: <name>" collection (mediaCollections.seriesId stamp) and the
    // exporter must bundle that into manifest.collection so the recipient
    // sees the same covers alongside the series record.
    const bucket = await buckets.createBucket({ name: 'SeriesCollBucket', path: tempBucket, mode: 'auto-merge' });
    const mediaCollections = await import('../mediaCollections.js');
    const s = await series.createSeries({ name: 'Indie Saga', logline: 'L' });

    const fs = await import('node:fs');
    fs.writeFileSync(join(tempData, 'images', 'cover-a.png'), pngBytes('COVA'));
    fs.writeFileSync(join(tempData, 'images', 'cover-b.png'), pngBytes('COVB'));
    const collection = await mediaCollections.findOrCreateSeriesCollection({
      seriesId: s.id, seriesName: s.name,
    });
    await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'cover-a.png' });
    await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'cover-b.png' });

    // Export — manifest must carry the seriesId-keyed collection payload.
    const exp = await exporter.exportSeries(s.id, bucket.id);
    const manifest = JSON.parse(fs.readFileSync(join(tempBucket, 'manifests', exp.filename), 'utf-8'));
    expect(manifest.collection).toMatchObject({ seriesId: s.id });
    expect(manifest.collection.universeId).toBeUndefined();
    expect(manifest.collection.items.map((i) => i.ref).sort()).toEqual(['cover-a.png', 'cover-b.png']);
    expect(fs.existsSync(join(tempBucket, 'assets', 'blobs', sha256Hex(pngBytes('COVA'))))).toBe(true);
    expect(fs.existsSync(join(tempBucket, 'assets', 'blobs', sha256Hex(pngBytes('COVB'))))).toBe(true);

    // Drop the local collection + series, then re-process: importer
    // restores the series and find-or-creates the local per-series
    // collection by seriesId, unioning the items in.
    await mediaCollections.deleteCollection(collection.id);
    await series.deleteSeries(s.id);
    expect((await mediaCollections.listCollections()).find((c) => c.seriesId === s.id)).toBeUndefined();

    simulateRemoteSender(tempBucket, exp.filename);
    const r = await importer.processManifest(bucket.id, exp.filename);
    expect(r.processed).toBe(true);
    expect(r.outcome.collectionItemsAdded).toBe(2);

    const localCollections = await mediaCollections.listCollections();
    const restored = localCollections.find((c) => c.seriesId === s.id);
    expect(restored).toBeTruthy();
    expect(restored.name).toBe('Series: Indie Saga');
    expect(restored.items.map((i) => i.ref).sort()).toEqual(['cover-a.png', 'cover-b.png']);
    // Asset blobs are back in the local data/images pool.
    expect(fs.existsSync(join(tempData, 'images', 'cover-a.png'))).toBe(true);
    expect(fs.existsSync(join(tempData, 'images', 'cover-b.png'))).toBe(true);
  });

for (const mode of ['auto-merge', 'inbox']) {
    for (const [kind, failedWrite] of [
      ['universe', 'findOrCreateUniverseCollection'],
      ['series', 'findOrCreateSeriesCollection'],
      ['universe', 'addItem'],
    ]) {
      it(`keeps a ${mode} collection import retryable when ${failedWrite} fails`, async () => {
        const bucket = await buckets.createBucket({ name: 'CollectionRetryBucket', path: tempBucket, mode });
        const mediaCollections = await import('../mediaCollections.js');
        const { readCursor, hasBeenProcessed } = await import('./manifest.js');
        const isUniverse = kind === 'universe';
        const owner = await (isUniverse ? universeSvc.createUniverse : series.createSeries)({ name: 'Collection Retry' });
        const collection = isUniverse
          ? await mediaCollections.findOrCreateUniverseCollection({ universeId: owner.id, universeName: owner.name })
          : await mediaCollections.findOrCreateSeriesCollection({ seriesId: owner.id, seriesName: owner.name });
        writeFileSync(join(tempData, 'images', 'second.png'), pngBytes('SECOND'));
        await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'fakeasset.png' });
        await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'second.png' });
        const exp = await (isUniverse ? exporter.exportUniverse : exporter.exportSeries)(owner.id, bucket.id);
        await mediaCollections.deleteCollection(collection.id);
        simulateRemoteSender(tempBucket, exp.filename);
        if (mode === 'inbox') await importer.processManifest(bucket.id, exp.filename);

        const expectedFailures = [failedWrite === 'addItem' ? 'image:fakeasset.png' : `${kind}:${owner.id}`];
        const spy = vi.spyOn(mediaCollections, failedWrite).mockRejectedValueOnce(new Error('simulated disk failure'));
        try {
          if (mode === 'inbox') {
            await expect(importer.promoteInboxItem(bucket.id, exp.manifestId)).rejects.toMatchObject({
              code: 'SHARING_COLLECTION_MERGE_FAILED',
              pendingCollectionMergeFailures: expectedFailures,
            });
            expect(await importer.listInbox(bucket.id)).toMatchObject([{ manifestId: exp.manifestId }]);
          } else {
            const first = await importer.processManifest(bucket.id, exp.filename);
            expect(first).toMatchObject({ pending: true, outcome: {
              collectionMergeFailures: expectedFailures,
              pendingCollectionMergeFailures: expectedFailures,
            } });
            expect(hasBeenProcessed(await readCursor(bucket.id), exp.filename, exp.manifestId)).toBe(false);
          }
        } finally {
          spy.mockRestore();
        }

        const retry = mode === 'inbox'
          ? await importer.promoteInboxItem(bucket.id, exp.manifestId)
          : await importer.processManifest(bucket.id, exp.filename);
        expect(retry.outcome.collectionMergeFailures).toBeNull();
        // When the first item fails, the second lands before retry. Retrying
        // adds the missing item and treats the persisted second one as a duplicate.
        expect(retry.outcome.collectionItemsAdded).toBe(failedWrite === 'addItem' ? 1 : 2);
        if (mode === 'inbox') {
          expect(retry.promoted).toBe(true);
          expect(await importer.listInbox(bucket.id)).toEqual([]);
        } else {
          expect(retry.pending).toBeFalsy();
          expect(hasBeenProcessed(await readCursor(bucket.id), exp.filename, exp.manifestId)).toBe(true);
        }
        const restored = await (isUniverse ? mediaCollections.findCollectionByUniverseId : mediaCollections.findCollectionBySeriesId)(owner.id);
        expect(restored.items.map(({ ref }) => ref).sort()).toEqual(['fakeasset.png', 'second.png']);
      });
    }
  }

it('series export prefers the universe-linked collection when both exist', async () => {
    // A series can in principle be linked to a universe (universe-owned
    // collection) AND have a stray per-series collection (e.g. from a
    // prior universeless phase). The exporter prefers the universe one
    // since it represents the canonical bucket for that universe.
    const bucket = await buckets.createBucket({ name: 'BothBucket', path: tempBucket, mode: 'auto-merge' });
    const universeBuilder = await import('../universeBuilder.js');
    const mediaCollections = await import('../mediaCollections.js');
    const u = await universeBuilder.createUniverse({ name: 'Linked' });
    const s = await series.createSeries({ name: 'Series', universeId: u.id });

    const fs = await import('node:fs');
    fs.writeFileSync(join(tempData, 'images', 'uni.png'), pngBytes('UNI'));
    fs.writeFileSync(join(tempData, 'images', 'ser.png'), pngBytes('SER'));

    const uniColl = await mediaCollections.findOrCreateUniverseCollection({
      universeId: u.id, universeName: u.name,
    });
    await mediaCollections.addItem(uniColl.id, { kind: 'image', ref: 'uni.png' });

    const serColl = await mediaCollections.findOrCreateSeriesCollection({
      seriesId: s.id, seriesName: s.name,
    });
    await mediaCollections.addItem(serColl.id, { kind: 'image', ref: 'ser.png' });

    const exp = await exporter.exportSeries(s.id, bucket.id);
    const manifest = JSON.parse(fs.readFileSync(join(tempBucket, 'manifests', exp.filename), 'utf-8'));
    expect(manifest.collection).toMatchObject({ universeId: u.id });
    expect(manifest.collection.items.map((i) => i.ref)).toEqual(['uni.png']);
  });

it('linked series never falls through to a stray seriesId-stamped collection', async () => {
    // A series can be linked to a universe AND have a stray per-series
    // collection from a prior universeless phase (or an orphan after
    // `unlinkCollectionsForUniverse` recovery). When the universe-linked
    // collection happens to be absent at export time (mid-migration, or
    // a manual deletion), the exporter must NOT silently fall back to the
    // stale seriesId-stamped collection — linked series export under the
    // universe-collection contract or no collection payload at all.
    const bucket = await buckets.createBucket({ name: 'LinkedNoUniColl', path: tempBucket, mode: 'auto-merge' });
    const universeBuilder = await import('../universeBuilder.js');
    const mediaCollections = await import('../mediaCollections.js');
    const u = await universeBuilder.createUniverse({ name: 'CanonOnly' });
    const s = await series.createSeries({ name: 'Bound', universeId: u.id });

    const fs = await import('node:fs');
    fs.writeFileSync(join(tempData, 'images', 'stale.png'), pngBytes('STALE'));
    // Stamp a seriesId collection directly (simulating a leftover from a
    // prior universeless phase). No universe collection exists.
    const serColl = await mediaCollections.findOrCreateSeriesCollection({
      seriesId: s.id, seriesName: s.name,
    });
    await mediaCollections.addItem(serColl.id, { kind: 'image', ref: 'stale.png' });
    expect(await mediaCollections.findCollectionByUniverseId(u.id)).toBeNull();

    const exp = await exporter.exportSeries(s.id, bucket.id);
    const manifest = JSON.parse(fs.readFileSync(join(tempBucket, 'manifests', exp.filename), 'utf-8'));
    // No collection payload — the stale seriesId bucket was correctly ignored.
    expect(manifest.collection).toBeNull();
  });

it('series collection import re-routes to the universe collection when the local series is now universe-linked', async () => {
    // Peer's manifest was produced when the series was universeless (so it
    // carries `collection.seriesId`), but the local series has since been
    // linked to a universe. Importer must NOT mint a fresh seriesId-stamped
    // collection — that would leave a rename-locked stale per-series bucket
    // attached to a linked series, breaking the contract the exporter and
    // cover filer enforce. Re-route the payload into the universe collection.
    const bucket = await buckets.createBucket({ name: 'StaleSeriesPayload', path: tempBucket, mode: 'auto-merge' });
    const mediaCollections = await import('../mediaCollections.js');
    const universeBuilder = await import('../universeBuilder.js');
    const fs = await import('node:fs');

    // Sender side: universeless series + per-series collection with one cover.
    const s = await series.createSeries({ name: 'WillLink', logline: 'L' });
    fs.writeFileSync(join(tempData, 'images', 'stale-cover.png'), pngBytes('STALE'));
    const senderColl = await mediaCollections.findOrCreateSeriesCollection({
      seriesId: s.id, seriesName: s.name,
    });
    await mediaCollections.addItem(senderColl.id, { kind: 'image', ref: 'stale-cover.png' });
    const exp = await exporter.exportSeries(s.id, bucket.id);

    // Now (still on the sender — same env, simpler test setup) link the
    // series to a universe and drop the per-series collection. The "local"
    // state from the importer's perspective is: linked series, no per-series
    // collection. Recipient re-applies the manifest.
    const u = await universeBuilder.createUniverse({ name: 'NewCanon' });
    await series.updateSeries(s.id, { universeId: u.id });
    await mediaCollections.deleteCollection(senderColl.id);

    simulateRemoteSender(tempBucket, exp.filename);
    const r = await importer.processManifest(bucket.id, exp.filename);
    expect(r.processed).toBe(true);
    expect(r.outcome.collectionItemsAdded).toBe(1);

    // The cover landed in the UNIVERSE collection, not a new seriesId bucket.
    const universeColl = await mediaCollections.findCollectionByUniverseId(u.id);
    expect(universeColl).toBeTruthy();
    expect(universeColl.items.map((i) => i.ref)).toEqual(['stale-cover.png']);
    // No seriesId-stamped collection exists for the now-linked series.
    expect(await mediaCollections.findCollectionBySeriesId(s.id)).toBeNull();
  });

it('series collection import defers when the local series is missing', async () => {
    // Mirrors the universe-pending case: the manifest references a
    // seriesId we haven't imported locally. The cursor must stay
    // un-advanced so a later sync of the series unblocks the merge.
    const bucket = await buckets.createBucket({ name: 'DeferBucket', path: tempBucket, mode: 'auto-merge' });
    const mediaCollections = await import('../mediaCollections.js');
    const s = await series.createSeries({ name: 'Will Vanish' });
    const fs = await import('node:fs');
    fs.writeFileSync(join(tempData, 'images', 'late-cover.png'), pngBytes('LATE'));
    const collection = await mediaCollections.findOrCreateSeriesCollection({
      seriesId: s.id, seriesName: s.name,
    });
    await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'late-cover.png' });

    const exp = await exporter.exportSeries(s.id, bucket.id);
    // Delete the series locally so the importer sees an orphaned payload.
    await mediaCollections.deleteCollection(collection.id);
    await series.deleteSeries(s.id);
    // Also drop the series record from the bucket so insertSeriesWithId
    // doesn't restore it — this isolates the "collection waits on series"
    // case rather than "round-trip restores everything."
    fs.rmSync(join(tempBucket, 'records', 'series', `${s.id}.json`), { force: true });

    simulateRemoteSender(tempBucket, exp.filename);
    const r = await importer.processManifest(bucket.id, exp.filename);
    expect(r.pending).toBe(true);
    expect(r.outcome.pendingCollectionSeries).toBe(s.id);
  });

it('universe export ignores a same-named unlinked collection (universeId-only routing)', async () => {
    // Round-9 review caught that the exporter's old "fall back to name
    // match" path could pick up a post-deleteUniverse orphan and ship it
    // out under a new same-named universe. The runtime fallback is gone;
    // the upgrade path for genuinely-legacy installs is migration 021
    // (which runs at boot, before any exporter call). This test pins the
    // new contract.
    const bucket = await buckets.createBucket({ name: 'LegacyBucket', path: tempBucket, mode: 'auto-merge' });
    const universeBuilder = await import('../universeBuilder.js');
    const mediaCollections = await import('../mediaCollections.js');
    const u = await universeBuilder.createUniverse({ name: 'Post-Epoc' });
    const fs = await import('node:fs');
    fs.writeFileSync(join(tempData, 'images', 'legacy.png'), pngBytes('PNG'));

    // Unlinked collection with the conventional name — exporter must NOT
    // adopt this for the universe.
    const orphan = await mediaCollections.createCollection({
      name: `Universe: ${u.name}`,
      description: 'Legacy unlinked collection',
    });
    await mediaCollections.addItem(orphan.id, { kind: 'image', ref: 'legacy.png' });

    const exp = await exporter.exportUniverse(u.id, bucket.id);
    const manifest = JSON.parse(fs.readFileSync(join(tempBucket, 'manifests', exp.filename), 'utf-8'));
    // No collection payload in the manifest — the universe had no
    // universeId-linked collection.
    expect(manifest.collection).toBeFalsy();
  });

it('keeps universe manifests retryable while Drive assets are still syncing', async () => {
    const bucket = await buckets.createBucket({ name: 'SlowDriveBucket', path: tempBucket, mode: 'auto-merge' });
    const universeBuilder = await import('../universeBuilder.js');
    const mediaCollections = await import('../mediaCollections.js');
    const { readCursor, hasBeenProcessed } = await import('./manifest.js');
    const u = await universeBuilder.createUniverse({ name: 'Slow Sync Universe' });
    const fs = await import('node:fs');
    fs.writeFileSync(join(tempData, 'images', 'late.png'), pngBytes('LATEPNG'));

    const collection = await mediaCollections.findOrCreateCollectionByName({
      name: `Universe: ${u.name}`, description: 'Linked', universeId: u.id,
    });
    await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'fakeasset.png' });
    await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'late.png' });

    const exp = await exporter.exportUniverse(u.id, bucket.id);
    const lateHash = sha256Hex(pngBytes('LATEPNG'));
    fs.rmSync(join(tempBucket, 'assets', 'blobs', lateHash), { force: true });
    fs.rmSync(join(tempData, 'images', 'late.png'), { force: true });
    await mediaCollections.deleteCollection(collection.id);
    await universeBuilder.deleteUniverse(u.id);

    simulateRemoteSender(tempBucket, exp.filename);
    const first = await importer.processManifest(bucket.id, exp.filename);
    expect(first.pending).toBe(true);
    expect(first.outcome.pendingAssets).toEqual([{ kind: 'image', ref: 'late.png' }]);
    expect(first.outcome.collectionItemsAdded).toBe(1);
    expect(first.outcome.collectionItemsDeferred).toBe(1);

    let restoredCollection = (await mediaCollections.listCollections()).find((c) => c.universeId === u.id);
    expect(restoredCollection.items.map((i) => i.ref)).toEqual(['fakeasset.png']);
    let cursor = await readCursor(bucket.id);
    expect(hasBeenProcessed(cursor, exp.filename, exp.manifestId)).toBe(false);

    fs.writeFileSync(join(tempBucket, 'assets', 'blobs', lateHash), pngBytes('LATEPNG'));
    const retry = await importer.processBacklog(bucket.id);
    expect(retry.processed).toBe(1);

    restoredCollection = (await mediaCollections.listCollections()).find((c) => c.universeId === u.id);
    expect(restoredCollection.items.map((i) => i.ref).sort()).toEqual(['fakeasset.png', 'late.png']);
    expect(fs.existsSync(join(tempData, 'images', 'late.png'))).toBe(true);
    cursor = await readCursor(bucket.id);
    expect(hasBeenProcessed(cursor, exp.filename, exp.manifestId)).toBe(true);
  });

it('keeps universe manifests retryable while the record JSON itself is still syncing', async () => {
    const bucket = await buckets.createBucket({ name: 'SlowRecordBucket', path: tempBucket, mode: 'auto-merge' });
    const universeBuilder = await import('../universeBuilder.js');
    const { readCursor, hasBeenProcessed } = await import('./manifest.js');
    const u = await universeBuilder.createUniverse({ name: 'Late Record Universe' });

    const exp = await exporter.exportUniverse(u.id, bucket.id);
    simulateRemoteSender(tempBucket, exp.filename);
    // Simulate Drive delivering the manifest before the record JSON syncs.
    const fs = await import('node:fs');
    const recordPath = join(tempBucket, 'records', 'universes', `${u.id}.json`);
    const recordSnapshot = fs.readFileSync(recordPath);
    fs.rmSync(recordPath, { force: true });
    await universeBuilder.deleteUniverse(u.id);

    const first = await importer.processManifest(bucket.id, exp.filename);
    expect(first.pending).toBe(true);
    expect(first.outcome.pendingRecords).toEqual([u.id]);
    let cursor = await readCursor(bucket.id);
    expect(hasBeenProcessed(cursor, exp.filename, exp.manifestId)).toBe(false);
    await expect(universeBuilder.getUniverse(u.id)).rejects.toThrow();

    // Record JSON finally syncs — retry should insert + mark processed.
    fs.writeFileSync(recordPath, recordSnapshot);
    const retry = await importer.processBacklog(bucket.id);
    expect(retry.processed).toBe(1);
    const restored = await universeBuilder.getUniverse(u.id);
    expect(restored.name).toBe('Late Record Universe');
    cursor = await readCursor(bucket.id);
    expect(hasBeenProcessed(cursor, exp.filename, exp.manifestId)).toBe(true);
  });

for (const withCollection of [false, true]) {
    it(`keeps a manifest retryable when a record insert fails ${withCollection ? 'with' : 'without'} a bundled collection`, async () => {
      // A non-duplicate insert failure (disk error, transient fs error) must NOT
      // advance the cursor — otherwise the manifest is marked processed and the
      // record is silently dropped. It must stay pending and retry.
      const bucket = await buckets.createBucket({ name: 'InsertFailBucket', path: tempBucket, mode: 'auto-merge' });
      const universeBuilder = await import('../universeBuilder.js');
      const { readCursor, hasBeenProcessed } = await import('./manifest.js');
      const u = await universeBuilder.createUniverse({ name: 'Fails To Insert Once' });

      const mediaCollections = await import('../mediaCollections.js');
      if (withCollection) {
        const collection = await mediaCollections.findOrCreateUniverseCollection({ universeId: u.id, universeName: u.name });
        await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'fakeasset.png' });
      }
      const exp = await exporter.exportUniverse(u.id, bucket.id);
      simulateRemoteSender(tempBucket, exp.filename);
      await universeBuilder.deleteUniverse(u.id);

      // Force the first insert to throw a non-duplicate error (not a *_DUPLICATE).
      const spy = vi.spyOn(universeBuilder, 'insertUniverseWithId')
        .mockRejectedValueOnce(new Error('simulated transient disk failure'));

      try {
        const first = await importer.processManifest(bucket.id, exp.filename);
        expect(first.pending).toBe(true);
        expect(first.outcome.pendingRecordImportFailures).toEqual([`universe:${u.id}`]);
        expect(hasBeenProcessed(await readCursor(bucket.id), exp.filename, exp.manifestId)).toBe(false);
        await expect(universeBuilder.getUniverse(u.id)).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }

      // Insert succeeds on retry → manifest finally marked processed.
      const retry = await importer.processBacklog(bucket.id);
      expect(retry.processed).toBe(1);
      const restored = await universeBuilder.getUniverse(u.id);
      expect(restored.name).toBe('Fails To Insert Once');
      expect(hasBeenProcessed(await readCursor(bucket.id), exp.filename, exp.manifestId)).toBe(true);
      if (withCollection) {
        const collection = await mediaCollections.findCollectionByUniverseId(u.id);
        expect(collection.items).toMatchObject([{ kind: 'image', ref: 'fakeasset.png' }]);
      }
    });
  }

it('keeps series manifests retryable while issue record files are still syncing', async () => {
    const bucket = await buckets.createBucket({ name: 'SlowIssueSync', path: tempBucket, mode: 'auto-merge' });
    const { readCursor, hasBeenProcessed } = await import('./manifest.js');

    const s = await series.createSeries({ name: 'Drifts a Bit Late' });
    const issA = await issues.createIssue({ seriesId: s.id, title: 'Arrives on Time' });
    const issB = await issues.createIssue({ seriesId: s.id, title: 'Arrives Later' });

    const exp = await exporter.exportSeries(s.id, bucket.id);
    expect(exp.recordCount).toBe(3); // series + 2 issues

    // Simulate Drive having synced the manifest + series + issA but not yet issB.
    const fs = await import('node:fs');
    const issBPath = join(tempBucket, 'records', 'issues', `${issB.id}.json`);
    expect(fs.existsSync(issBPath)).toBe(true);
    fs.rmSync(issBPath, { force: true });

    // Drop local copies so the importer has to insert from the bucket.
    await issues.deleteIssue(issA.id);
    await issues.deleteIssue(issB.id);
    await series.deleteSeries(s.id);

    simulateRemoteSender(tempBucket, exp.filename);
    const first = await importer.processManifest(bucket.id, exp.filename);
    expect(first.pending).toBe(true);
    expect(first.outcome.pendingRecords).toEqual([issB.id]);
    expect(first.outcome.pendingAssets).toBeUndefined();

    // The records that DID arrive should be applied — the late one stays absent.
    const restoredA = await issues.getIssue(issA.id);
    expect(restoredA.title).toBe('Arrives on Time');
    await expect(issues.getIssue(issB.id)).rejects.toMatchObject({ code: 'PIPELINE_ISSUE_NOT_FOUND' });

    let cursor = await readCursor(bucket.id);
    expect(hasBeenProcessed(cursor, exp.filename, exp.manifestId)).toBe(false);

    // Late-arriving record file → backlog retry completes the import.
    fs.writeFileSync(issBPath, JSON.stringify({
      id: issB.id, seriesId: s.id, title: 'Arrives Later', number: 2,
      status: 'draft', stages: {},
      createdAt: issB.createdAt, updatedAt: issB.updatedAt,
    }));

    const retry = await importer.processBacklog(bucket.id);
    expect(retry.processed).toBe(1);

    const restoredB = await issues.getIssue(issB.id);
    expect(restoredB.title).toBe('Arrives Later');
    cursor = await readCursor(bucket.id);
    expect(hasBeenProcessed(cursor, exp.filename, exp.manifestId)).toBe(true);
  });

it('createIssue emits recordUpdated so series subscriptions re-export', async () => {
    const { recordEvents } = await import('./recordEvents.js');
    const s = await series.createSeries({ name: 'Emits On Create' });
    const events = [];
    const onUpdated = (p) => events.push(p);
    recordEvents.on('updated', onUpdated);
    try {
      const iss = await issues.createIssue({ seriesId: s.id, title: 'First Issue' });
      expect(events).toContainEqual({ recordKind: 'series', recordId: s.id });
      expect(iss.seriesId).toBe(s.id);
    } finally {
      recordEvents.off('updated', onUpdated);
    }
  });

it('subscription round-trip: subscribe → mutate → re-export onto same filename → unsubscribe → unshared event', async () => {
    const { subscribe, unsubscribe, subscriptionFilename, __resetForTests } = await import('./subscriptions.js');
    const { sharingEvents } = await import('./importer.js');
    __resetForTests();
    const bucket = await buckets.createBucket({ name: 'SubBucket', path: tempBucket, mode: 'auto-merge' });
    const universeBuilder = await import('../universeBuilder.js');
    const u = await universeBuilder.createUniverse({ name: 'Sub Universe' });

    // Subscribe — first export writes a deterministic-named file.
    const sub = await subscribe({ bucketId: bucket.id, recordKind: 'universe', recordId: u.id });
    const filename = subscriptionFilename({ ...sub, senderInstanceId: 'test-instance-id' });
    const filePath = join(tempBucket, 'manifests', filename);
    const fs = await import('node:fs');
    expect(fs.existsSync(filePath)).toBe(true);
    const first = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    expect(first.subscription).toMatchObject({ recordKind: 'universe', recordId: u.id });
    const firstManifestId = first.id;

    // Mutate the universe — emit fires recordEvents which schedules a re-export.
    // For the test, bypass the 3s debounce by calling subscribe again (idempotent).
    await universeBuilder.updateUniverse(u.id, { starterPrompt: 'updated prompt' });
    await subscribe({ bucketId: bucket.id, recordKind: 'universe', recordId: u.id }); // forces immediate re-export
    const second = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    expect(second.id).not.toBe(firstManifestId);
    // Importer's cursor logic dedups by manifest id, so a re-import of the
    // updated file is recognized as new content.
    const r1 = await importer.processManifest(bucket.id, filename);
    expect(r1.processed || r1.skipped).toBeTruthy();

    // Unsubscribe — deletes the file. Watcher's `unlink` calls handleUnshare
    // (here we invoke it directly since the watcher is not running in tests).
    const events = [];
    const onUnshared = (p) => events.push(p);
    sharingEvents.on('unshared', onUnshared);

    await unsubscribe(sub.id);
    expect(fs.existsSync(filePath)).toBe(false);

    await importer.handleUnshare(bucket.id, filename);
    sharingEvents.off('unshared', onUnshared);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ bucketId: bucket.id, manifestFilename: filename });

    // Local imported universe should NOT have been removed — unshare doesn't
    // reverse the import on the recipient. The universe still exists locally.
    const stillThere = await universeBuilder.getUniverse(u.id);
    expect(stillThere.id).toBe(u.id);
  });
});
