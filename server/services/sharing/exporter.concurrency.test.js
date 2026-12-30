/**
 * Concurrency regression tests for Share Bucket exporter (`exporter.js`).
 * Verifies that single exports cap in-flight asset work at ASSET_EXPORT_CONCURRENCY (4),
 * batch exports (`exportByKind`) cap total in-flight asset work at
 * BATCH_EXPORT_CONCURRENCY * ASSET_EXPORT_CONCURRENCY (8), and manifest contents
 * and asset ordering remain deterministic.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy, mockNoPeers, mockNoPeerSync, mockTestIdentity } from '../../lib/mockPathsDataRoot.js';
import { pngBytes, sha256Hex } from './integration.testFixtures.js';

const tempRoot = mkdtempSync(join(tmpdir(), 'portos-exporter-concurrency-data-'));
let tempBucket;

const exportTracker = vi.hoisted(() => ({
  inFlight: 0,
  maxInFlight: 0,
  calls: 0,
  delayMs: 20,
  reset() {
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.calls = 0;
  },
}));

const fixtures = vi.hoisted(() => ({
  bucket: null,
  seriesById: new Map(),
  issuesBySeriesId: new Map(),
  universesById: new Map(),
  collectionsByUniverseId: new Map(),
  collectionsBySeriesId: new Map(),
  jobsById: new Map(),
  reset() {
    this.seriesById.clear();
    this.issuesBySeriesId.clear();
    this.universesById.clear();
    this.collectionsByUniverseId.clear();
    this.collectionsBySeriesId.clear();
    this.jobsById.clear();
  },
}));

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => tempRoot });
});

vi.mock('../../lib/sharing/withoutLocation.js', () => ({
  withoutLocation: vi.fn(async (sourcePath) => {
    exportTracker.calls += 1;
    exportTracker.inFlight += 1;
    exportTracker.maxInFlight = Math.max(exportTracker.maxInFlight, exportTracker.inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, exportTracker.delayMs));
      return sourcePath;
    } finally {
      exportTracker.inFlight -= 1;
    }
  }),
}));

vi.mock('./buckets.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getBucket: vi.fn(async () => fixtures.bucket),
  };
});

vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../instanceIdentity.js', () => mockTestIdentity({
  getInstanceId: () => Promise.resolve('test-instance-id'),
}));
vi.mock('./peerSync.js', () => mockNoPeerSync());
vi.mock('../settings.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock('../pipeline/series.js', () => ({
  getSeries: vi.fn(async (id) => fixtures.seriesById.get(id)),
}));
vi.mock('../pipeline/issues.js', () => ({
  listIssuesForSeries: vi.fn(async (id) => fixtures.issuesBySeriesId.get(id) || []),
}));
vi.mock('../pipeline/manuscriptReview.js', () => ({
  getReview: vi.fn(async () => null),
}));
vi.mock('../pipeline/reverseOutline.js', () => ({
  getStoredOutline: vi.fn(async () => null),
}));
vi.mock('../universeBuilder.js', () => ({
  getUniverse: vi.fn(async (id) => fixtures.universesById.get(id) || null),
}));
vi.mock('../mediaCollections.js', () => ({
  findCollectionByUniverseId: vi.fn(async (id) => fixtures.collectionsByUniverseId.get(id) || null),
  findCollectionBySeriesId: vi.fn(async (id) => fixtures.collectionsBySeriesId.get(id) || null),
}));
vi.mock('../mediaJobQueue/index.js', () => ({
  getJob: vi.fn((id) => fixtures.jobsById.get(id) || null),
}));

const { exportSeries, exportUniverse, exportMedia, exportByKind } = await import('./exporter.js');
const { bucketBlobPath } = await import('./buckets.js');

function seedImage(filename, label = filename) {
  const bytes = pngBytes(label);
  writeFileSync(join(tempRoot, 'images', filename), bytes);
  return sha256Hex(bytes);
}

function seedVideo(filename, label = filename) {
  const bytes = Buffer.from(`fake-mp4-${label}`);
  writeFileSync(join(tempRoot, 'videos', filename), bytes);
  return sha256Hex(bytes);
}

function seedImageRef(filename, label = filename) {
  const bytes = pngBytes(`ref-${label}`);
  writeFileSync(join(tempRoot, 'image-refs', filename), bytes);
  return sha256Hex(bytes);
}

function readManifest(filename) {
  return JSON.parse(readFileSync(join(tempBucket, 'manifests', filename), 'utf8'));
}

describe('exporter bounded concurrency', () => {
  beforeEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(join(tempRoot, 'images'), { recursive: true });
    mkdirSync(join(tempRoot, 'videos'), { recursive: true });
    mkdirSync(join(tempRoot, 'image-refs'), { recursive: true });
    tempBucket = mkdtempSync(join(tmpdir(), 'portos-exporter-concurrency-bucket-'));
    fixtures.reset();
    fixtures.bucket = { id: 'bkt-concurrency', name: 'Concurrency Bucket', path: tempBucket };
    exportTracker.reset();
  });

  afterEach(() => {
    rmSync(tempBucket, { recursive: true, force: true });
  });

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('bounds exportSeries asset concurrency to 4 and preserves group ordering in manifest', async () => {
    const jobIds = ['job-01', 'job-02', 'job-03'];
    const expectedRefs = [];

    for (const id of jobIds) {
      const filename = `${id}.png`;
      const hash = seedImage(filename);
      fixtures.jobsById.set(id, {
        id,
        kind: 'image',
        owner: 'owner-1',
        status: 'completed',
        completedAt: '2026-01-01T00:00:00.000Z',
        params: { prompt: `prompt-${id}` },
        result: { filename },
      });
      expectedRefs.push({ kind: 'image', ref: filename, hash });
    }

    const directImages = ['img-01.png', 'img-02.png', 'img-03.png', 'img-04.png'];
    for (const name of directImages) {
      expectedRefs.push({ kind: 'image', ref: name, hash: seedImage(name) });
    }

    const directVideos = ['vid-01.mp4', 'vid-02.mp4'];
    for (const name of directVideos) {
      expectedRefs.push({ kind: 'video', ref: name, hash: seedVideo(name) });
    }

    const directImageRefs = ['sheet-01.png', 'sheet-02.png', 'sheet-03.png'];
    for (const name of directImageRefs) {
      expectedRefs.push({ kind: 'image-ref', ref: name, hash: seedImageRef(name) });
    }

    fixtures.seriesById.set('ser-01', {
      id: 'ser-01',
      title: 'Bounded Series',
      importDraft: true,
      covers: jobIds.map((imageJobId) => ({ imageJobId })),
      imageRefs: directImages,
      clips: directVideos.map((v) => ({ videoPath: `/local/videos/${v}` })),
      characters: directImageRefs.map((filename, i) => ({
        id: `chr-${i}`,
        referenceSheetImageRef: filename,
      })),
    });

    const result = await exportSeries('ser-01', fixtures.bucket.id);
    const manifest = readManifest(result.filename);

    expect(exportTracker.maxInFlight).toBeGreaterThan(1);
    expect(exportTracker.maxInFlight).toBeLessThanOrEqual(4);
    expect(manifest.recordIds).toEqual(['ser-01']);
    expect(manifest.assetRefs).toEqual(expectedRefs);

    // Cached re-export verifies blobs via async access without re-copying.
    exportTracker.reset();
    await exportSeries('ser-01', fixtures.bucket.id);
    expect(exportTracker.calls).toBe(0);

    // Removing one cached blob triggers async access miss and re-copies only that blob.
    unlinkSync(bucketBlobPath(tempBucket, expectedRefs[0].hash));
    await exportSeries('ser-01', fixtures.bucket.id);
    expect(exportTracker.calls).toBe(1);
  });

  it('bounds exportUniverse asset concurrency to 4 and preserves manifest order', async () => {
    const expectedRefs = [];
    const jobIds = ['ujob-01', 'ujob-02'];
    for (const id of jobIds) {
      const filename = `${id}.png`;
      const hash = seedImage(filename);
      fixtures.jobsById.set(id, {
        id,
        kind: 'image',
        owner: null,
        status: 'completed',
        completedAt: '2026-01-01T00:00:00.000Z',
        params: { prompt: id },
        result: { filename },
      });
      expectedRefs.push({ kind: 'image', ref: filename, hash });
    }

    const directImages = ['uimg-01.png', 'uimg-02.png', 'uimg-03.png', 'uimg-04.png'];
    for (const name of directImages) {
      expectedRefs.push({ kind: 'image', ref: name, hash: seedImage(name) });
    }

    const collVideos = ['uvid-01.mp4', 'uvid-02.mp4'];
    for (const name of collVideos) {
      expectedRefs.push({ kind: 'video', ref: name, hash: seedVideo(name) });
    }

    const sheets = ['usheet-01.png', 'usheet-02.png'];
    for (const name of sheets) {
      expectedRefs.push({ kind: 'image-ref', ref: name, hash: seedImageRef(name) });
    }

    fixtures.universesById.set('uni-01', {
      id: 'uni-01',
      name: 'Bounded Universe',
      artwork: jobIds.map((imageJobId) => ({ imageJobId })),
      imageRefs: directImages,
      characters: sheets.map((filename, i) => ({ id: `chr-${i}`, referenceSheetImageRef: filename })),
    });
    fixtures.collectionsByUniverseId.set('uni-01', {
      id: 'col-01',
      universeId: 'uni-01',
      name: 'Universe Collection',
      items: collVideos.map((ref) => ({ kind: 'video', ref })),
    });

    const result = await exportUniverse('uni-01', fixtures.bucket.id);
    const manifest = readManifest(result.filename);

    expect(exportTracker.maxInFlight).toBeGreaterThan(1);
    expect(exportTracker.maxInFlight).toBeLessThanOrEqual(4);
    expect(manifest.recordIds).toEqual(['uni-01']);
    expect(manifest.assetRefs).toEqual(expectedRefs);
  });

  it('bounds exportMedia asset concurrency to 4 and preserves item order', async () => {
    const items = [];
    const expectedRefs = [];
    for (let i = 0; i < 10; i++) {
      if (i % 2 === 0) {
        const filename = `media-img-${String(i).padStart(2, '0')}.png`;
        expectedRefs.push({ kind: 'image', ref: filename, hash: seedImage(filename) });
        items.push({ kind: 'image', ref: filename });
      } else {
        const filename = `media-vid-${String(i).padStart(2, '0')}.mp4`;
        expectedRefs.push({ kind: 'video', ref: filename, hash: seedVideo(filename) });
        items.push({ kind: 'video', ref: filename });
      }
    }

    const result = await exportMedia(items, fixtures.bucket.id);
    const manifest = readManifest(result.filename);

    expect(exportTracker.maxInFlight).toBeGreaterThan(1);
    expect(exportTracker.maxInFlight).toBeLessThanOrEqual(4);
    expect(manifest.assetRefs).toEqual(expectedRefs);

    const emptyResult = await exportMedia([], fixtures.bucket.id);
    expect(emptyResult.assetCount).toBe(0);
  });

  it('bounds exportByKind (series) peak in-flight ops to 8 (2x4) and preserves id order', async () => {
    const seriesIds = ['ser-batch-1', 'ser-batch-2', 'ser-batch-3', 'ser-batch-4'];
    for (const sid of seriesIds) {
      const imageRefs = Array.from({ length: 6 }, (_, i) => {
        const filename = `${sid}-img-${i}.png`;
        seedImage(filename);
        return filename;
      });
      fixtures.seriesById.set(sid, { id: sid, title: sid, imageRefs });
    }

    const { exports } = await exportByKind({ kind: 'series', ids: seriesIds, bucketId: fixtures.bucket.id });

    expect(exportTracker.maxInFlight).toBeGreaterThan(4);
    expect(exportTracker.maxInFlight).toBeLessThanOrEqual(8);
    expect(exports).toHaveLength(seriesIds.length);
    expect(exports.map((e) => readManifest(e.filename).recordIds[0])).toEqual(seriesIds);
  });

  it('bounds exportByKind (universe) peak in-flight ops to 8 (2x4) and preserves id order', async () => {
    const universeIds = ['uni-batch-1', 'uni-batch-2', 'uni-batch-3', 'uni-batch-4'];
    for (const uid of universeIds) {
      const imageRefs = Array.from({ length: 6 }, (_, i) => {
        const filename = `${uid}-img-${i}.png`;
        seedImage(filename);
        return filename;
      });
      fixtures.universesById.set(uid, { id: uid, name: uid, imageRefs });
    }

    const { exports } = await exportByKind({ kind: 'universe', ids: universeIds, bucketId: fixtures.bucket.id });

    expect(exportTracker.maxInFlight).toBeGreaterThan(4);
    expect(exportTracker.maxInFlight).toBeLessThanOrEqual(8);
    expect(exports).toHaveLength(universeIds.length);
    expect(exports.map((e) => readManifest(e.filename).recordIds[0])).toEqual(universeIds);
  });
});
