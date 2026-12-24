import { describe, it as vitestIt, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
import { ASSET_PULL_MAX_BYTES, SIDECAR_MAX_BYTES } from './assetLimits.js';
import { makePathsProxy, mockNoPeerSync, mockNoPeers, mockTestIdentity, ownTestBodies } from '../../lib/mockPathsDataRoot.js';
import { PNG, pngBytes, sha256Hex, simulateRemoteSender, tempBuckets } from './integration.testFixtures.js';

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

const { findFfmpeg, probeMediaTags } = await import('../../lib/ffmpeg.js');

const importer = await import('./importer.js');

const series = await import('../pipeline/series.js');

const issues = await import('../pipeline/issues.js');

const universeSvc = await import('../universeBuilder.js');

const manuscriptReview = await import('../pipeline/manuscriptReview.js');

const reverseOutline = await import('../pipeline/reverseOutline.js');

// Seed a stored reverse outline directly (generateReverseOutline needs an LLM).
// Writes the sibling doc at the same path reverseOutline.js reads/writes.
function seedOutline(seriesId, generatedAt = '2026-06-02T00:00:00Z', summary = 'Opening beat') {
  const dir = series.seriesStore().recordDir(seriesId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'reverse-outline.json'), JSON.stringify({
    seriesId, schemaVersion: 1, status: 'complete', generatedAt,
    plotlines: [{ id: 'A', label: 'A-plot', kind: 'main', color: '#3b82f6' }],
    scenes: [{ id: 'scene-001', sequence: 0, summary, plotlineId: 'A', issueId: 'iss-1', issueTitle: 'One', issueNumber: 1 }],
  }));
}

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

function writeAssetManifest(assetRefs, id = 'asset-ingress') {
    const filename = `${id}.json`;
    writeFileSync(join(tempBucket, 'manifests', filename), JSON.stringify({
      id, senderInstanceId: 'example-peer', kind: 'media', recordIds: [], assetRefs,
    }));
    return filename;
  }

it('shares a video without the place it was filmed, and leaves one it cannot check out', async (context) => {
    const ffmpeg = await findFfmpeg();
    if (!ffmpeg) return context.skip();
    const bucket = await buckets.createBucket({ name: 'Located video', path: tempBucket, mode: 'inbox' });
    const source = join(tempData, 'videos', 'located.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=0.4:r=10', '-c:v', 'libx264',
      '-metadata', 'location=+12.3456-045.6789/', '-y', source]);
    writeFileSync(join(tempData, 'videos', 'broken.mp4'), 'not a video');
    const { filename } = await exporter.exportMedia([{ kind: 'video', ref: 'located.mp4' }, { kind: 'video', ref: 'broken.mp4' }], bucket.id);
    const manifest = JSON.parse(readFileSync(join(tempBucket, 'manifests', filename), 'utf8'));
    expect(manifest.assetRefs).toEqual([{ kind: 'video', ref: 'located.mp4', hash: expect.any(String) }]);
    const blob = join(tempBucket, 'assets', 'blobs', manifest.assetRefs[0].hash);
    expect(sha256Hex(readFileSync(blob))).toBe(manifest.assetRefs[0].hash);
    expect(await probeMediaTags(source)).toHaveProperty('location');
    expect(await probeMediaTags(blob)).not.toHaveProperty('location');
  });

it('shares a photo without the place it was taken, and leaves one it cannot check out', async () => {
    const bucket = await buckets.createBucket({ name: 'Located photo', path: tempBucket, mode: 'inbox' });
    const source = join(tempData, 'images', 'phone.jpg');
    await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } })
      .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 34/1 56/1' } }).toFile(source);
    writeFileSync(join(tempData, 'images', 'broken.jpg'), 'not a picture');
    const { filename } = await exporter.exportMedia([{ kind: 'image', ref: 'phone.jpg' }, { kind: 'image', ref: 'broken.jpg' }], bucket.id);
    const manifest = JSON.parse(readFileSync(join(tempBucket, 'manifests', filename), 'utf8'));
    expect(manifest.assetRefs).toEqual([{ kind: 'image', ref: 'phone.jpg', hash: expect.any(String) }]);
    const blob = readFileSync(join(tempBucket, 'assets', 'blobs', manifest.assetRefs[0].hash));
    expect(sha256Hex(blob)).toBe(manifest.assetRefs[0].hash);
    expect((await sharp(source).metadata()).exif).toBeDefined();
    expect((await sharp(blob).metadata()).exif).toBeUndefined();
  });

for (const mode of ['auto-merge', 'inbox']) {
    it(`imports verified v1/v2 images, reference sheets and videos through ${mode}`, async () => {
      const bucket = await buckets.createBucket({ name: 'Verified assets', path: tempBucket, mode });
      const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex');
      const refs = [];
      for (const version of [1, 2]) {
        for (const kind of ['image', 'image-ref', 'video']) {
          const ref = `${kind}-v${version}.${kind === 'video' ? 'mp4' : 'png'}`;
          const bytes = kind === 'video' ? mp4 : pngBytes(ref);
          const hash = version === 2 ? sha256Hex(bytes) : undefined;
          const dir = join(tempBucket, 'assets', hash ? 'blobs' : kind === 'video' ? 'videos' : 'images');
          mkdirSync(dir, { recursive: true });
          const source = join(dir, hash || ref);
          writeFileSync(source, bytes);
          if (kind !== 'video') writeFileSync(hash ? `${source}.metadata.json` : join(dir, buckets.imageSidecarName(ref)), '{"prompt":"example"}');
          refs.push({ kind, ref, ...(hash ? { hash } : {}) });
        }
      }
      const filename = writeAssetManifest(refs);
      expect(await importer.processManifest(bucket.id, filename)).toMatchObject({ processed: true });
      if (mode === 'inbox') {
        // Force promotion to publish again, rather than merely use existing files.
        for (const dir of ['images', 'image-refs', 'videos']) rmSync(join(tempData, dir), { recursive: true, force: true });
        await importer.promoteInboxItem(bucket.id, 'asset-ingress');
        expect(await importer.listInbox(bucket.id)).toEqual([]);
      }
      for (const { kind, ref } of refs) {
        const dir = join(tempData, kind === 'video' ? 'videos' : kind === 'image-ref' ? 'image-refs' : 'images');
        expect(readFileSync(join(dir, ref))).toEqual(kind === 'video' ? mp4 : pngBytes(ref));
        if (kind !== 'video') expect(JSON.parse(readFileSync(join(dir, buckets.imageSidecarName(ref)), 'utf8'))).toEqual({ prompt: 'example' });
      }
    });
  }

for (const scenario of [
    'v2 symlink', 'legacy symlink', 'blobs directory symlink', 'assets directory symlink',
    'internal directory symlink', 'nonregular blob',
    'hash mismatch', 'video playlist', 'image playlist', 'reference non-image',
    'sidecar symlink', 'sidecar playlist', 'oversized blob', 'oversized sidecar',
  ]) {
    it(`defers ${scenario} without publishing unverified bytes`, async () => {
      const bucket = await buckets.createBucket({ name: 'Untrusted assets', path: tempBucket, mode: 'auto-merge' });
      const kind = scenario === 'video playlist' ? 'video' : scenario === 'reference non-image' ? 'image-ref' : 'image';
      const ref = { kind, ref: kind === 'video' ? 'untrusted.mp4' : 'untrusted.png' };
      const good = pngBytes('verified');
      const hash = sha256Hex(good);
      const legacy = scenario === 'legacy symlink';
      if (!legacy) ref.hash = hash;
      const dir = join(tempBucket, 'assets', legacy ? 'images' : 'blobs');
      mkdirSync(dir, { recursive: true });
      let source = join(dir, legacy ? ref.ref : hash);
      writeFileSync(source, good);
      const outside = join(tempData, 'outside.png');
      writeFileSync(outside, good);
      if (scenario === 'v2 symlink' || legacy) {
        rmSync(source);
        symlinkSync(outside, source, 'file');
      } else if (scenario.endsWith('directory symlink')) {
        const original = scenario === 'assets directory symlink' ? join(tempBucket, 'assets') : dir;
        const outsideDir = join(scenario === 'internal directory symlink' ? tempBucket : tempData, 'outside-dir');
        mkdirSync(outsideDir);
        if (scenario === 'assets directory symlink') mkdirSync(join(outsideDir, 'blobs'));
        writeFileSync(join(outsideDir, scenario === 'assets directory symlink' ? 'blobs' : '', hash), good);
        rmSync(original, { recursive: true });
        symlinkSync(outsideDir, original, process.platform === 'win32' ? 'junction' : 'dir');
      } else if (scenario === 'nonregular blob') {
        rmSync(source);
        mkdirSync(source);
      } else if (scenario === 'hash mismatch') {
        writeFileSync(source, pngBytes('different'));
      } else if (scenario === 'video playlist' || scenario === 'image playlist' || scenario === 'reference non-image') {
        const bytes = Buffer.from(scenario === 'reference non-image' ? 'not an image' : '#EXTM3U\n#EXT-X-TARGETDURATION:10\nexample.ts\n');
        ref.hash = sha256Hex(bytes);
        source = join(dir, ref.hash);
        writeFileSync(source, bytes);
      } else if (scenario === 'sidecar symlink') {
        symlinkSync(outside, `${source}.metadata.json`, 'file');
      } else if (scenario === 'sidecar playlist') {
        writeFileSync(`${source}.metadata.json`, 'ffconcat version 1.0\nfile example.mp4\n');
      } else if (scenario.startsWith('oversized')) {
        const oversized = scenario === 'oversized sidecar' ? `${source}.metadata.json` : source;
        writeFileSync(oversized, '');
        truncateSync(oversized, (scenario === 'oversized sidecar' ? SIDECAR_MAX_BYTES : ASSET_PULL_MAX_BYTES) + 1);
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await importer.processManifest(bucket.id, writeAssetManifest([ref]));
        expect(result).toMatchObject({ processed: true, pending: true, outcome: { pendingAssets: [{ kind, ref: ref.ref }] } });
        const targetDir = join(tempData, kind === 'video' ? 'videos' : kind === 'image-ref' ? 'image-refs' : 'images');
        expect(existsSync(join(targetDir, ref.ref))).toBe(false);
        expect(existsSync(join(targetDir, buckets.imageSidecarName(ref.ref)))).toBe(false);
        expect(warn.mock.calls.filter(([line]) => line.startsWith('⚠️ sharing.importer: refused asset'))).toEqual([
          [`⚠️ sharing.importer: refused asset ${kind}/${JSON.stringify(ref.ref)}`],
        ]);
      } finally {
        warn.mockRestore();
      }
    });
  }

it('publishes the verified buffer when the bucket path changes before publication', async () => {
    const bucket = await buckets.createBucket({ name: 'Publication race', path: tempBucket, mode: 'auto-merge' });
    const ref = { kind: 'image', ref: 'verified-race.png', hash: sha256Hex(PNG) };
    const source = buckets.bucketBlobPath(tempBucket, ref.hash);
    mkdirSync(join(tempBucket, 'assets', 'blobs'), { recursive: true });
    writeFileSync(source, PNG);
    const target = join(tempData, 'images', ref.ref);
    let replaced = false;
    fileUtilsMock.atomicWrite.mockImplementation((path, ...args) => {
      if (path.startsWith(join(tempData, 'images', '.sharing-'))) {
        replaced = true;
        rmSync(source);
        symlinkSync(join(tempData, 'outside.png'), source, 'file');
        writeFileSync(join(tempData, 'outside.png'), 'unverified replacement');
      }
      return fileUtilsMock.realAtomicWrite(path, ...args);
    });
    expect(await importer.processManifest(bucket.id, writeAssetManifest([ref]))).toMatchObject({ processed: true });
    expect(replaced).toBe(true);
    expect(readFileSync(target)).toEqual(PNG);
  });

it('leaves no final or temporary file after a failed publication, then imports on retry', async () => {
    const bucket = await buckets.createBucket({ name: 'Publication failure', path: tempBucket, mode: 'auto-merge' });
    const ref = { kind: 'image', ref: 'retry.png', hash: sha256Hex(PNG) };
    mkdirSync(join(tempBucket, 'assets', 'blobs'), { recursive: true });
    writeFileSync(buckets.bucketBlobPath(tempBucket, ref.hash), PNG);
    const filename = writeAssetManifest([ref]);
    const imageDir = join(tempData, 'images');
    fileUtilsMock.atomicWrite.mockImplementation(async (path, ...args) => {
      if (path.startsWith(join(imageDir, '.sharing-'))) {
        await fileUtilsMock.realAtomicWrite(path, 'partial bytes');
        throw Object.assign(new Error('simulated disk full'), { code: 'ENOSPC' });
      }
      return fileUtilsMock.realAtomicWrite(path, ...args);
    });
    await expect(importer.processManifest(bucket.id, filename)).rejects.toThrow('simulated disk full');
    expect(existsSync(join(imageDir, ref.ref))).toBe(false);
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(imageDir).filter(name => name.startsWith('.sharing-'))).toEqual([]);
    fileUtilsMock.atomicWrite.mockImplementation((...args) => fileUtilsMock.realAtomicWrite(...args));
    await importer.processManifest(bucket.id, filename);
    expect(readFileSync(join(imageDir, ref.ref))).toEqual(PNG);
  });

it('preserves a destination created while verified bytes are being staged', async () => {
    const bucket = await buckets.createBucket({ name: 'Concurrent publication', path: tempBucket, mode: 'auto-merge' });
    const ref = { kind: 'image', ref: 'existing.png', hash: sha256Hex(PNG) };
    mkdirSync(join(tempBucket, 'assets', 'blobs'), { recursive: true });
    writeFileSync(buckets.bucketBlobPath(tempBucket, ref.hash), PNG);
    const target = join(tempData, 'images', ref.ref);
    const existing = pngBytes('existing');
    fileUtilsMock.atomicWrite.mockImplementation((path, ...args) => {
      if (path.startsWith(join(tempData, 'images', '.sharing-'))) writeFileSync(target, existing);
      return fileUtilsMock.realAtomicWrite(path, ...args);
    });
    await importer.processManifest(bucket.id, writeAssetManifest([ref]));
    expect(readFileSync(target)).toEqual(existing);
  });

it('revalidates bucket bytes during promotion even when a local file already exists', async () => {
    const bucket = await buckets.createBucket({ name: 'Inbox integrity', path: tempBucket, mode: 'inbox' });
    const ref = { kind: 'image', ref: 'promote.png' };
    const dir = join(tempBucket, 'assets', 'images');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ref.ref), PNG);
    await importer.processManifest(bucket.id, writeAssetManifest([ref]));
    writeFileSync(join(dir, ref.ref), '#EXTM3U\nexample.ts\n');
    await expect(importer.promoteInboxItem(bucket.id, 'asset-ingress')).rejects.toMatchObject({
      code: 'SHARING_ASSETS_PENDING', missingAssets: [ref],
    });
    expect(readFileSync(join(tempData, 'images', ref.ref))).toEqual(PNG);
    expect(await importer.listInbox(bucket.id)).toHaveLength(1);
    writeFileSync(join(dir, ref.ref), PNG);
    await importer.promoteInboxItem(bucket.id, 'asset-ingress');
    expect(await importer.listInbox(bucket.id)).toEqual([]);
  });

it('preserves local video holds while importing bundled media-job records', async () => {
    const bucket = await buckets.createBucket({ name: 'Example Bucket', path: tempBucket, mode: 'inbox' });
    const local = { id: 'retained-local', kind: 'video', status: 'completed', completedAt: new Date().toISOString(), params: { prompt: 'local' } };
    const videoHolds = [{ id: '00000000-0000-4000-8000-000000000001', modelId: 'example-video', runtime: 'mlx_video',
      classification: 'runtimeerror', cause: 'shader failed', heldAt: '2026-09-05T00:00:00.000Z' }];
    const file = join(tempData, 'media-jobs.json');
    writeFileSync(file, JSON.stringify({ jobs: [local], videoHolds }));
    const incoming = { id: '00000000-0000-4000-8000-000000000002', kind: 'video', status: 'completed',
      completedAt: '2026-01-01T00:00:00.000Z', params: { prompt: 'bundled' }, result: { filename: 'bundled.mp4' } };
    mkdirSync(join(tempBucket, 'records', 'media'), { recursive: true });
    writeFileSync(join(tempBucket, 'records', 'media', `${incoming.id}.json`), JSON.stringify(incoming));
    writeFileSync(join(tempBucket, 'manifests', 'example-media.json'), JSON.stringify({
      id: 'example-manifest', senderInstanceId: 'example-peer', kind: 'media', recordIds: [incoming.id], assetRefs: [],
    }));
    const { MEDIA_RUNTIME_MODULES, registerMediaRuntimeModules } = await import('../bootHookRegistry.js');
    registerMediaRuntimeModules(Object.fromEntries(MEDIA_RUNTIME_MODULES.map(name => [name, async () => ({ cleanupOrphanTopazStaging: async () => {} })])));
    const queue = await vi.importActual('../mediaJobQueue/index.js');
    mediaQueue.actual = queue;
    await queue.initMediaJobQueue();
    try {
      expect((await importer.processManifest(bucket.id, 'example-media.json')).processed).toBe(true);
      // Visible without a restart, and older than the queue's 24h trim yet kept.
      expect(queue.getJob(incoming.id)).toMatchObject({ params: { prompt: 'bundled' }, result: { filename: 'bundled.mp4' } });
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      expect(saved.jobs.map((j) => j.id).sort()).toEqual([local.id, incoming.id].sort());
      expect(saved.videoHolds).toEqual(videoHolds);
    } finally {
      await queue.__resetForTests();
    }
  });

it('merges bundled media-job records only as completed re-render metadata under the id they were read by', async () => {
    const bucket = await buckets.createBucket({ name: 'Example Bucket', path: tempBucket, mode: 'inbox' });
    const file = join(tempData, 'media-jobs.json');
    writeFileSync(file, JSON.stringify({ jobs: [] }));
    const id = (n) => `00000000-0000-4000-8000-00000000001${n}`;
    // The queue replays a persisted `queued` record at boot; a bucket record
    // must never schedule work here, rename itself, or pick a non-media kind.
    const records = {
      [id(1)]: { id: id(1), kind: 'image', status: 'queued', params: { mode: 'codex', prompt: 'example' } },
      [id(2)]: { id: '../../escaped', kind: 'image', status: 'completed', params: {} },
      [id(3)]: { id: id(3), kind: 'training', status: 'completed', params: { runId: 'example' } },
      [id(4)]: { id: id(4), kind: 'image', status: 'completed', completedAt: '2026-09-05T00:00:00.000Z',
        durabilityPending: { status: 'completed' }, cancelRequested: true,
        params: { prompt: 'example' }, result: { filename: `${id(4)}.png` } },
    };
    mkdirSync(join(tempBucket, 'records', 'media'), { recursive: true });
    for (const [recordId, record] of Object.entries(records)) {
      writeFileSync(join(tempBucket, 'records', 'media', `${recordId}.json`), JSON.stringify(record));
    }
    writeFileSync(join(tempBucket, 'manifests', 'example-media.json'), JSON.stringify({
      id: 'example-manifest', senderInstanceId: 'example-peer', kind: 'media', recordIds: Object.keys(records), assetRefs: [],
    }));
    const { MEDIA_RUNTIME_MODULES, registerMediaRuntimeModules } = await import('../bootHookRegistry.js');
    registerMediaRuntimeModules(Object.fromEntries(MEDIA_RUNTIME_MODULES.map(name => [name, async () => ({ cleanupOrphanTopazStaging: async () => {} })])));
    const queue = await vi.importActual('../mediaJobQueue/index.js');
    mediaQueue.actual = queue;
    await queue.initMediaJobQueue();
    try {
      await importer.processManifest(bucket.id, 'example-media.json');
      expect(JSON.parse(readFileSync(file, 'utf8')).jobs).toEqual([{
        id: id(4), kind: 'image', owner: null, status: 'completed', completedAt: '2026-09-05T00:00:00.000Z',
        params: { prompt: 'example' }, result: { filename: `${id(4)}.png` }, imported: true,
      }]);
    } finally {
      await queue.__resetForTests();
    }
  });

const LOCAL_FIELDS = { hidden: true, pendingDelete: { peerId: 'rec-peer', queuedAt: '2026-01-01T00:00:00.000Z' }, suppliedByInstanceId: 'third-inst' };

it("exports an image sidecar without this machine's own fields", async () => {
    const bucket = await buckets.createBucket({ name: 'Example Bucket', path: tempBucket, mode: 'auto-merge' });
    const universeBuilder = await import('../universeBuilder.js');
    const mediaCollections = await import('../mediaCollections.js');
    const u = await universeBuilder.createUniverse({ name: 'Example Universe' });
    const png = pngBytes('LOCALFIELDS');
    writeFileSync(join(tempData, 'images', 'own-fields.png'), png);
    writeFileSync(join(tempData, 'images', 'own-fields.metadata.json'), JSON.stringify({ prompt: 'example', originInstanceId: 'origin-inst', ...LOCAL_FIELDS }));
    const collection = await mediaCollections.findOrCreateCollectionByName({ name: `Universe: ${u.name}`, description: 'Linked', universeId: u.id });
    await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'own-fields.png' });
    await exporter.exportUniverse(u.id, bucket.id);
    const exported = JSON.parse(readFileSync(buckets.bucketBlobSidecarPath(tempBucket, sha256Hex(png)), 'utf8'));
    expect(exported).toMatchObject({ prompt: 'example', originInstanceId: 'origin-inst' });
    for (const key of Object.keys(LOCAL_FIELDS)) expect(exported).not.toHaveProperty(key);
  });

it("imports an image sidecar without another machine's own fields", async () => {
    const bucket = await buckets.createBucket({ name: 'Foreign fields', path: tempBucket, mode: 'auto-merge' });
    const png = pngBytes('FOREIGN');
    const hash = sha256Hex(png);
    const dir = join(tempBucket, 'assets', 'blobs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, hash), png);
    writeFileSync(`${join(dir, hash)}.metadata.json`, JSON.stringify({ prompt: 'example', originInstanceId: 'origin-inst', ...LOCAL_FIELDS }));
    const filename = writeAssetManifest([{ kind: 'image', ref: 'foreign.png', hash }], 'foreign-fields');
    expect(await importer.processManifest(bucket.id, filename)).toMatchObject({ processed: true });
    const imported = JSON.parse(readFileSync(join(tempData, 'images', buckets.imageSidecarName('foreign.png')), 'utf8'));
    expect(imported).toEqual({ prompt: 'example', originInstanceId: 'origin-inst' });
  });

it('names an exported media record by its job id, never by an imported sidecar id', async () => {
    const bucket = await buckets.createBucket({ name: 'Example Bucket', path: tempBucket, mode: 'auto-merge' });
    const universeBuilder = await import('../universeBuilder.js');
    const mediaCollections = await import('../mediaCollections.js');
    const u = await universeBuilder.createUniverse({ name: 'Example Universe' });
    // Sidecars land in data/images verbatim from bucket imports and peer pulls.
    writeFileSync(join(tempData, 'images', 'shared-job.png'), pngBytes('SHARED'));
    writeFileSync(join(tempData, 'images', 'shared-job.metadata.json'), JSON.stringify({
      id: '../../../escaped-record', prompt: 'example', filename: 'shared-job.png',
    }));
    const collection = await mediaCollections.findOrCreateCollectionByName({
      name: `Universe: ${u.name}`, description: 'Linked', universeId: u.id,
    });
    await mediaCollections.addItem(collection.id, { kind: 'image', ref: 'shared-job.png' });
    await exporter.exportUniverse(u.id, bucket.id);
    expect(existsSync(join(tempBucket, '..', 'escaped-record.json'))).toBe(false);
    const record = JSON.parse(readFileSync(join(tempBucket, 'records', 'media', 'shared-job.json'), 'utf8'));
    expect(record).toMatchObject({ id: 'shared-job', params: { prompt: 'example' } });
  });

it('exports a series, processes the manifest as inbox, then promotes — id + origin preserved', async () => {
    const bucket = await buckets.createBucket({ name: 'Test', path: tempBucket, mode: 'inbox' });

    // Author a series + an issue locally. Phase B.4: canon lives on the
    // linked universe — seed a universe with the character + imageRef so
    // the exporter (which walks linked-universe canon) finds the asset.
    const uni = await universeSvc.createUniverse({
      name: 'Salt Universe',
      characters: [{ name: 'Vex', imageRefs: ['fakeasset.png'] }],
    });
    const s = await series.createSeries({
      name: 'Salt Run', logline: 'A foundry city goes silent.', premise: 'The only survivor is a child.',
      universeId: uni.id,
    });
    const iss = await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });

    // Export.
    const exp = await exporter.exportSeries(s.id, bucket.id);
    expect(exp.manifestId).toBeTruthy();
    expect(exp.recordCount).toBe(3); // series + issue + universe
    expect(exp.assetCount).toBeGreaterThanOrEqual(1);

    // Verify the bucket layout. v2 stores blobs content-addressed.
    expect(existsSync(join(tempBucket, 'manifests', exp.filename))).toBe(true);
    expect(existsSync(join(tempBucket, 'records', 'series', `${s.id}.json`))).toBe(true);
    expect(existsSync(join(tempBucket, 'records', 'issues', `${iss.id}.json`))).toBe(true);
    const fakeHash = sha256Hex(pngBytes('PNGSTUB'));
    expect(existsSync(join(tempBucket, 'assets', 'blobs', fakeHash))).toBe(true);

    // Process as inbox (the bucket mode is 'inbox'). The manifest should
    // queue, not auto-apply.
    simulateRemoteSender(tempBucket, exp.filename);
    const result = await importer.processManifest(bucket.id, exp.filename);
    expect(result.processed).toBe(true);
    expect(result.outcome.mode).toBe('inbox');
    expect(result.outcome.queued).toBe(true);

    // Inbox should have one item.
    const inbox = await importer.listInbox(bucket.id);
    expect(inbox).toHaveLength(1);
    expect(inbox[0].source).toBeTruthy();

    // Delete the local series + issue, then promote — the promote path runs
    // the auto-merge logic with insertWithId, so ids round-trip.
    await series.deleteSeries(s.id);
    await issues.deleteIssue(iss.id);
    await importer.promoteInboxItem(bucket.id, exp.manifestId);

    const restored = await series.getSeries(s.id);
    expect(restored.id).toBe(s.id);
    expect(restored.name).toBe('Salt Run');
    expect(restored.origin).toMatchObject({
      bucketId: bucket.id,
      manifestId: exp.manifestId,
    });
    expect(restored.origin.source).toBeTruthy();

    const restoredIssue = await issues.getIssue(iss.id);
    expect(restoredIssue.id).toBe(iss.id);
    expect(restoredIssue.seriesId).toBe(s.id);
    expect(restoredIssue.origin).toBeTruthy();

    // Asset blob should be back in data/images.
    expect(existsSync(join(tempData, 'images', 'fakeasset.png'))).toBe(true);

    // Inbox should be empty after promotion.
    expect(await importer.listInbox(bucket.id)).toEqual([]);
  });

it('auto-merge mode applies records immediately and reports overridden on re-export', async () => {
    const bucket = await buckets.createBucket({ name: 'AutoBucket', path: tempBucket, mode: 'auto-merge' });

    const s = await series.createSeries({ name: 'Test Series', logline: 'A' });
    const exp = await exporter.exportSeries(s.id, bucket.id);

    // Drop the local series, then process — auto-merge inserts under preserved id.
    await series.deleteSeries(s.id);
    simulateRemoteSender(tempBucket, exp.filename);
    const r1 = await importer.processManifest(bucket.id, exp.filename);
    expect(r1.outcome.mode).toBe('auto-merge');
    expect(r1.outcome.applied).toBeGreaterThan(0);
    expect(r1.outcome.overridden).toEqual([]);
    const restored = await series.getSeries(s.id);
    expect(restored.id).toBe(s.id);

    // Modify the local series so the next export carries a NEWER updatedAt.
    await new Promise((r) => setTimeout(r, 5));
    await series.updateSeries(s.id, { name: 'Test Series (renamed)' });

    // Re-export — manifest carries the newer record.
    const exp2 = await exporter.exportSeries(s.id, bucket.id);

    // Roll the local copy backwards by a millisecond so the *remote* is newer.
    await new Promise((r) => setTimeout(r, 5));
    await series.updateSeries(s.id, { name: 'Test Series (renamed)' });
    // Force the local updatedAt to be older than the manifest so LWW triggers override.
    // (Easiest: mutate the on-disk JSON directly to set an old updatedAt.)
    const statePath = join(tempData, 'pipeline-series', s.id, 'index.json');
    const state = JSON.parse(readFileSync(statePath, 'utf-8'));
    state.updatedAt = '2020-01-01T00:00:00.000Z';
    writeFileSync(statePath, JSON.stringify(state, null, 2));

    // Process the new manifest — should LWW-override.
    simulateRemoteSender(tempBucket, exp2.filename);
    const r2 = await importer.processManifest(bucket.id, exp2.filename);
    expect(r2.outcome.mode).toBe('auto-merge');
    expect(r2.outcome.overridden).toHaveLength(1);
    expect(r2.outcome.overridden[0]).toMatchObject({ kind: 'series', id: s.id });

    const afterOverride = await series.getSeries(s.id);
    expect(afterOverride.name).toBe('Test Series (renamed)');
  });

it('round-trips the manuscript review (Finish-the-draft comments) with a series export/import', async () => {
    const bucket = await buckets.createBucket({ name: 'ReviewBucket', path: tempBucket, mode: 'auto-merge' });

    const s = await series.createSeries({ name: 'Review Series', logline: 'A' });
    await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
    // Author a review comment (the "Finish the draft" pass output).
    await manuscriptReview.seedReviewFromFindings(s.id, [
      { problem: 'Act II sags', severity: 'medium', anchorQuote: 'the long road', issueNumber: 1 },
    ]);
    const before = await manuscriptReview.getReview(s.id);
    expect(before.comments).toHaveLength(1);

    const exp = await exporter.exportSeries(s.id, bucket.id);
    // The review rides under records/reviews/<seriesId>.json, NOT in recordIds.
    expect(existsSync(join(tempBucket, 'records', 'reviews', `${s.id}.json`))).toBe(true);

    // Drop the local series (removes its folder + review file), then import.
    await series.deleteSeries(s.id);
    simulateRemoteSender(tempBucket, exp.filename);
    await importer.processManifest(bucket.id, exp.filename);

    const restored = await manuscriptReview.getReview(s.id);
    expect(restored.comments).toHaveLength(1);
    expect(restored.comments[0].problem).toBe('Act II sags');
  });

it('skips writing a review file when the series has no review comments', async () => {
    const bucket = await buckets.createBucket({ name: 'NoReviewBucket', path: tempBucket, mode: 'auto-merge' });
    const s = await series.createSeries({ name: 'Empty Review Series', logline: 'A' });
    await exporter.exportSeries(s.id, bucket.id);
    expect(existsSync(join(tempBucket, 'records', 'reviews', `${s.id}.json`))).toBe(false);
  });

it('round-trips the reverse outline with a series export/import', async () => {
    const bucket = await buckets.createBucket({ name: 'OutlineBucket', path: tempBucket, mode: 'auto-merge' });
    const s = await series.createSeries({ name: 'Outline Series', logline: 'A' });
    await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
    seedOutline(s.id);
    expect((await reverseOutline.getStoredOutline(s.id)).status).toBe('complete');

    const exp = await exporter.exportSeries(s.id, bucket.id);
    // The outline rides under records/outlines/<seriesId>.json, NOT in recordIds.
    expect(existsSync(join(tempBucket, 'records', 'outlines', `${s.id}.json`))).toBe(true);

    await series.deleteSeries(s.id);
    simulateRemoteSender(tempBucket, exp.filename);
    await importer.processManifest(bucket.id, exp.filename);

    const restored = await reverseOutline.getStoredOutline(s.id);
    expect(restored.status).toBe('complete');
    expect(restored.scenes[0].summary).toBe('Opening beat');
    expect(restored.scenes[0].issueId).toBe('iss-1');
  });

it('skips writing an outline file when the series has no complete outline', async () => {
    const bucket = await buckets.createBucket({ name: 'NoOutlineBucket', path: tempBucket, mode: 'auto-merge' });
    const s = await series.createSeries({ name: 'No Outline Series', logline: 'A' });
    await exporter.exportSeries(s.id, bucket.id);
    expect(existsSync(join(tempBucket, 'records', 'outlines', `${s.id}.json`))).toBe(false);
  });

it('keeps a manifest pending when a declared outline file has not synced yet (out-of-order delivery)', async () => {
    const bucket = await buckets.createBucket({ name: 'OutlineLagBucket', path: tempBucket, mode: 'auto-merge' });
    const s = await series.createSeries({ name: 'Outline Lag Series', logline: 'A' });
    await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
    seedOutline(s.id);
    const exp = await exporter.exportSeries(s.id, bucket.id);
    const outlineFile = join(tempBucket, 'records', 'outlines', `${s.id}.json`);
    expect(existsSync(outlineFile)).toBe(true);

    // Manifest + series arrive before the outline file (cloud relay reorders).
    const stashed = readFileSync(outlineFile, 'utf-8');
    rmSync(outlineFile);
    await series.deleteSeries(s.id);
    simulateRemoteSender(tempBucket, exp.filename);

    const r1 = await importer.processManifest(bucket.id, exp.filename);
    expect(r1.pending).toBe(true);
    expect(r1.outcome.pendingOutlines).toContain(s.id);

    writeFileSync(outlineFile, stashed);
    const r2 = await importer.processManifest(bucket.id, exp.filename);
    expect(r2.pending).toBeFalsy();
    expect((await reverseOutline.getStoredOutline(s.id)).status).toBe('complete');
  });

it('keeps a manifest retryable when the bundled outline merge fails (no silent drop)', async () => {
    const bucket = await buckets.createBucket({ name: 'OutlineFailBucket', path: tempBucket, mode: 'auto-merge' });
    const s = await series.createSeries({ name: 'Outline Fail Series', logline: 'A' });
    await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
    seedOutline(s.id);
    const exp = await exporter.exportSeries(s.id, bucket.id);
    await series.deleteSeries(s.id);

    const spy = vi.spyOn(reverseOutline, 'mergeOutlineFromSync').mockRejectedValueOnce(new Error('disk full'));
    simulateRemoteSender(tempBucket, exp.filename);
    const r1 = await importer.processManifest(bucket.id, exp.filename);
    expect(r1.pending).toBe(true);
    expect(r1.outcome.pendingOutlineMergeFailures).toContain(s.id);
    spy.mockRestore();

    const r2 = await importer.processManifest(bucket.id, exp.filename);
    expect(r2.pending).toBeFalsy();
    expect((await reverseOutline.getStoredOutline(s.id)).status).toBe('complete');
  });

it('keeps a manifest pending when a declared review file has not synced yet (out-of-order delivery)', async () => {
    const bucket = await buckets.createBucket({ name: 'ReviewLagBucket', path: tempBucket, mode: 'auto-merge' });
    const s = await series.createSeries({ name: 'Review Lag Series', logline: 'A' });
    await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
    await manuscriptReview.seedReviewFromFindings(s.id, [
      { problem: 'Act II sags', severity: 'medium', anchorQuote: 'the road', issueNumber: 1 },
    ]);
    const exp = await exporter.exportSeries(s.id, bucket.id);
    const reviewFile = join(tempBucket, 'records', 'reviews', `${s.id}.json`);
    expect(existsSync(reviewFile)).toBe(true);

    // Simulate the manifest + series arriving before the review file (cloud
    // relay delivers files out of order): stash the review file aside.
    const stashed = readFileSync(reviewFile, 'utf-8');
    rmSync(reviewFile);
    await series.deleteSeries(s.id);
    simulateRemoteSender(tempBucket, exp.filename);

    const r1 = await importer.processManifest(bucket.id, exp.filename);
    // The manifest declared the review (reviewRefs), so the importer must wait
    // — NOT markProcessed and drop it.
    expect(r1.pending).toBe(true);
    expect(r1.outcome.pendingReviews).toContain(s.id);

    // The review file lands → reprocess → it merges.
    writeFileSync(reviewFile, stashed);
    const r2 = await importer.processManifest(bucket.id, exp.filename);
    expect(r2.pending).toBeFalsy();
    const restored = await manuscriptReview.getReview(s.id);
    expect(restored.comments).toHaveLength(1);
  });

it('ignores a stale review file the manifest did not declare (no resurrection of cleared comments)', async () => {
    const bucket = await buckets.createBucket({ name: 'StaleReviewBucket', path: tempBucket, mode: 'auto-merge' });
    const s = await series.createSeries({ name: 'Stale Review Series', logline: 'A' });
    await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
    // Export with NO review → manifest declares reviewRefs: [] and writes no file.
    const exp = await exporter.exportSeries(s.id, bucket.id);
    // Simulate a lingering stale review file from an earlier export (the
    // exporter writes but never deletes review files).
    mkdirSync(join(tempBucket, 'records', 'reviews'), { recursive: true });
    writeFileSync(
      join(tempBucket, 'records', 'reviews', `${s.id}.json`),
      JSON.stringify({ schemaVersion: 1, comments: [{ id: 'mrc-stale', problem: 'old note', status: 'open', updatedAt: '2026-06-02T00:00:00Z' }] }),
    );
    await series.deleteSeries(s.id);
    simulateRemoteSender(tempBucket, exp.filename);
    await importer.processManifest(bucket.id, exp.filename);
    // The manifest declared no review, so the lingering file must NOT be merged.
    const after = await manuscriptReview.getReview(s.id);
    expect(after.comments).toHaveLength(0);
  });

it('keeps a manifest pending when a declared review file is present but unparseable', async () => {
    const bucket = await buckets.createBucket({ name: 'CorruptReviewBucket', path: tempBucket, mode: 'auto-merge' });
    const s = await series.createSeries({ name: 'Corrupt Review Series', logline: 'A' });
    await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
    await manuscriptReview.seedReviewFromFindings(s.id, [
      { problem: 'Act II sags', severity: 'medium', anchorQuote: 'the road', issueNumber: 1 },
    ]);
    const exp = await exporter.exportSeries(s.id, bucket.id);
    const reviewFile = join(tempBucket, 'records', 'reviews', `${s.id}.json`);
    const good = readFileSync(reviewFile, 'utf-8');
    // Simulate a half-synced (truncated) file: present on disk but not valid JSON.
    writeFileSync(reviewFile, good.slice(0, Math.floor(good.length / 2)));
    await series.deleteSeries(s.id);
    simulateRemoteSender(tempBucket, exp.filename);

    const r1 = await importer.processManifest(bucket.id, exp.filename);
    expect(r1.pending).toBe(true);
    expect(r1.outcome.pendingReviews).toContain(s.id);

    // The full file finishes syncing → reprocess → it merges.
    writeFileSync(reviewFile, good);
    const r2 = await importer.processManifest(bucket.id, exp.filename);
    expect(r2.pending).toBeFalsy();
    expect((await manuscriptReview.getReview(s.id)).comments).toHaveLength(1);
  });

it('promoteInboxItem keeps the inbox row when a record insert fails', async () => {
    const bucket = await buckets.createBucket({ name: 'PromoteRecordFailBucket', path: tempBucket, mode: 'inbox' });
    const universe = await universeSvc.createUniverse({ name: 'Promote Record Retry' });
    const exp = await exporter.exportUniverse(universe.id, bucket.id);
    await universeSvc.deleteUniverse(universe.id);
    simulateRemoteSender(tempBucket, exp.filename);
    await importer.processManifest(bucket.id, exp.filename);

    const spy = vi.spyOn(universeSvc, 'insertUniverseWithId').mockRejectedValueOnce(new Error('simulated disk failure'));
    try {
      await expect(importer.promoteInboxItem(bucket.id, exp.manifestId)).rejects.toMatchObject({
        code: 'SHARING_RECORD_IMPORT_FAILED',
        pendingRecordImportFailures: [`universe:${universe.id}`],
      });
      expect(await importer.listInbox(bucket.id)).toMatchObject([{ manifestId: exp.manifestId }]);
      await expect(universeSvc.getUniverse(universe.id)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }

    await expect(importer.promoteInboxItem(bucket.id, exp.manifestId)).resolves.toMatchObject({ promoted: true });
    expect(await universeSvc.getUniverse(universe.id)).toMatchObject({ name: universe.name });
    expect(await importer.listInbox(bucket.id)).toEqual([]);
  });

it('promoteInboxItem keeps the inbox row when the bundled review merge fails', async () => {
    const bucket = await buckets.createBucket({ name: 'PromoteFailBucket', path: tempBucket, mode: 'inbox' });
    const s = await series.createSeries({ name: 'Promote Fail Series', logline: 'A' });
    await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
    await manuscriptReview.seedReviewFromFindings(s.id, [
      { problem: 'Act II sags', severity: 'medium', anchorQuote: 'the road', issueNumber: 1 },
    ]);
    const exp = await exporter.exportSeries(s.id, bucket.id);
    simulateRemoteSender(tempBucket, exp.filename);
    await importer.processManifest(bucket.id, exp.filename); // queues to inbox
    expect(await importer.listInbox(bucket.id)).toHaveLength(1);

    // Force a transient review-merge failure during the manual promote.
    const spy = vi.spyOn(manuscriptReview, 'mergeReviewFromSync').mockRejectedValueOnce(new Error('disk full'));
    await expect(importer.promoteInboxItem(bucket.id, exp.manifestId)).rejects.toMatchObject({
      code: 'SHARING_REVIEW_MERGE_FAILED',
    });
    spy.mockRestore();
    // Inbox row preserved so the user can re-promote.
    expect(await importer.listInbox(bucket.id)).toHaveLength(1);

    // Re-promote now succeeds and the review lands.
    await importer.promoteInboxItem(bucket.id, exp.manifestId);
    expect((await manuscriptReview.getReview(s.id)).comments).toHaveLength(1);
  });

it('promoteInboxItem keeps the inbox row when the bundled outline merge fails', async () => {
    const bucket = await buckets.createBucket({ name: 'PromoteOutlineFailBucket', path: tempBucket, mode: 'inbox' });
    const s = await series.createSeries({ name: 'Promote Outline Fail Series', logline: 'A' });
    await issues.createIssue({ seriesId: s.id, title: 'Issue 1' });
    seedOutline(s.id);
    const exp = await exporter.exportSeries(s.id, bucket.id);
    simulateRemoteSender(tempBucket, exp.filename);
    await importer.processManifest(bucket.id, exp.filename); // queues to inbox
    expect(await importer.listInbox(bucket.id)).toHaveLength(1);

    // Force a transient outline-merge failure during the manual promote.
    const spy = vi.spyOn(reverseOutline, 'mergeOutlineFromSync').mockRejectedValueOnce(new Error('disk full'));
    await expect(importer.promoteInboxItem(bucket.id, exp.manifestId)).rejects.toMatchObject({
      code: 'SHARING_OUTLINE_MERGE_FAILED',
    });
    spy.mockRestore();
    // Inbox row preserved so the user can re-promote.
    expect(await importer.listInbox(bucket.id)).toHaveLength(1);

    // Re-promote now succeeds and the outline lands.
    await importer.promoteInboxItem(bucket.id, exp.manifestId);
    expect((await reverseOutline.getStoredOutline(s.id)).status).toBe('complete');
  });
});
