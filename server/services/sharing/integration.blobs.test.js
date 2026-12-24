import { describe, it as vitestIt, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy, mockNoPeerSync, mockNoPeers, mockTestIdentity, ownTestBodies } from '../../lib/mockPathsDataRoot.js';
import { pngBytes, tempBuckets } from './integration.testFixtures.js';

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

const importer = await import('./importer.js');

const series = await import('../pipeline/series.js');

const universeSvc = await import('../universeBuilder.js');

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

it('migrates legacy series canon arrays into the linked universe on import (pre-B.4 peer)', async () => {
    const bucket = await buckets.createBucket({ name: 'LegacyCanonBucket', path: tempBucket, mode: 'auto-merge' });
    const _fs = await import('node:fs');

    // Local target universe — the migration writes incoming canon here.
    const uni = await universeSvc.createUniverse({ name: 'Pre-B.4 Universe' });
    expect((uni.characters || []).length).toBe(0);
    expect((uni.places || []).length).toBe(0);
    expect((uni.objects || []).length).toBe(0);

    // Hand-write a pre-B.4 series record carrying the legacy canon arrays.
    // `sanitizeSeries` would normally strip these on insert; the importer's
    // pre-pass must fold them into the universe first.
    const seriesId = 'ser-pre-b4-test';
    const legacySeries = {
      id: seriesId,
      name: 'Pre-B.4 Series',
      logline: 'Test',
      premise: 'Test premise',
      universeId: uni.id,
      characters: [{ name: 'Echo', physicalDescription: 'tall' }],
      // Pre-022 wire name — the helper coalesces this onto `places`.
      settings: [{ name: 'The Foundry', slugline: 'INT. FOUNDRY - NIGHT' }],
      objects: [{ name: 'Brass Key', description: 'opens the gate' }],
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
    };
    mkdirSync(join(tempBucket, 'records', 'series'), { recursive: true });
    writeFileSync(
      join(tempBucket, 'records', 'series', `${seriesId}.json`),
      JSON.stringify(legacySeries),
    );

    const manifest = {
      id: 'mfst-pre-b4',
      schemaVersion: 1,
      sharingSchemaVersion: 1,
      producedByVersion: '1.0.0',
      createdAt: new Date().toISOString(),
      kind: 'series',
      senderInstanceId: 'pre-b4-peer',
      source: 'Pre B.4 Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [seriesId],
      assetRefs: [],
      note: null,
    };
    const filename = `2026-05-01T00-00-00-000Z-pre-b4-peer-${manifest.id}.json`;
    writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(manifest));

    const result = await importer.processManifest(bucket.id, filename);
    expect(result.processed).toBe(true);
    expect(result.outcome.applied).toBeGreaterThan(0);

    // Series imported under the preserved id, with legacy canon stripped.
    const restored = await series.getSeries(seriesId);
    expect(restored.id).toBe(seriesId);
    expect(restored.universeId).toBe(uni.id);
    expect(restored.characters).toBeUndefined();
    expect(restored.settings).toBeUndefined();
    expect(restored.places).toBeUndefined();
    expect(restored.objects).toBeUndefined();

    // Universe gained the canon entries with SERIES_EXTRACT provenance.
    const merged = await universeSvc.getUniverse(uni.id);
    expect(merged.characters.map((c) => c.name)).toContain('Echo');
    expect(merged.places.map((p) => p.name)).toContain('The Foundry');
    expect(merged.objects.map((o) => o.name)).toContain('Brass Key');
    // Provenance: live extract path tags series-driven canon as locked + sourceSeriesId.
    const echo = merged.characters.find((c) => c.name === 'Echo');
    expect(echo.locked).toBe(true);
    expect(echo.sourceSeriesId).toBe(seriesId);
    expect(echo.source).toBe('series-extract');
  });

it('creates an orphan universe and links the series when a pre-B.4 record has no universeId', async () => {
    const bucket = await buckets.createBucket({ name: 'OrphanCanonBucket', path: tempBucket, mode: 'auto-merge' });

    const seriesId = 'ser-orphan-test';
    const legacySeries = {
      id: seriesId,
      name: 'Orphan Series',
      logline: 'unlinked',
      premise: 'unlinked premise',
      // No universeId — pre-B universes-don't-exist era.
      characters: [{ name: 'Solo', physicalDescription: 'lone' }],
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
    };
    mkdirSync(join(tempBucket, 'records', 'series'), { recursive: true });
    writeFileSync(
      join(tempBucket, 'records', 'series', `${seriesId}.json`),
      JSON.stringify(legacySeries),
    );
    const manifest = {
      id: 'mfst-orphan',
      schemaVersion: 1,
      sharingSchemaVersion: 1,
      producedByVersion: '1.0.0',
      createdAt: new Date().toISOString(),
      kind: 'series',
      senderInstanceId: 'orphan-peer',
      source: 'Orphan Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [seriesId],
      assetRefs: [],
      note: null,
    };
    const filename = `2026-05-01T00-00-00-000Z-orphan-peer-${manifest.id}.json`;
    writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(manifest));

    const result = await importer.processManifest(bucket.id, filename);
    expect(result.processed).toBe(true);

    const restored = await series.getSeries(seriesId);
    expect(restored.universeId).toBeTruthy(); // freshly minted
    const orphanUni = await universeSvc.getUniverse(restored.universeId);
    expect(orphanUni.name).toMatch(/Orphan Series/);
    expect(orphanUni.characters.map((c) => c.name)).toContain('Solo');
  });

it('reuses an existing local series.universeId on retry — no duplicate auto-migrated universes', async () => {
    // When the same orphan-series manifest is processed twice (e.g. an
    // unrelated pending condition held the cursor back the first time),
    // the legacy-canon helper must reuse the persisted local universeId
    // instead of minting a fresh "<name> (auto-migrated)" universe each pass.
    const bucket = await buckets.createBucket({ name: 'OrphanIdempBucket', path: tempBucket, mode: 'auto-merge' });

    const seriesId = 'ser-orphan-idemp';
    const legacySeries = {
      id: seriesId,
      name: 'Orphan Idemp Series',
      logline: 'will be reimported',
      premise: 'idempotency test',
      characters: [{ name: 'Echo', physicalDescription: 'on retry' }],
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
    };
    mkdirSync(join(tempBucket, 'records', 'series'), { recursive: true });
    writeFileSync(
      join(tempBucket, 'records', 'series', `${seriesId}.json`),
      JSON.stringify(legacySeries),
    );
    const manifest = {
      id: 'mfst-orphan-idemp',
      schemaVersion: 1,
      sharingSchemaVersion: 1,
      producedByVersion: '1.0.0',
      createdAt: new Date().toISOString(),
      kind: 'series',
      senderInstanceId: 'orphan-idemp-peer',
      source: 'Orphan Idemp Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [seriesId],
      assetRefs: [],
      note: null,
    };
    const filename = `2026-05-01T00-00-00-000Z-orphan-idemp-peer-${manifest.id}.json`;
    writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(manifest));

    // First pass — creates the orphan universe + inserts the series.
    await importer.processManifest(bucket.id, filename);
    const restoredFirst = await series.getSeries(seriesId);
    const firstUniverseId = restoredFirst.universeId;
    expect(firstUniverseId).toBeTruthy();

    // Force a retry — simulate the cursor being un-advanced by forgetting the
    // manifest, then re-process. Without idempotency the helper would mint a
    // SECOND auto-migrated universe and `mergeOne` would no-op the series.
    const { forgetProcessed } = await import('./manifest.js');
    await forgetProcessed(bucket.id, filename);
    await importer.processManifest(bucket.id, filename);

    const restoredAfter = await series.getSeries(seriesId);
    expect(restoredAfter.universeId).toBe(firstUniverseId);
    const allUnis = await universeSvc.listUniverses();
    const autoMigrated = allUnis.filter((u) => /Orphan Idemp Series/.test(u.name));
    expect(autoMigrated).toHaveLength(1);
  });

it('promoteInboxItem keeps the inbox row when legacy canon needs a missing universe', async () => {
    // Without the gate in promoteInboxItem the user's "promote" click would
    // splice the inbox row even though the series merge skipped — same
    // silent-data-loss shape as the auto-merge path before this PR.
    const bucket = await buckets.createBucket({ name: 'InboxLegacyBucket', path: tempBucket, mode: 'inbox' });

    const missingUniverseId = 'uni-inbox-not-bundled';
    const seriesId = 'ser-inbox-legacy';
    const legacySeries = {
      id: seriesId,
      name: 'Inbox Legacy Series',
      logline: 'inbox-pending test',
      premise: 'links to a universe not in the bundle',
      universeId: missingUniverseId,
      characters: [{ name: 'Phantom', physicalDescription: 'inbox-pending' }],
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
    };
    mkdirSync(join(tempBucket, 'records', 'series'), { recursive: true });
    writeFileSync(
      join(tempBucket, 'records', 'series', `${seriesId}.json`),
      JSON.stringify(legacySeries),
    );
    const manifest = {
      id: 'mfst-inbox-legacy',
      schemaVersion: 1,
      sharingSchemaVersion: 1,
      producedByVersion: '1.0.0',
      createdAt: new Date().toISOString(),
      kind: 'series',
      senderInstanceId: 'inbox-legacy-peer',
      source: 'Inbox Legacy Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [seriesId],
      assetRefs: [],
      note: null,
    };
    const filename = `2026-05-01T00-00-00-000Z-inbox-legacy-peer-${manifest.id}.json`;
    writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(manifest));

    // First: queue as an inbox item (the bucket is inbox mode).
    const r1 = await importer.processManifest(bucket.id, filename);
    expect(r1.outcome.mode).toBe('inbox');
    expect((await importer.listInbox(bucket.id))).toHaveLength(1);

    // Promote — should throw because the linked universe is missing, AND the
    // inbox row must NOT be removed.
    let promoteErr = null;
    await importer.promoteInboxItem(bucket.id, manifest.id).catch((err) => { promoteErr = err; });
    expect(promoteErr).toBeTruthy();
    expect(promoteErr.code).toBe('SHARING_LEGACY_CANON_UNIVERSE_PENDING');
    expect(promoteErr.pendingLegacyCanonUniverses).toEqual([missingUniverseId]);
    expect((await importer.listInbox(bucket.id))).toHaveLength(1);
    const stillMissing = await series.getSeries(seriesId).catch(() => null);
    expect(stillMissing).toBeNull();
  });

it('leaves the manifest pending and retries when the missing universe later arrives', async () => {
    // Without this guard, the importer would fall through to insertSeriesWithId
    // and `sanitizeSeries` would silently drop the legacy canon arrays — the
    // exact bug this PR fixes. The bucket record stays untouched and the
    // cursor stays un-advanced so the watcher retries when the missing
    // universe later shows up.
    const { hasBeenProcessed, readCursor } = await import('./manifest.js');
    const bucket = await buckets.createBucket({ name: 'MissingUniBucket', path: tempBucket, mode: 'auto-merge' });

    const missingUniverseId = 'uni-not-yet-bundled-123';
    const seriesId = 'ser-missing-uni';
    const legacySeries = {
      id: seriesId,
      name: 'Missing-Uni Series',
      logline: 'orphaned link',
      premise: 'links to a universe not in the bundle',
      universeId: missingUniverseId,
      characters: [{ name: 'Ghost', physicalDescription: 'unseen' }],
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
    };
    mkdirSync(join(tempBucket, 'records', 'series'), { recursive: true });
    writeFileSync(
      join(tempBucket, 'records', 'series', `${seriesId}.json`),
      JSON.stringify(legacySeries),
    );
    const manifest = {
      id: 'mfst-missing-uni',
      schemaVersion: 1,
      sharingSchemaVersion: 1,
      producedByVersion: '1.0.0',
      createdAt: new Date().toISOString(),
      kind: 'series',
      senderInstanceId: 'missing-uni-peer',
      source: 'Missing Uni Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [seriesId],
      assetRefs: [],
      note: null,
    };
    const filename = `2026-05-01T00-00-00-000Z-missing-uni-peer-${manifest.id}.json`;
    writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(manifest));

    // First pass: universe is missing → manifest must stay pending, cursor not advanced, series not written.
    const first = await importer.processManifest(bucket.id, filename);
    expect(first.processed).toBe(true);
    expect(first.pending).toBe(true);
    expect(first.outcome.pendingLegacyCanonUniverses).toEqual([missingUniverseId]);
    let cursor = await readCursor(bucket.id);
    expect(hasBeenProcessed(cursor, filename, manifest.id)).toBe(false);
    const stillMissing = await series.getSeries(seriesId).catch(() => null);
    expect(stillMissing).toBeNull();

    // Local universe lands (peer re-shares it via a different channel, or
    // the user creates one with the matching id).
    await universeSvc.insertUniverseWithId({
      id: missingUniverseId,
      name: 'Late-Arriving Universe',
      starterPrompt: '',
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
    });

    // Retry: now the migration lands canon on the universe, the series imports.
    const second = await importer.processManifest(bucket.id, filename);
    expect(second.processed).toBe(true);
    expect(second.pending).toBeFalsy();
    cursor = await readCursor(bucket.id);
    expect(hasBeenProcessed(cursor, filename, manifest.id)).toBe(true);
    const restored = await series.getSeries(seriesId);
    expect(restored.id).toBe(seriesId);
    expect(restored.universeId).toBe(missingUniverseId);
    const restoredUni = await universeSvc.getUniverse(missingUniverseId);
    expect(restoredUni.characters.map((c) => c.name)).toContain('Ghost');
  });

it('tombstoned collection universe: manifest advances cursor with collectionTombstonedUniverse (not pending forever)', async () => {
    // Regression: before the fix, getUniverse(id) on a tombstoned record threw
    // ERR_NOT_FOUND (same as absent), which resolved to null via .catch(()=>null),
    // returning { missingUniverse: true }. The manifest stayed pending indefinitely
    // because the universe IS on disk — just soft-deleted. The fix uses
    // includeDeleted:true to distinguish tombstoned from truly absent, and
    // advances the cursor immediately with a clear collectionTombstonedUniverse signal.
    const { hasBeenProcessed, readCursor } = await import('./manifest.js');
    const bucket = await buckets.createBucket({ name: 'TombstonedUniBucket', path: tempBucket, mode: 'auto-merge' });

    // Create a universe, then delete it — leaves a tombstone on disk.
    const uni = await universeSvc.createUniverse({ name: 'Deleted Universe' });
    await universeSvc.deleteUniverse(uni.id);
    // Confirm it's tombstoned (not truly absent).
    const tombstoned = await universeSvc.getUniverse(uni.id, { includeDeleted: true });
    expect(tombstoned.deleted).toBe(true);

    // Hand-write a collection-only manifest that references the tombstoned universe.
    mkdirSync(join(tempBucket, 'manifests'), { recursive: true });
    const collectionManifest = {
      id: 'mfst-tombstoned-uni-collection',
      schemaVersion: 1,
      sharingSchemaVersion: 1,
      producedByVersion: '1.0.0',
      createdAt: new Date().toISOString(),
      kind: 'universe',
      senderInstanceId: 'tombstone-peer',
      source: 'Tombstone Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [],
      assetRefs: [],
      collection: {
        universeId: uni.id,
        name: `Universe: Deleted Universe`,
        description: '',
        items: [
          { kind: 'image', ref: 'fakeasset.png' },
          { kind: 'image', ref: 'other.png' },
        ],
      },
      note: null,
    };
    const filename = `2026-05-01T00-00-00-000Z-tombstone-peer-${collectionManifest.id}.json`;
    writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(collectionManifest));

    const result = await importer.processManifest(bucket.id, filename);

    // Must be processed (cursor advanced), NOT stuck pending.
    expect(result.processed).toBe(true);
    expect(result.pending).toBeFalsy();
    // Outcome carries the distinct tombstoned sentinel, not missingUniverse.
    expect(result.outcome.collectionTombstonedUniverse).toBe(uni.id);
    // Cursor was advanced — a replay is a no-op (not re-attempted endlessly).
    const cursor = await readCursor(bucket.id);
    expect(hasBeenProcessed(cursor, filename, collectionManifest.id)).toBe(true);
  });

it('tombstoned collection universe via series link: manifest advances cursor (not pending)', async () => {
    // Same fix applied to the series→universe re-route path: when a local series
    // links to a tombstoned universe, the importer must NOT return missingSeries
    // (which would loop pending forever). It returns tombstonedUniverse and the
    // manifest cursor advances.
    const { hasBeenProcessed, readCursor } = await import('./manifest.js');
    const bucket = await buckets.createBucket({ name: 'TombstonedUniViaSeriesBucket', path: tempBucket, mode: 'auto-merge' });

    // Create universe + linked series, then tombstone the universe. Local
    // deleteUniverse is blocked while a live series references it (the
    // hierarchy invariant), but this orphan-link-to-tombstone state still
    // arises in production: a PEER deletes the universe (it had no series
    // there) and the delete-tombstone arrives via sync while we hold an
    // independently-created linked series. Reproduce that via the merge path.
    const uni = await universeSvc.createUniverse({ name: 'Gone Universe' });
    const s = await series.createSeries({ name: 'Linked Series', logline: 'x', universeId: uni.id });
    await universeSvc.mergeUniversesFromSync([
      { ...uni, deleted: true, deletedAt: new Date().toISOString(), updatedAt: new Date(Date.now() + 60_000).toISOString() },
    ]);

    // Hand-write a collection manifest referencing the series id (the exporter
    // normally resolves series→universe, but a legacy peer may emit seriesId).
    mkdirSync(join(tempBucket, 'manifests'), { recursive: true });
    const collectionManifest = {
      id: 'mfst-tombstoned-uni-via-series',
      schemaVersion: 1,
      sharingSchemaVersion: 1,
      producedByVersion: '1.0.0',
      createdAt: new Date().toISOString(),
      kind: 'series',
      senderInstanceId: 'tombstone-via-series-peer',
      source: 'Tombstone Via Series Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [],
      assetRefs: [],
      collection: {
        seriesId: s.id,
        name: `Series: Linked Series`,
        description: '',
        items: [{ kind: 'image', ref: 'fakeasset.png' }],
      },
      note: null,
    };
    const filename = `2026-05-01T00-00-00-000Z-tombstone-via-series-peer-${collectionManifest.id}.json`;
    writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(collectionManifest));

    const result = await importer.processManifest(bucket.id, filename);

    // Cursor must advance — no infinite pending loop.
    expect(result.processed).toBe(true);
    expect(result.pending).toBeFalsy();
    expect(result.outcome.collectionTombstonedUniverse).toBe(uni.id);
    const cursor = await readCursor(bucket.id);
    expect(hasBeenProcessed(cursor, filename, collectionManifest.id)).toBe(true);
  });

it('promoteInboxItem throws SHARING_UNIVERSE_TOMBSTONED when collection universe is deleted locally', async () => {
    const bucket = await buckets.createBucket({ name: 'TombstonedUniInboxBucket', path: tempBucket, mode: 'inbox' });

    // Create universe, export a collection manifest, then delete the universe.
    const uni = await universeSvc.createUniverse({ name: 'Soon Deleted Universe' });
    mkdirSync(join(tempBucket, 'manifests'), { recursive: true });
    mkdirSync(join(tempBucket, 'records'), { recursive: true });
    const collectionManifest = {
      id: 'mfst-tombstone-promote',
      schemaVersion: 1,
      sharingSchemaVersion: 1,
      producedByVersion: '1.0.0',
      createdAt: new Date().toISOString(),
      kind: 'universe',
      senderInstanceId: 'tombstone-inbox-peer',
      source: 'Tombstone Inbox Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [],
      assetRefs: [],
      collection: {
        universeId: uni.id,
        name: `Universe: Soon Deleted Universe`,
        description: '',
        items: [],
      },
      note: null,
    };
    const filename = `2026-05-01T00-00-00-000Z-tombstone-inbox-peer-${collectionManifest.id}.json`;
    writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(collectionManifest));

    // First import into inbox while universe is live.
    const result = await importer.processManifest(bucket.id, filename);
    expect(result.processed).toBe(true);
    expect(result.outcome.queued).toBe(true);

    // Now delete the universe locally (soft-delete / tombstone).
    await universeSvc.deleteUniverse(uni.id);

    // Attempt to promote — must throw with the distinct tombstoned code.
    const promoteErr = await importer.promoteInboxItem(bucket.id, collectionManifest.id).catch((e) => e);
    expect(promoteErr).toBeInstanceOf(Error);
    expect(promoteErr.code).toBe('SHARING_UNIVERSE_TOMBSTONED');
    expect(promoteErr.collectionTombstonedUniverse).toBe(uni.id);
    // Inbox item must NOT be consumed — user can retry after restoring the universe.
    const inbox = await importer.listInbox(bucket.id);
    expect(inbox.some((it) => it.manifestId === collectionManifest.id)).toBe(true);
  });

it('refuses a manifest with a sharingSchemaVersion newer than local + emits incompatible event', async () => {
    const { SHARING_SCHEMA_VERSION } = await import('./version.js');
    const { sharingEvents } = await import('./importer.js');
    const bucket = await buckets.createBucket({ name: 'Compat', path: tempBucket, mode: 'auto-merge' });

    // Hand-craft a future-version manifest directly into the bucket.
    const manifestsDir = join(tempBucket, 'manifests');
    const futureManifest = {
      id: 'mfst-future',
      schemaVersion: SHARING_SCHEMA_VERSION + 1,
      sharingSchemaVersion: SHARING_SCHEMA_VERSION + 1,
      producedByVersion: '9.99.0',
      createdAt: new Date().toISOString(),
      kind: 'series',
      senderInstanceId: 'peer-on-newer',
      source: 'Future Peer',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: [],
      assetRefs: [],
      note: null,
    };
    const filename = `2099-01-01T00-00-00-000Z-future-peer-${futureManifest.id}.json`;
    writeFileSync(join(manifestsDir, filename), JSON.stringify(futureManifest));

    const events = [];
    const onIncompat = (p) => events.push(p);
    sharingEvents.on('incompatible-manifest', onIncompat);

    const result = await importer.processManifest(bucket.id, filename);
    sharingEvents.off('incompatible-manifest', onIncompat);

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('incompatible-version');
    expect(result.remoteVersion).toBe(SHARING_SCHEMA_VERSION + 1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      bucketId: bucket.id,
      remoteVersion: SHARING_SCHEMA_VERSION + 1,
      localVersion: SHARING_SCHEMA_VERSION,
      source: 'Future Peer',
      producedByVersion: '9.99.0',
    });

    // A second process is dedup'd via the cursor's refusal record (prevents the
    // watcher replay loop) without re-announcing — and without marking it
    // processed, so an upgraded install can still import it.
    const replay = await importer.processManifest(bucket.id, filename);
    expect(replay.skipped).toBe(true);
    expect(replay.reason).toBe('already-refused');
    expect(events).toHaveLength(1);
    const { readCursor, hasBeenProcessed } = await import('./manifest.js');
    expect(hasBeenProcessed(await readCursor(bucket.id), filename, futureManifest.id)).toBe(false);
  });

it('annotation manifest round-trip: peer record merges into local annotations without touching pipeline records', async () => {
    const { sharingEvents } = await import('./importer.js');
    const { SHARING_SCHEMA_VERSION } = await import('./version.js');
    const mediaAnnotations = await import('../mediaAnnotations.js');
    const bucket = await buckets.createBucket({ name: 'AnnotationsBucket', path: tempBucket, mode: 'auto-merge' });

    // Stage a bucket asset so peer annotations have a corresponding key.
    mkdirSync(join(tempBucket, 'assets', 'images'), { recursive: true });
    writeFileSync(join(tempBucket, 'assets', 'images', 'fakeasset.png'), pngBytes('PNGSTUB'));

    // Hand-write a peer's annotation record + manifest. Bypasses the exporter
    // (which would stamp the LOCAL instance id and short-circuit as
    // self-authored on import). simulateRemoteSender is conceptually the same
    // trick the other tests use.
    const recordDir = join(tempBucket, 'records', 'media-annotations');
    mkdirSync(recordDir, { recursive: true });
    const peerRecord = {
      id: 'peer-on-other-machine',
      instanceId: 'peer-on-other-machine',
      authorName: 'Sam',
      updatedAt: '2099-01-01T00:00:00.000Z',
      annotations: {
        'image:fakeasset.png': { starred: true, note: 'great shot', updatedAt: '2099-01-01T00:00:00.000Z' },
      },
    };
    writeFileSync(join(recordDir, 'peer-on-other-machine.json'), JSON.stringify(peerRecord));

    const peerManifest = {
      id: 'mfst-annotations-peer',
      schemaVersion: SHARING_SCHEMA_VERSION,
      sharingSchemaVersion: SHARING_SCHEMA_VERSION,
      producedByVersion: '1.0.0',
      createdAt: '2099-01-01T00:00:00.000Z',
      kind: 'media-annotations',
      senderInstanceId: 'peer-on-other-machine',
      source: 'Sam',
      sourceBio: null,
      bucketId: bucket.id,
      bucketName: bucket.name,
      recordIds: ['peer-on-other-machine'],
      assetRefs: [],
      note: null,
    };
    const filename = `annotations-peer-on-other-machine.json`;
    mkdirSync(join(tempBucket, 'manifests'), { recursive: true });
    writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(peerManifest));

    const events = [];
    const onUpdate = (p) => events.push(p);
    sharingEvents.on('annotation-updated', onUpdate);

    const result = await importer.processManifest(bucket.id, filename);
    sharingEvents.off('annotation-updated', onUpdate);

    expect(result.processed).toBe(true);
    expect(result.outcome.applied).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0].key).toBe('image:fakeasset.png');
    expect(events[0].entry.others[0]).toMatchObject({ authorName: 'Sam', starred: true, note: 'great shot' });

    // The peer record lives under their instanceId in local annotations; our
    // own author entry (would-be empty in a fresh fixture) is untouched.
    const local = await mediaAnnotations.listAnnotations();
    expect(local['image:fakeasset.png'].own).toBeNull();
    expect(local['image:fakeasset.png'].others[0]).toMatchObject({ authorName: 'Sam', starred: true, note: 'great shot' });

    // Cursor was advanced — replay is a no-op.
    const replay = await importer.processManifest(bucket.id, filename);
    expect(replay.skipped).toBe(true);
    expect(replay.reason).toBe('already-processed');
  });
});
