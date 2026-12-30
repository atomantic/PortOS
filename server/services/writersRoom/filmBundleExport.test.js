import { PassThrough } from 'node:stream';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-film-bundle-export-' });
const hooks = vi.hoisted(() => ({
  onOpen: null,
  onLstat: null,
}));

vi.mock('node:fs/promises', async original => {
  const actual = await original();
  return {
    ...actual,
    open: async (path, ...rest) => {
      if (hooks.onOpen) await hooks.onOpen(path, actual);
      return actual.open(path, ...rest);
    },
    lstat: async (path, ...rest) => {
      if (hooks.onLstat) await hooks.onLstat(path, actual);
      return actual.lstat(path, ...rest);
    },
  };
});
vi.mock('../../lib/fileUtils.js', async original => makeProxy(await original()));
vi.mock('../../lib/paths.js', async original => makeProxy(await original()));
vi.mock('../instances.js', async original => mockNoPeers(await original()));
vi.mock('../sharing/peerSync.js', async original => mockNoPeerSync(await original()));
vi.mock('../catalogDB/facets.js', () => ({
  exportSliceForRef: vi.fn(async (_kind, id) => ({ version: 1, ref: { kind: 'work', id }, ingredients: [] })),
}));

const { PATHS } = await import('../../lib/fileUtils.js');
const { queueWorkWrite } = await import('./_shared.js');
const { createWork, ensureWorkMediaCollection, saveDraftBody, snapshotDraft } = await import('./local.js');
const { addItem } = await import('../mediaCollections.js');
const historyModule = await import('../videoGen/history.js');
const { readFilmBundleArchive } = await import('./filmBundleArchive.js');
const { withStagedBundleExport } = await import('../../lib/projectBundles/stagedBundleExport.js');
const { exportFilmBundle, streamFilmBundle } = await import('./filmBundleExport.js');

function createMockResponse() {
  const stream = new PassThrough();
  const headers = new Map();
  stream.set = (name, value) => { headers.set(name.toLowerCase(), value); };
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  return { res: stream, headers, buffer: () => Buffer.concat(chunks) };
}

afterEach(() => {
  hooks.onOpen = null;
  hooks.onLstat = null;
  vi.restoreAllMocks();
});
afterAll(cleanup);

describe('filmBundleExport lock split and bounded parallel I/O', () => {
  it('invokes readHistorySnapshot at most once per export instead of calling getHistoryItem per video', async () => {
    await Promise.all([PATHS.videos, PATHS.videoThumbnails].map(dir => mkdir(dir, { recursive: true })));
    const historyRows = [];
    for (let i = 0; i < 6; i++) {
      const id = `vid-${i}`;
      const filename = `clip-${i}.mp4`;
      const thumbnail = `thumb-${i}.png`;
      await writeFile(join(PATHS.videos, filename), `video-bytes-${i}`);
      await writeFile(join(PATHS.videoThumbnails, thumbnail), `thumb-bytes-${i}`);
      historyRows.push({ id, filename, thumbnail, createdAt: '2026-01-01T00:00:00.000Z' });
    }
    await historyModule.saveHistory(historyRows);

    const work = await createWork({ title: 'Video History Batch Film', kind: 'screenplay' });
    const collection = await ensureWorkMediaCollection(work.id);
    for (const row of historyRows) {
      await addItem(collection.id, { kind: 'video', ref: row.id });
    }

    const readSnapshotSpy = vi.spyOn(historyModule, 'readHistorySnapshot');
    const getItemSpy = vi.spyOn(historyModule, 'getHistoryItem');

    const zip = await exportFilmBundle(work.id);
    expect(readSnapshotSpy).toHaveBeenCalledTimes(1);
    expect(getItemSpy).not.toHaveBeenCalled();

    const { manifest } = readFilmBundleArchive(zip);
    expect(manifest.project.videoHistory.map(row => row.id)).toEqual(historyRows.map(row => row.id));
    expect(manifest.assets.map(asset => `${asset.area}/${asset.filename}`)).toEqual(
      historyRows.flatMap(row => [`videos/${row.filename}`, `videoThumbnails/${row.thumbnail}`]),
    );

    readSnapshotSpy.mockClear();
    const { res } = createMockResponse();
    await streamFilmBundle(work.id, res);
    expect(readSnapshotSpy).toHaveBeenCalledTimes(1);
    expect(getItemSpy).not.toHaveBeenCalled();
  });

  it('releases queueWorkWrite before Phase 2 media staging so concurrent work writes do not wait for media copies', async () => {
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'lock-test.png'), 'fictional image bytes');
    const work = await createWork({ title: 'Concurrent Lock Film', kind: 'screenplay' });
    await saveDraftBody(work.id, 'INT. ROOM\n[[SHOT s1 3s]]\n[[TAKE lock-test.png]]\nScene.');

    let enteredStaging;
    const stagingStarted = new Promise(resolve => { enteredStaging = resolve; });
    let releaseStaging;
    const stagingGate = new Promise(resolve => { releaseStaging = resolve; });

    hooks.onOpen = async path => {
      if (String(path).endsWith('lock-test.png')) {
        enteredStaging();
        await stagingGate;
      }
    };

    const exportPromise = exportFilmBundle(work.id);
    await stagingStarted;

    let writeCompletedWhileStagingPaused = false;
    await queueWorkWrite(work.id, async () => {
      writeCompletedWhileStagingPaused = true;
    });
    expect(writeCompletedWhileStagingPaused).toBe(true);

    releaseStaging();
    const zip = await exportPromise;
    expect(readFilmBundleArchive(zip).manifest.assets.some(asset => asset.filename === 'lock-test.png')).toBe(true);
  });

  it('produces identical manifest fields and asset ordering under sequential and parallel concurrency', async () => {
    await Promise.all([PATHS.images, PATHS.videos, PATHS.videoThumbnails].map(dir => mkdir(dir, { recursive: true })));
    const imageNames = Array.from({ length: 12 }, (_, i) => `frame-${String(i).padStart(2, '0')}.png`);
    await Promise.all(imageNames.map(async (name, i) => {
      await writeFile(join(PATHS.images, name), `image-payload-${i}`);
      if (i % 3 === 0) {
        await writeFile(join(PATHS.images, `${name.slice(0, -4)}.metadata.json`), JSON.stringify({ prompt: `prompt-${i}` }));
      }
    }));

    const work = await createWork({ title: 'Deterministic Order Film', kind: 'screenplay' });
    const takesBody = imageNames.slice(0, 6).map((name, i) => `[[SHOT s${i} 2s]]\n[[TAKE ${name}]]`).join('\n');
    await saveDraftBody(work.id, `INT. STAGE\n${takesBody}\nFirst.`);
    await snapshotDraft(work.id, { label: 'Second' });
    const takesBody2 = imageNames.slice(6).map((name, i) => `[[SHOT s${i + 6} 2s]]\n[[TAKE ${name}]]`).join('\n');
    await saveDraftBody(work.id, `INT. STAGE\n${takesBody2}\nSecond.`);

    const serialZip = await exportFilmBundle(work.id, { concurrency: 1 });
    const parallelZip = await exportFilmBundle(work.id, { concurrency: 8 });

    const serialManifest = readFilmBundleArchive(serialZip).manifest;
    const parallelManifest = readFilmBundleArchive(parallelZip).manifest;
    expect(parallelManifest).toEqual(serialManifest);
    expect(parallelManifest.assets.map(asset => asset.filename)).toEqual(imageNames);
  });

  it('enforces maxMediaBytes and TOTAL_LIMIT with HTTP 413 under concurrent staging', async () => {
    await mkdir(PATHS.images, { recursive: true });
    const files = ['budget-0.png', 'budget-1.png', 'budget-2.png', 'budget-3.png'];
    const payload = Buffer.alloc(100, 0x41);
    await Promise.all(files.map(name => writeFile(join(PATHS.images, name), payload)));

    const work = await createWork({ title: 'Budget Film', kind: 'screenplay' });
    await saveDraftBody(work.id, `INT. ROOM\n${files.map((name, i) => `[[SHOT s${i} 2s]]\n[[TAKE ${name}]]`).join('\n')}`);

    await expect(exportFilmBundle(work.id, { maxMediaBytes: 250, concurrency: 4 }))
      .rejects.toMatchObject({ status: 413, code: 'FILM_BUNDLE_EXPORT' });

    const { res } = createMockResponse();
    await expect(streamFilmBundle(work.id, res, { maxMediaBytes: 250, concurrency: 4 }))
      .rejects.toMatchObject({ status: 413, code: 'BUNDLE_EXPORT_FAILED' });

    await expect(withStagedBundleExport(async ({ snapshot }) => {
      await Promise.all(files.map(name => snapshot(join(PATHS.images, name))));
    }, { totalLimit: 250 })).rejects.toMatchObject({ status: 413, code: 'BUNDLE_EXPORT_FAILED' });
  });

  it('fails cleanly when a media file is deleted or modified during Phase 2 staging', async () => {
    await mkdir(PATHS.images, { recursive: true });
    const deletedPath = join(PATHS.images, 'vanish.png');
    const mutatedPath = join(PATHS.images, 'mutate.png');
    await writeFile(deletedPath, 'initial-vanish');
    await writeFile(mutatedPath, 'initial-mutate');

    const workDeleted = await createWork({ title: 'Vanish Film', kind: 'screenplay' });
    await saveDraftBody(workDeleted.id, 'INT. ROOM\n[[SHOT s1 2s]]\n[[TAKE vanish.png]]');

    // Delete right before Phase 2 readFileSnapshot opens the file (after assertBundleMedia passed).
    let unlinked = false;
    hooks.onOpen = async path => {
      if (!unlinked && String(path) === deletedPath) {
        unlinked = true;
        await unlink(deletedPath);
      }
    };
    await expect(exportFilmBundle(workDeleted.id)).rejects.toMatchObject({
      status: 409,
      code: 'FILM_BUNDLE_EXPORT',
      message: expect.stringContaining('missing'),
    });

    // Recreate for streamFilmBundle deletion test during Phase 2 staging.
    await writeFile(deletedPath, 'initial-vanish-2');
    unlinked = false;
    const { res: resDeleted } = createMockResponse();
    await expect(streamFilmBundle(workDeleted.id, resDeleted)).rejects.toMatchObject({
      status: 500,
      code: 'BUNDLE_EXPORT_FAILED',
      message: expect.stringContaining('missing'),
    });

    // Modify file size/content between lstat and open in Phase 2.
    const workMutated = await createWork({ title: 'Mutate Film', kind: 'screenplay' });
    await saveDraftBody(workMutated.id, 'INT. ROOM\n[[SHOT s1 2s]]\n[[TAKE mutate.png]]');
    let mutated = false;
    hooks.onOpen = async path => {
      if (!mutated && String(path) === mutatedPath) {
        mutated = true;
        await writeFile(mutatedPath, 'mutated-payload-with-different-length');
      }
    };
    await expect(exportFilmBundle(workMutated.id)).rejects.toMatchObject({
      status: 409,
      code: 'FILM_BUNDLE_EXPORT',
      message: expect.stringContaining('changed'),
    });

    mutated = false;
    const { res: resMutated } = createMockResponse();
    await expect(streamFilmBundle(workMutated.id, resMutated)).rejects.toMatchObject({
      status: 409,
      code: 'BUNDLE_EXPORT_FAILED',
      message: expect.stringContaining('changed'),
    });
  });

  it('propagates AbortSignal to stop pending Phase 2 staging workers immediately', async () => {
    await mkdir(PATHS.images, { recursive: true });
    const files = Array.from({ length: 16 }, (_, i) => `abort-${i}.png`);
    await Promise.all(files.map((name, i) => writeFile(join(PATHS.images, name), `payload-${i}`)));

    const work = await createWork({ title: 'Abort Film', kind: 'screenplay' });
    await saveDraftBody(work.id, `INT. ROOM\n${files.map((name, i) => `[[SHOT s${i} 2s]]\n[[TAKE ${name}]]`).join('\n')}`);

    const abort = new AbortController();
    let openedMedia = 0;
    hooks.onOpen = async path => {
      if (String(path).includes('abort-')) {
        openedMedia += 1;
        if (openedMedia === 1) abort.abort();
      }
    };

    const { res } = createMockResponse();
    await expect(streamFilmBundle(work.id, res, { signal: abort.signal, concurrency: 2 })).rejects.toMatchObject({ name: 'AbortError' });
    expect(openedMedia).toBeLessThan(files.length);
  });
});
