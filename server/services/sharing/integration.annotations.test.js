import { describe, it as vitestIt, expect, beforeEach, afterEach, afterAll, onTestFinished, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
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
const mediaQueue = vi.hoisted(() => ({ actual: null, job: null }));

vi.mock('../mediaJobQueue/index.js', () => ({
  getJob: () => mediaQueue.job,
  importArchivedJobs: (...args) => mediaQueue.actual.importArchivedJobs(...args),
}));

const buckets = await import('./buckets.js');

const exporter = await import('./exporter.js');

const importer = await import('./importer.js');

const { writeManifest } = await import('./manifest.js');

const { exportAnnotationsToBucket } = await import('./annotationsSync.js');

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

it('keeps an index of sourcePath:mtime:size:no-location-2 → hash on this computer and invalidates on mtime change', async () => {
    const bucket = await buckets.createBucket({ name: 'CacheBucket', path: tempBucket, mode: 'auto-merge' });
    const sourcePath = join(tempData, 'images', 'fakeasset.png'); // seeded as pngBytes('PNGSTUB') in beforeEach

    // Single-asset export — exportMedia falls through to copyAssetIfPresent (getJob is mocked → null).
    await exporter.exportMedia([{ kind: 'image', ref: 'fakeasset.png' }], bucket.id);

    const indexPath = join(tempData, 'sharing', 'asset-index', `${bucket.id}.json`);
    expect(existsSync(indexPath)).toBe(true);

    const initialStat = statSync(sourcePath);
    const initialKey = `${sourcePath}:${initialStat.mtimeMs}:${initialStat.size}:no-location-2`;
    const initialHash = sha256Hex(pngBytes('PNGSTUB'));
    const idx1 = JSON.parse(readFileSync(indexPath, 'utf-8'));
    expect(idx1[initialKey]).toBe(initialHash);

    // Re-export unchanged file → cache hit → no new keys → index file not rewritten.
    // Assert the index file's mtime is unchanged (dirty-flag short-circuits the write).
    const indexMtimeBefore = statSync(indexPath).mtimeMs;
    await new Promise((r) => setTimeout(r, 5));
    await exporter.exportMedia([{ kind: 'image', ref: 'fakeasset.png' }], bucket.id);
    expect(statSync(indexPath).mtimeMs).toBe(indexMtimeBefore);

    // Bumping mtime alone (same bytes, same size) creates a new cache key — old entry stays,
    // new entry covers the post-touch stat. The hash is unchanged because the bytes are the same.
    const future = new Date(initialStat.mtimeMs + 60_000);
    utimesSync(sourcePath, future, future);
    await exporter.exportMedia([{ kind: 'image', ref: 'fakeasset.png' }], bucket.id);
    const touchedStat = statSync(sourcePath);
    const touchedKey = `${sourcePath}:${touchedStat.mtimeMs}:${touchedStat.size}:no-location-2`;
    expect(touchedKey).not.toBe(initialKey);
    const idx2 = JSON.parse(readFileSync(indexPath, 'utf-8'));
    expect(idx2[touchedKey]).toBe(initialHash);

    // Mutating content invalidates and records a fresh hash.
    writeFileSync(sourcePath, pngBytes('PNGSTUB-v2'));
    await exporter.exportMedia([{ kind: 'image', ref: 'fakeasset.png' }], bucket.id);
    const mutatedStat = statSync(sourcePath);
    const mutatedKey = `${sourcePath}:${mutatedStat.mtimeMs}:${mutatedStat.size}:no-location-2`;
    const idx3 = JSON.parse(readFileSync(indexPath, 'utf-8'));
    expect(idx3[mutatedKey]).toBe(sha256Hex(pngBytes('PNGSTUB-v2')));
    // Mutated bytes also land in the bucket under the new hash (content-addressed).
    expect(existsSync(join(tempBucket, 'assets', 'blobs', sha256Hex(pngBytes('PNGSTUB-v2'))))).toBe(true);
  });

it('parallel exports against the same bucket merge cache entries instead of clobbering (exportByKind fanout)', async () => {
    const bucket = await buckets.createBucket({ name: 'MergeBucket', path: tempBucket, mode: 'auto-merge' });
    // Two distinct assets, both seeded with distinct bytes so they hash differently.
    writeFileSync(join(tempData, 'images', 'parallelA.png'), pngBytes('PARALLEL_A'));
    writeFileSync(join(tempData, 'images', 'parallelB.png'), pngBytes('PARALLEL_B'));
    // Two singleton media exports run in parallel — each loads its own cache view,
    // each saves with merge-on-save. Both new keys must survive in the persisted index.
    await Promise.all([
      exporter.exportMedia([{ kind: 'image', ref: 'parallelA.png' }], bucket.id),
      exporter.exportMedia([{ kind: 'image', ref: 'parallelB.png' }], bucket.id),
    ]);
    const indexPath = join(tempData, 'sharing', 'asset-index', `${bucket.id}.json`);
    const idx = JSON.parse(readFileSync(indexPath, 'utf-8'));
    const statA = statSync(join(tempData, 'images', 'parallelA.png'));
    const statB = statSync(join(tempData, 'images', 'parallelB.png'));
    const keyA = `${join(tempData, 'images', 'parallelA.png')}:${statA.mtimeMs}:${statA.size}:no-location-2`;
    const keyB = `${join(tempData, 'images', 'parallelB.png')}:${statB.mtimeMs}:${statB.size}:no-location-2`;
    expect(idx[keyA]).toBe(sha256Hex(pngBytes('PARALLEL_A')));
    expect(idx[keyB]).toBe(sha256Hex(pngBytes('PARALLEL_B')));
  });

it('retries an asset-index write after a transient failure instead of poisoning later exports', async () => {
    const bucket = await buckets.createBucket({ name: 'RetryBucket', path: tempBucket, mode: 'auto-merge' });
    const sourceA = join(tempData, 'images', 'retryA.png');
    const sourceB = join(tempData, 'images', 'retryB.png');
    writeFileSync(sourceA, pngBytes('RETRY_A'));
    writeFileSync(sourceB, pngBytes('RETRY_B'));
    const indexPath = join(tempData, 'sharing', 'asset-index', `${bucket.id}.json`);
    let rejectFirstIndexWrite = true;
    fileUtilsMock.atomicWrite.mockImplementation(async (...args) => {
      if (String(args[0]) === indexPath && rejectFirstIndexWrite) {
        rejectFirstIndexWrite = false;
        throw new Error('transient asset-index failure');
      }
      return fileUtilsMock.realAtomicWrite(...args);
    });

    await expect(exporter.exportMedia([{ kind: 'image', ref: 'retryA.png' }], bucket.id))
      .rejects.toThrow('transient asset-index failure');
    await expect(exporter.exportMedia([{ kind: 'image', ref: 'retryB.png' }], bucket.id))
      .resolves.toMatchObject({ assetCount: 1 });

    const index = JSON.parse(readFileSync(indexPath, 'utf-8'));
    const statB = statSync(sourceB);
    const keyB = `${sourceB}:${statB.mtimeMs}:${statB.size}:no-location-2`;
    expect(index[keyB]).toBe(sha256Hex(pngBytes('RETRY_B')));
    expect(fileUtilsMock.atomicWrite.mock.calls.filter(([path]) => String(path) === indexPath)).toHaveLength(2);
  });

it('leaves no local path in a bucket, also not one that an earlier version wrote there', async () => {
    const bucket = await buckets.createBucket({ name: 'PathBucket', path: tempBucket, mode: 'auto-merge' });
    const source = join(tempData, 'images', 'fakeasset.png'), lora = join(tempData, 'loras', 'style.safetensors');
    const session = join(homedir(), 'sessions', 'run.jsonl'), log = `Loaded ${lora}, then "${session.replaceAll('/', '\\\\')}".`;
    writeFileSync(join(tempData, 'images', 'fakeasset.metadata.json'), JSON.stringify({ prompt: 'a red kite', loraPaths: [lora], recoveredFrom: { sessionLog: session } }));
    mediaQueue.job = {
      id: 'fakeasset', kind: 'image', status: 'completed', params: { prompt: log, pythonPath: join(homedir(), 'venv', 'bin', 'python') },
      result: { filename: 'fakeasset.png', path: '/data/images/fakeasset.png' },
    };
    onTestFinished(() => { mediaQueue.job = null; });
    const share = () => exporter.exportMedia([{ kind: 'image', ref: 'fakeasset.png' }], bucket.id);
    await share();
    const hash = sha256Hex(pngBytes('PNGSTUB')), blob = join(tempBucket, 'assets', 'blobs', hash);
    const old = join(tempBucket, 'assets', 'blobs', '.index.json'), local = join(tempData, 'sharing', 'asset-index', `${bucket.id}.json`);

    // As an earlier version left it: the index in the bucket, with a line of another computer, and paths in the sidecar.
    const { mtimeMs, size } = statSync(source), foreign = { '/somewhere/else/data/images/theirs.png:1:2': 'f'.repeat(64) };
    rmSync(local);
    writeFileSync(old, JSON.stringify({ [`${source}:${mtimeMs}:${size}:no-location-2`]: hash, ...foreign }));
    writeFileSync(`${blob}.metadata.json`, JSON.stringify({ prompt: 'a red kite', loraPaths: [lora] }));
    const copied = statSync(blob).mtimeMs;
    await share();
    expect(JSON.parse(readFileSync(old, 'utf-8'))).toEqual(foreign);
    writeFileSync(old, readFileSync(local));
    await share();
    expect(existsSync(old)).toBe(false);
    expect(statSync(blob).mtimeMs).toBe(copied);

    // The text around a share: a collection's description in the manifest, and a note on the picture.
    await writeManifest(tempBucket, { id: 'with-collection', createdAt: '2026-12-01T10:00:00.000Z', senderInstanceId: 'test-instance-id', collection: { description: log } });
    await exportAnnotationsToBucket(bucket, { 'image:fakeasset.png': { starred: true, note: log, updatedAt: '2026-12-01T10:00:00.000Z' } }, 'test-instance-id');
    expect(existsSync(join(tempBucket, 'records', 'media-annotations', 'test-instance-id.json'))).toBe(true);

    const files = readdirSync(tempBucket, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(files.length).toBeGreaterThan(4);
    for (const { parentPath, name } of files) {
      const text = readFileSync(join(parentPath, name), 'latin1').replace(/[\\/]+/g, '/');
      for (const folder of [tempData, homedir()]) expect(text.includes(folder.replace(/[\\/]+/g, '/')), name).toBe(false);
    }
    expect(JSON.parse(readFileSync(`${blob}.metadata.json`, 'utf-8'))).toEqual({ prompt: 'a red kite', loraPaths: ['style.safetensors'] });
    const { params, result } = JSON.parse(readFileSync(join(tempBucket, 'records', 'media', 'fakeasset.json'), 'utf-8'));
    expect(params).toEqual({ prompt: 'Loaded style.safetensors, then "run.jsonl".' });
    expect(result.path).toBe('/data/images/fakeasset.png');
  });

// ---------------------------------------------------------------------------
  // SCHEMA-VERSION GATING — share-bucket transport
  // ---------------------------------------------------------------------------
  describe('portos-schema-ahead manifest gate', () => {
    it('manifest is stamped with the sender\'s PORTOS_SCHEMA_VERSIONS', async () => {
      const bucket = await buckets.createBucket({ name: 'GateBucket', path: tempBucket, mode: 'inbox' });
      const s = await series.createSeries({ name: 'Stamp Test', logline: 'x' });
      const exp = await exporter.exportSeries(s.id, bucket.id);
      const manifest = JSON.parse(readFileSync(join(tempBucket, 'manifests', exp.filename), 'utf-8'));
      expect(manifest.portosSchemaVersions).toBeDefined();
      expect(manifest.portosSchemaVersions.universes).toBe(22);
    });

    it('preserves character production packages when an older peer wins universe LWW', async () => {
      const bucket = await buckets.createBucket({ name: 'LegacyUniverseBucket', path: tempBucket, mode: 'auto-merge' });
      const u = await universeSvc.createUniverse({
        name: 'Legacy Compatible Universe',
        characters: [{
          id: 'char-voice',
          name: 'Aster',
          imageRefs: ['fakeasset.png'],
          voiceCanon: { version: 1, description: 'measured alto', approved: true },
          identityPack: { assets: [{ role: 'neutral', imageRef: 'fakeasset.png', approved: true }] },
        }],
      });
      const exp = await exporter.exportUniverse(u.id, bucket.id);
      const recordPath = join(tempBucket, 'records', 'universes', `${u.id}.json`);
      const remote = JSON.parse(readFileSync(recordPath, 'utf-8'));
      remote.name = 'Older Peer Rename';
      remote.updatedAt = new Date(Date.now() + 60_000).toISOString();
      remote.characters = remote.characters.map(({ voiceCanon, identityPack, ...character }) => character);
      writeFileSync(recordPath, JSON.stringify(remote, null, 2));

      const manifestPath = join(tempBucket, 'manifests', exp.filename);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      manifest.portosSchemaVersions.universes = 9;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      simulateRemoteSender(tempBucket, exp.filename);

      const result = await importer.processManifest(bucket.id, exp.filename);
      expect(result.processed).toBe(true);
      const merged = await universeSvc.getUniverse(u.id);
      expect(merged.name).toBe('Older Peer Rename');
      expect(merged.characters[0].voiceCanon).toMatchObject({ description: 'measured alto', approved: true });
      expect(merged.characters[0].identityPack.assets).toEqual([
        { role: 'neutral', imageRef: 'fakeasset.png', approved: true },
      ]);
    });

    it('importer rejects a manifest when the sender is AHEAD on a category the manifest CARRIES', async () => {
      const bucket = await buckets.createBucket({ name: 'AheadBucket', path: tempBucket, mode: 'auto-merge' });
      const s = await series.createSeries({ name: 'Future', logline: 'x' });
      const exp = await exporter.exportSeries(s.id, bucket.id);
      // Stamp a future schema for pipelineSeries — the category this series
      // manifest actually carries — simulating a manifest exported by a NEWER
      // PortOS instance landing in an OLDER instance's bucket.
      const manifestPath = join(tempBucket, 'manifests', exp.filename);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      manifest.portosSchemaVersions = { universes: 6, pipelineSeries: 99, pipelineIssues: 1, mediaCollections: 1 };
      manifest.producedByVersion = '99.0.0';
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      // Delete the local series so the auto-merge would normally re-create it.
      await series.deleteSeries(s.id);
      simulateRemoteSender(tempBucket, exp.filename);
      const result = await importer.processManifest(bucket.id, exp.filename);
      expect(result.skipped).toBe(true);
      expect(result.reason).toBe('portos-schema-ahead');
      // Receiver version read from the live registry — this test is about the
      // per-category GATE, not about which number pipelineSeries is on today
      // (the registry's own test pins that). Imported lazily because the
      // static-import graph is hoisted above this file's `vi.mock` setup.
      const { PORTOS_SCHEMA_VERSIONS } = await import('../../lib/schemaVersions.js');
      expect(result.ahead).toEqual([
        { category: 'pipelineSeries', senderV: 99, receiverV: PORTOS_SCHEMA_VERSIONS.pipelineSeries },
      ]);
      expect(result.producedByVersion).toBe('99.0.0');
      // Series stayed tombstoned (or absent) — apply was refused.
      await expect(series.getSeries(s.id)).rejects.toThrow();
    });

    it('a refused manifest stays quiet on replay, then imports once this install is upgraded', async () => {
      const { sharingEvents } = await import('./importer.js');
      const { markRefused, readCursor, hasBeenProcessed } = await import('./manifest.js');
      const bucket = await buckets.createBucket({ name: 'RetryAfterUpgradeBucket', path: tempBucket, mode: 'auto-merge' });
      const s = await series.createSeries({ name: 'Arrives Early', logline: 'x' });
      const exp = await exporter.exportSeries(s.id, bucket.id);
      await series.deleteSeries(s.id);
      simulateRemoteSender(tempBucket, exp.filename);
      const manifestPath = join(tempBucket, 'manifests', exp.filename);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      const compatibleVersions = manifest.portosSchemaVersions;
      manifest.portosSchemaVersions = { ...compatibleVersions, pipelineSeries: 99 };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      const announced = [];
      const onAhead = (p) => announced.push(p);
      sharingEvents.on('portos-schema-ahead', onAhead);
      try {
        expect((await importer.processManifest(bucket.id, exp.filename)).reason).toBe('portos-schema-ahead');
        // Every bundle file landing re-walks the backlog: the replay must not
        // re-announce the same refusal.
        expect((await importer.processManifest(bucket.id, exp.filename)).reason).toBe('already-refused');
        expect(announced).toHaveLength(1);
      } finally {
        sharingEvents.off('portos-schema-ahead', onAhead);
      }

      // Upgrade: the refusal was recorded by the previous build's schema, and
      // the new build reads the sender's layout. The boot backlog re-walk then
      // imports the share with no manual cursor surgery.
      await markRefused(bucket.id, exp.filename, manifest.id, 'previous-build-schema');
      manifest.portosSchemaVersions = compatibleVersions;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      await importer.processBacklog(bucket.id);

      expect((await series.getSeries(s.id)).id).toBe(s.id);
      const cursor = await readCursor(bucket.id);
      expect(hasBeenProcessed(cursor, exp.filename, manifest.id)).toBe(true);
      expect(cursor.refusedById[exp.filename]).toBeUndefined();
    });

    it('importer IMPORTS a manifest when the sender is ahead only on a category the manifest does NOT carry', async () => {
      // Per-category gate: a universeless series manifest carries only
      // pipelineSeries (+ pipelineIssues for bundled issues). A sender ahead on
      // `universes` must NOT block it — the old whole-payload gate did, severing
      // sync across a federation upgrading on independent schedules.
      const bucket = await buckets.createBucket({ name: 'UnrelatedBucket', path: tempBucket, mode: 'auto-merge' });
      const s = await series.createSeries({ name: 'Unaffected', logline: 'x' });
      const exp = await exporter.exportSeries(s.id, bucket.id);
      const manifestPath = join(tempBucket, 'manifests', exp.filename);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      manifest.portosSchemaVersions = { universes: 99, pipelineSeries: 2, pipelineIssues: 1, mediaCollections: 99 };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      await series.deleteSeries(s.id);
      simulateRemoteSender(tempBucket, exp.filename);
      const result = await importer.processManifest(bucket.id, exp.filename);
      expect(result.reason).not.toBe('portos-schema-ahead');
      expect(result.processed).toBe(true);
      const restored = await series.getSeries(s.id);
      expect(restored.id).toBe(s.id);
    });

    it('importer falls through for manifests with no portosSchemaVersions (legacy peer)', async () => {
      // A manifest produced by a pre-this-PR PortOS won't have the field;
      // the comparator treats it as no-contract, so the merge proceeds.
      const bucket = await buckets.createBucket({ name: 'LegacyBucket', path: tempBucket, mode: 'auto-merge' });
      const s = await series.createSeries({ name: 'Legacy Test', logline: 'x' });
      const exp = await exporter.exportSeries(s.id, bucket.id);
      const manifestPath = join(tempBucket, 'manifests', exp.filename);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      delete manifest.portosSchemaVersions;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      await series.deleteSeries(s.id);
      simulateRemoteSender(tempBucket, exp.filename);
      const result = await importer.processManifest(bucket.id, exp.filename);
      expect(result.processed).toBe(true);
      expect(result.outcome.mode).toBe('auto-merge');
      const restored = await series.getSeries(s.id);
      expect(restored.id).toBe(s.id);
    });
  });

// ---------------------------------------------------------------------------
  // PENDING-SIGNAL LADDER (#6845) — processManifest derives its "still waiting
  // on something" decision, the outcome.pending* keys, and the `⏳ sharing:`
  // log suffix from one table (PENDING_SIGNALS) instead of three separately
  // maintained lists. These tests pin the two signal formats not already
  // covered above (a universe-linked collection defer, and a legacy-canon
  // migration failure) plus the exact log-line shape and the all-clear path.
  // ---------------------------------------------------------------------------
  describe('processManifest pending-signal ladder (#6845)', () => {
    it('defers when the collection payload targets a universe not yet imported locally (pendingCollectionUniverse)', async () => {
      // `getUniverse(id, { includeDeleted: true })` distinguishes a
      // tombstoned universe (deleteUniverse always soft-deletes) from one
      // that never existed locally at all — only the latter produces
      // `missingUniverse: true` → `pendingCollectionUniverse`. So the
      // collection payload must target an id no local universe ever held;
      // repoint the manifest's collection at a fabricated id after export.
      const bucket = await buckets.createBucket({ name: 'UniverseCollectionDeferBucket', path: tempBucket, mode: 'auto-merge' });
      const mediaCollections = await import('../mediaCollections.js');
      const universeBuilder = await import('../universeBuilder.js');
      const fs = await import('node:fs');
      const { hasBeenProcessed, readCursor } = await import('./manifest.js');

      const u = await universeBuilder.createUniverse({ name: 'Has A Collection Universe' });
      fs.writeFileSync(join(tempData, 'images', 'late-universe-cover.png'), pngBytes('LATEUNI'));
      const collection = await mediaCollections.findOrCreateCollectionByName({
        name: `Universe: ${u.name}`, description: 'Linked', universeId: u.id,
      });
      await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'late-universe-cover.png' });

      const exp = await exporter.exportUniverse(u.id, bucket.id);
      const missingUniverseId = 'uni-not-imported-anywhere';
      const manifestPath = join(tempBucket, 'manifests', exp.filename);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      manifest.collection.universeId = missingUniverseId;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      simulateRemoteSender(tempBucket, exp.filename);
      const r = await importer.processManifest(bucket.id, exp.filename);
      expect(r.pending).toBe(true);
      expect(r.outcome.pendingCollectionUniverse).toBe(missingUniverseId);
      expect(r.outcome.pendingRecords).toBeUndefined();
      expect(r.outcome.pendingAssets).toBeUndefined();
      const cursor = await readCursor(bucket.id);
      expect(hasBeenProcessed(cursor, exp.filename, exp.manifestId)).toBe(false);
    });

    it('keeps a manifest retryable when the legacy-canon migration throws (pendingLegacyCanonFailures)', async () => {
      const migrateSeriesCanon = await import('../pipeline/migrateSeriesCanon.js');
      const { hasBeenProcessed, readCursor } = await import('./manifest.js');
      const bucket = await buckets.createBucket({ name: 'LegacyCanonThrowBucket', path: tempBucket, mode: 'auto-merge' });

      const seriesId = 'ser-legacy-canon-throws';
      const legacySeries = {
        id: seriesId,
        name: 'Legacy Canon Throws Series',
        logline: 'orphaned link',
        premise: 'migration helper fails transiently',
        characters: [{ name: 'Ghost', physicalDescription: 'unseen' }],
        createdAt: '2026-05-01T00:00:00.000Z',
        updatedAt: '2026-05-01T00:00:00.000Z',
      };
      mkdirSync(join(tempBucket, 'records', 'series'), { recursive: true });
      writeFileSync(join(tempBucket, 'records', 'series', `${seriesId}.json`), JSON.stringify(legacySeries));
      const manifest = {
        id: 'mfst-legacy-canon-throws',
        schemaVersion: 1,
        sharingSchemaVersion: 1,
        producedByVersion: '1.0.0',
        createdAt: new Date().toISOString(),
        kind: 'series',
        senderInstanceId: 'legacy-canon-throws-peer',
        source: 'Legacy Canon Throws Peer',
        sourceBio: null,
        bucketId: bucket.id,
        bucketName: bucket.name,
        recordIds: [seriesId],
        assetRefs: [],
        note: null,
      };
      const filename = `2026-05-01T00-00-00-000Z-legacy-canon-throws-peer-${manifest.id}.json`;
      writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify(manifest));

      const spy = vi.spyOn(migrateSeriesCanon, 'applyLegacySeriesCanonToUniverse')
        .mockRejectedValueOnce(new Error('simulated migration failure'));
      const first = await importer.processManifest(bucket.id, filename);
      expect(first.pending).toBe(true);
      expect(first.outcome.pendingLegacyCanonFailures).toEqual([seriesId]);
      let cursor = await readCursor(bucket.id);
      expect(hasBeenProcessed(cursor, filename, manifest.id)).toBe(false);
      const stillMissing = await series.getSeries(seriesId).catch(() => null);
      expect(stillMissing).toBeNull();
      spy.mockRestore();

      const second = await importer.processManifest(bucket.id, filename);
      expect(second.pending).toBeFalsy();
      cursor = await readCursor(bucket.id);
      expect(hasBeenProcessed(cursor, filename, manifest.id)).toBe(true);
    });

    it('formats the ⏳ sharing: pending log line with always-on counts alongside a conditional count signal', async () => {
      const bucket = await buckets.createBucket({ name: 'LogLineFormatBucket', path: tempBucket, mode: 'auto-merge' });
      const s = await series.createSeries({ name: 'Log Line Series', logline: 'A' });
      await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
      await manuscriptReview.seedReviewFromFindings(s.id, [
        { problem: 'Act II sags', severity: 'medium', anchorQuote: 'the long road', issueNumber: 1 },
      ]);
      const exp = await exporter.exportSeries(s.id, bucket.id);
      const reviewFile = join(tempBucket, 'records', 'reviews', `${s.id}.json`);
      const stashedReview = readFileSync(reviewFile, 'utf-8');
      rmSync(reviewFile);
      await series.deleteSeries(s.id);
      simulateRemoteSender(tempBucket, exp.filename);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const r = await importer.processManifest(bucket.id, exp.filename);
      const pendingLine = logSpy.mock.calls.map(([line]) => line).find((line) => line.startsWith('⏳ sharing:'));
      logSpy.mockRestore();

      expect(r.pending).toBe(true);
      expect(r.outcome.pendingReviews).toContain(s.id);
      expect(pendingLine).toBe(
        `⏳ sharing: bucket=${bucket.id} manifest=${exp.manifestId} kind=series mode=auto-merge ` +
        `waitingForAssets=0 waitingForRecords=0 waitingForReviews=1`,
      );

      writeFileSync(reviewFile, stashedReview);
      const r2 = await importer.processManifest(bucket.id, exp.filename);
      expect(r2.pending).toBeFalsy();
    });

    it('advances the cursor and logs no ⏳ sharing: line when every signal is clear (all-clear case)', async () => {
      const bucket = await buckets.createBucket({ name: 'AllClearBucket', path: tempBucket, mode: 'auto-merge' });
      const { hasBeenProcessed, readCursor } = await import('./manifest.js');
      const s = await series.createSeries({ name: 'All Clear Series', logline: 'A' });
      const exp = await exporter.exportSeries(s.id, bucket.id);
      await series.deleteSeries(s.id);
      simulateRemoteSender(tempBucket, exp.filename);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const r = await importer.processManifest(bucket.id, exp.filename);
      const sawPendingLog = logSpy.mock.calls.some(([line]) => line.startsWith('⏳ sharing:'));
      logSpy.mockRestore();

      expect(r.pending).toBeFalsy();
      expect(Object.keys(r.outcome).some((key) => key.startsWith('pending'))).toBe(false);
      expect(sawPendingLog).toBe(false);
      const cursor = await readCursor(bucket.id);
      expect(hasBeenProcessed(cursor, exp.filename, exp.manifestId)).toBe(true);
    });
  });

// ---------------------------------------------------------------------------
  // Remote LWW applies keep the SOURCE clock and compare inside the owning
  // write queue (#10761). A receipt-time stamp let a delayed second source
  // revision lose to the first one's manufactured clock, and the out-of-queue
  // compare let an older snapshot overwrite a local edit made after the read.
  // Clocks sit in 2020 so any real "now" a local edit stamps is newer.
  // ---------------------------------------------------------------------------
  describe('remote LWW keeps source clocks (#10761)', () => {
    const CLOCK = {
      initial: '2020-01-01T00:00:00.000Z',
      v2: '2020-01-02T00:00:00.000Z',
      v3: '2020-01-03T00:00:00.000Z',
    };
    const KINDS = [
      {
        kind: 'universe', recordDir: 'universes', field: 'name',
        async seed(bucketId) {
          const u = await universeSvc.createUniverse({ name: 'Initial' });
          await universeSvc.updateUniverse(u.id, { name: 'Initial' }, { updatedAt: CLOCK.initial });
          return { id: u.id, exportOnce: () => exporter.exportUniverse(u.id, bucketId) };
        },
        get: (id) => universeSvc.getUniverse(id),
        edit: (id, value) => universeSvc.updateUniverse(id, { name: value }),
        store: () => universeSvc.store(),
      },
      {
        kind: 'series', recordDir: 'series', field: 'name',
        async seed(bucketId) {
          const s = await series.createSeries({ name: 'Initial' });
          await series.updateSeries(s.id, { name: 'Initial' }, { updatedAt: CLOCK.initial });
          return { id: s.id, exportOnce: () => exporter.exportSeries(s.id, bucketId) };
        },
        get: (id) => series.getSeries(id),
        edit: (id, value) => series.updateSeries(id, { name: value }),
        store: () => series.seriesStore(),
      },
      {
        kind: 'issue', recordDir: 'issues', field: 'title',
        async seed(bucketId) {
          const s = await series.createSeries({ name: 'Parent Series' });
          const iss = await issues.createIssue({ seriesId: s.id, title: 'Initial' });
          await issues.updateIssue(iss.id, { title: 'Initial' }, { updatedAt: CLOCK.initial });
          return { id: iss.id, exportOnce: () => exporter.exportSeries(s.id, bucketId) };
        },
        get: (id) => issues.getIssue(id),
        edit: (id, value) => issues.updateIssue(id, { title: value }),
        store: () => issues.store(),
      },
    ];

    // Export N manifests up front (as if the sender shared N times before any
    // of them was delivered), each attributed to a remote peer.
    async function exportManifests(seeded, count) {
      const exps = [];
      for (let i = 0; i < count; i++) exps.push(await seeded.exportOnce());
      for (const exp of exps) simulateRemoteSender(tempBucket, exp.filename);
      expect(new Set(exps.map((e) => e.filename)).size).toBe(count);
      return exps;
    }

    // Overwrite the bucket's record file with one source revision — the
    // record-file content is what the next processed manifest delivers.
    function deliverRevision(fixture, id, value, updatedAt) {
      const p = join(tempBucket, 'records', fixture.recordDir, `${id}.json`);
      const rec = JSON.parse(readFileSync(p, 'utf-8'));
      writeFileSync(p, JSON.stringify({ ...rec, [fixture.field]: value, updatedAt }, null, 2));
    }

    const overriddenFor = (result, fixture, id) =>
      result.outcome.overridden.filter((o) => o.kind === fixture.kind && o.id === id);

    for (const fixture of KINDS) {
      it(`applies two delayed source revisions in order and stores the winning source clock (${fixture.kind})`, async () => {
        const bucket = await buckets.createBucket({ name: 'ClockBucket', path: tempBucket, mode: 'auto-merge' });
        const seeded = await fixture.seed(bucket.id);
        const [first, second] = await exportManifests(seeded, 2);

        deliverRevision(fixture, seeded.id, 'Remote Version 2', CLOCK.v2);
        const r1 = await importer.processManifest(bucket.id, first.filename);
        expect(overriddenFor(r1, fixture, seeded.id)).toHaveLength(1);
        expect(await fixture.get(seeded.id)).toMatchObject({ [fixture.field]: 'Remote Version 2', updatedAt: CLOCK.v2 });

        deliverRevision(fixture, seeded.id, 'Remote Version 3', CLOCK.v3);
        const r2 = await importer.processManifest(bucket.id, second.filename);
        expect(overriddenFor(r2, fixture, seeded.id)).toHaveLength(1);
        expect(await fixture.get(seeded.id)).toMatchObject({ [fixture.field]: 'Remote Version 3', updatedAt: CLOCK.v3 });
      });

      it(`converges on reverse-order and tied deliveries without bumping the clock (${fixture.kind})`, async () => {
        const bucket = await buckets.createBucket({ name: 'ReverseBucket', path: tempBucket, mode: 'auto-merge' });
        const seeded = await fixture.seed(bucket.id);
        const [first, second, third] = await exportManifests(seeded, 3);

        deliverRevision(fixture, seeded.id, 'Remote Version 3', CLOCK.v3);
        await importer.processManifest(bucket.id, second.filename);

        // The older revision arrives late, then a different body at the SAME
        // clock — both are no-ops that must neither apply nor manufacture a clock.
        deliverRevision(fixture, seeded.id, 'Remote Version 2', CLOCK.v2);
        const late = await importer.processManifest(bucket.id, first.filename);
        expect(overriddenFor(late, fixture, seeded.id)).toEqual([]);
        deliverRevision(fixture, seeded.id, 'Tied Rival', CLOCK.v3);
        const tied = await importer.processManifest(bucket.id, third.filename);
        expect(overriddenFor(tied, fixture, seeded.id)).toEqual([]);

        expect(await fixture.get(seeded.id)).toMatchObject({ [fixture.field]: 'Remote Version 3', updatedAt: CLOCK.v3 });
      });

      it(`keeps a local edit made after the importer read but before its queued write (${fixture.kind})`, async () => {
        const bucket = await buckets.createBucket({ name: 'RaceBucket', path: tempBucket, mode: 'auto-merge' });
        const seeded = await fixture.seed(bucket.id);
        const [exp] = await exportManifests(seeded, 1);
        deliverRevision(fixture, seeded.id, 'Remote Version 2', CLOCK.v2);

        // The importer's first read of this record returns the stale snapshot,
        // but only after a local edit has fully committed — exactly the window
        // the old out-of-queue compare could not see.
        const st = fixture.store();
        const realLoadOne = st.loadOne;
        let armed = true;
        const spy = vi.spyOn(st, 'loadOne').mockImplementation(async (id, ...rest) => {
          const snapshot = await realLoadOne(id, ...rest);
          if (armed && id === seeded.id) {
            armed = false;
            await fixture.edit(seeded.id, 'Local Newer');
          }
          return snapshot;
        });
        try {
          const r = await importer.processManifest(bucket.id, exp.filename);
          expect(armed).toBe(false);
          expect(overriddenFor(r, fixture, seeded.id)).toEqual([]);
        } finally {
          spy.mockRestore();
        }
        const stored = await fixture.get(seeded.id);
        expect(stored[fixture.field]).toBe('Local Newer');
        expect(stored.updatedAt > CLOCK.v2).toBe(true);
      });

    }

    it('inbox promotion applies a remote revision with its source clock and origin', async () => {
      const bucket = await buckets.createBucket({ name: 'PromoteClockBucket', path: tempBucket, mode: 'inbox' });
      const fixture = KINDS.find((k) => k.kind === 'series');
      const seeded = await fixture.seed(bucket.id);
      const [exp] = await exportManifests(seeded, 1);
      deliverRevision(fixture, seeded.id, 'Remote Version 2', CLOCK.v2);

      const queued = await importer.processManifest(bucket.id, exp.filename);
      expect(queued.outcome.queued).toBe(true);
      await importer.promoteInboxItem(bucket.id, exp.manifestId);

      expect(await series.getSeries(seeded.id)).toMatchObject({
        name: 'Remote Version 2',
        updatedAt: CLOCK.v2,
        origin: { bucketId: bucket.id, manifestId: exp.manifestId },
      });
    });
  });
});
