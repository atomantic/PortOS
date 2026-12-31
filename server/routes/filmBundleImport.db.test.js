import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, openAsBlob } from 'node:fs';
import { mkdir, open, readFile, readdir, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright-core';
import { resolveTestChrome } from '../../scripts/lib/testChrome.js';
import express from '../lib/http/index.js';
import sharp from 'sharp';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { createTempDataRoot, cleanupTempDataRoots, makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { checkHealth, close, ensureSchema, query } from '../lib/db.js';
import { createZip } from '../lib/zipWriter.js';
import { readZipArchive } from '../lib/zipArchive.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

const fixture = vi.hoisted(() => ({ root: '', importPg: false, failWork: false }));
vi.mock('../lib/paths.js', async original => {
  const actual = await original();
  const wrapped = makePathsProxy(actual, { dataRoot: () => fixture.root });
  const dynamic = new Proxy({}, { get: (_target, key) => wrapped.PATHS[key] });
  return { ...actual, PATHS: dynamic };
});
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => 'film-bundle-test', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../lib/pgFileFacade.js', async original => ({ ...await original(), isFileBackend: () => !fixture.importPg }));
vi.mock('../services/writersRoom/db.js', async original => {
  const actual = await original();
  return { ...actual, persistWorkTx: async (...args) => {
    const result = await actual.persistWorkTx(...args);
    if (fixture.failWork) throw new Error('injected failure after work insert');
    return result;
  } };
});
vi.mock('../services/writersRoom/local.js', async original => {
  const actual = await original();
  const readImported = async id => {
    const manifest = await (await import('../services/writersRoom/db.js')).readWork(id);
    if (!manifest) throw Object.assign(new Error('Work not found'), { status: 404, code: 'NOT_FOUND' });
    const { readFile: read } = await import('node:fs/promises');
    const { join: pathJoin } = await import('node:path');
    const body = await read(pathJoin(fixture.root, 'writers-room', 'works', id, 'drafts', `${manifest.activeDraftVersionId}.md`), 'utf8');
    return { manifest, body };
  };
  return { ...actual, getWork: async id => {
    if (!fixture.importPg) return actual.getWork(id);
    const work = await (await import('../services/writersRoom/db.js')).readWork(id);
    if (!work) throw Object.assign(new Error('Work not found'), { status: 404, code: 'NOT_FOUND' });
    return work;
  }, getWorkWithBody: async id => (fixture.importPg ? readImported(id) : actual.getWorkWithBody(id)),
  getWorkForEditor: async id => {
    if (!fixture.importPg) return actual.getWorkForEditor(id);
    const { manifest, body } = await readImported(id);
    return { ...manifest, activeDraftBody: body };
  } };
});
const subscribed = [];
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Film bundle import API', health.connected, health.error);
if (ready) await ensureSchema();
const roots = [];
const ids = [`cat-chr-${randomUUID()}`, `cat-chr-${randomUUID()}`, `cat-chr-${randomUUID()}`];
const [oldId, canonicalId, otherId] = ids;
const mergeId = `film-test-${randomUUID()}`;
const workIds = [];
const { PATHS } = await import('../lib/fileUtils.js');
const { registerSubscriptionAdapter, __resetSubscriptionAdapter } = await import('../services/sharing/recordEvents.js');
const { sanitizeCharacter } = await import('../lib/story/storyBible.js');
const { createWork, ensureWorkMediaCollection, saveDraftBody, snapshotDraft } = await import('../services/writersRoom/local.js');
const { addItem, getCollection, updateCollection } = await import('../services/mediaCollections.js');
const { createCharacter } = await import('../services/writersRoom/characters.js');
const { createPlace } = await import('../services/writersRoom/places.js');
const { createObject } = await import('../services/writersRoom/objects.js');
const { createIngredient } = await import('../services/catalogDB/ingredients.js');
const { linkIngredientToRef } = await import('../services/catalogDB/refs.js');
const { attachMedia } = await import('../services/catalogDB/media.js');
const { readFilmBundleArchive, writeFilmBundleArchive } = await import('../services/writersRoom/filmBundleArchive.js');
const { mutateVideoHistory, readHistorySnapshot } = await import('../services/videoGen/history.js');
const { findFfmpegWithLimiterLatency } = await import('../lib/ffmpeg/discovery.js');
const { runFfmpegProcess } = await import('../lib/ffmpeg/process.js');
const { probeVideoDuration } = await import('../lib/ffmpeg/probe.js');
const { sharedMediaKind, withoutLocation } = await import('../lib/sharing/withoutLocation.js');
const { default: routes } = await import('./writersRoom.js');
const { createImageGalleryHandlers } = await import('./imageGalleryRead.js');

afterAll(async () => {
  __resetSubscriptionAdapter();
  if (ready) {
    await query("DELETE FROM media_assets WHERE data->>'filmImportWorkId' = ANY($1)", [workIds]);
    await query('DELETE FROM writers_room_draft_versions WHERE work_id = ANY($1)', [workIds]);
    await query('DELETE FROM writers_room_works WHERE id = ANY($1)', [workIds]);
    await query('DELETE FROM catalog_ingredient_refs WHERE ref_kind = $1 AND ref_id = ANY($2)', ['work', workIds]);
    await query('DELETE FROM catalog_ingredient_media WHERE ingredient_id = ANY($1)', [ids]);
    await query('DELETE FROM catalog_ingredient_merges WHERE id = $1', [mergeId]);
    await query('DELETE FROM catalog_ingredient_revisions WHERE ingredient_id = ANY($1)', [ids]);
    await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [ids]);
    await close();
  }
  cleanupTempDataRoots();
  const { rm } = await import('node:fs/promises');
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
});

describe.skipIf(!ready)('Film bundle import against a clean destination and existing Catalog', () => {
  it('restores collection video history and playable media without replacing existing history', async () => {
    const bin = await findFfmpegWithLimiterLatency();
    if (!bin) return;
    const sourceRoot = createTempDataRoot('portos-film-video-source-');
    const destinationRoot = createTempDataRoot('portos-film-video-target-');
    roots.push(sourceRoot, destinationRoot);
    fixture.root = sourceRoot;
    await Promise.all([PATHS.videos, PATHS.videoThumbnails].map(path => mkdir(path, { recursive: true })));
    const filename = 'fictional-collection.mp4';
    expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'color=c=blue:s=16x16:r=2', '-t', '1', '-c:v', 'mpeg4', join(PATHS.videos, filename)] })).ok).toBe(true);
    const sourceBytes = await readFile(join(PATHS.videos, filename));
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    await writeFile(join(PATHS.videoThumbnails, 'fictional.png'), png);
    const sourceRow = { id: 'fictional-video', filename, thumbnail: 'fictional.png', prompt: 'A fictional blue frame',
      createdAt: '2026-01-01T00:00:00.000Z', durationSec: 1, externalProjectId: 'unresolved-source-project' };
    await mutateVideoHistory(rows => [...rows, sourceRow], { stampOrigin: false });
    const work = await createWork({ title: `Fictional collection video ${randomUUID()}`, kind: 'screenplay' });
    workIds.push(work.id);
    const collection = await ensureWorkMediaCollection(work.id);
    await addItem(collection.id, { kind: 'video', ref: sourceRow.id });
    await updateCollection(collection.id, { coverKey: `video:${sourceRow.id}` });
    const app = express();
    app.use(express.json());
    app.use('/api/writers-room', routes);
    app.get('/api/image-gen/gallery', createImageGalleryHandlers(async () => []).list);
    app.use('/data', express.static(destinationRoot));
    app.use(errorMiddleware);
    const server = await startLoopbackServer(app);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const exported = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle-stream`);
      expect(exported.status).toBe(200);
      const zip = Buffer.from(await exported.arrayBuffer());
      const legacy = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle`);
      const unpacked = readFilmBundleArchive(Buffer.from(await legacy.arrayBuffer()));
      const invalidManifest = structuredClone(unpacked.manifest);
      invalidManifest.project.videoHistory[0].filename = '../private.mp4';
      const invalidZip = writeFilmBundleArchive(invalidManifest, unpacked.bytesByHash);
      fixture.root = destinationRoot;
      const existing = { id: sourceRow.id, filename: 'unrelated.mp4', prompt: 'Different existing video', createdAt: '2026-02-01T00:00:00.000Z' };
      fixture.importPg = true;
      const upload = (bytes = zip) => { const form = new FormData(); form.append('file', new Blob([bytes]), 'film.zip'); return fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form }); };
      const historyFile = join(PATHS.data, 'video-history.json');
      await writeFile(historyFile, JSON.stringify([existing]));
      expect((await upload(invalidZip)).status).toBe(400);
      expect(JSON.parse(await readFile(historyFile, 'utf8'))).toEqual([existing]);
      expect(existsSync(PATHS.videos)).toBe(false);
      await writeFile(historyFile, '{"unexpected":"existing data"}');
      expect((await upload()).status).toBe(500);
      expect(await readFile(historyFile, 'utf8')).toBe('{"unexpected":"existing data"}');
      await writeFile(historyFile, JSON.stringify([existing]));
      fixture.failWork = true;
      expect((await upload()).status).toBe(500);
      const partial = await readHistorySnapshot();
      expect(partial).toHaveLength(2);
      expect(partial.find(row => row.id === existing.id)).toEqual(existing);
      fixture.failWork = false;
      const partialVideo = partial.find(row => row.id !== existing.id);
      await mutateVideoHistory(rows => rows.map(row => row.id === partialVideo.id ? { ...row, prompt: 'Unrelated changed record' } : row), { stampOrigin: false });
      expect((await upload()).status).toBe(409);
      expect((await readHistorySnapshot()).find(row => row.id === partialVideo.id).prompt).toBe('Unrelated changed record');
      await mutateVideoHistory(rows => rows.map(row => row.id === partialVideo.id ? partialVideo : row), { stampOrigin: false });
      const imported = await upload();
      const result = await imported.json();
      expect(imported.status, JSON.stringify(result)).toBe(201);
      workIds.push(result.work.id);
      const restored = await getCollection(result.work.mediaCollectionId);
      expect(restored.items).toHaveLength(1);
      expect(restored.items[0].ref).not.toBe(sourceRow.id);
      expect(restored.coverKey).toBe(`video:${restored.items[0].ref}`);
      const rows = await readHistorySnapshot();
      expect(rows).toHaveLength(2);
      expect(rows.find(row => row.id === existing.id)).toEqual(existing);
      const playback = rows.find(row => row.id === restored.items[0].ref);
      const gallery = await (await fetch(`${base}/api/image-gen/gallery?limit=20&media=true&kind=all&collectionId=${restored.id}`)).json();
      expect(gallery.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'video', data: expect.objectContaining({ id: playback.id }) })]));
      expect(playback).toMatchObject({ modelId: 'film-bundle', prompt: sourceRow.prompt });
      expect(playback.externalProjectId).toBeUndefined();
      expect(result.work.filmBundle.sourceVideoHistory).toEqual([sourceRow]);
      const media = await fetch(`${base}/data/videos/${playback.filename}`);
      expect(media.status).toBe(200);
      expect(Buffer.from(await media.arrayBuffer())).toEqual(sourceBytes);
      expect(await probeVideoDuration(join(PATHS.videos, playback.filename))).toBeCloseTo(1, 1);
      expect(await sharp(await readFile(join(PATHS.videoThumbnails, playback.thumbnail))).metadata()).toMatchObject({ width: 1, height: 1 });
      const retry = await upload();
      expect((await retry.json()).work.id).toBe(result.work.id);
      expect(await readHistorySnapshot()).toHaveLength(2);
      expect((await fetch(`${base}/api/writers-room/works/${result.work.id}/film-bundle-stream`)).status).toBe(200);
    } finally { fixture.failWork = false; fixture.importPg = false; await closeLoopbackServer(server); }
  }, 30000);

  it('leaves the filming location out when asked, also from media an earlier import retained', async () => {
    const bin = await findFfmpegWithLimiterLatency();
    if (!bin) return;
    const roomFor = name => { const root = createTempDataRoot(`portos-film-place-${name}-`); roots.push(root); fixture.root = root; return root; };
    const sourceRoot = roomFor('source');
    await Promise.all([PATHS.videos, PATHS.images].map(path => mkdir(path, { recursive: true })));
    const clip = join(PATHS.videos, 'phone.mp4'), photo = join(PATHS.images, 'phone.jpg');
    expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'color=c=blue:s=16x16:r=2', '-t', '1', '-c:v', 'mpeg4', '-metadata', 'location=+12.3456-045.6789/', clip] })).ok).toBe(true);
    await sharp({ create: { width: 8, height: 4, channels: 3, background: 'blue' } }).withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 34/1 56/1' } }).toFile(photo);
    const library = [await readFile(clip), await readFile(photo)];
    const work = await createWork({ title: `Fictional places ${randomUUID()}`, kind: 'screenplay' });
    workIds.push(work.id);
    await saveDraftBody(work.id, 'INT. FICTIONAL ROOM\n[[TAKE phone.mp4]]\n[[TAKE phone.jpg]]');
    const app = express();
    app.use('/api/writers-room', routes);
    app.use(errorMiddleware);
    const server = await startLoopbackServer(app);
    const base = `http://127.0.0.1:${server.address().port}/api/writers-room/works`;
    const namesPlace = async path => await withoutLocation(path, join(PATHS.data, `copy-${basename(path)}`), { kind: sharedMediaKind(path) }) !== path;
    const exportZip = async (id, query = '') => {
      const response = await fetch(`${base}/${id}/film-bundle-stream${query}`);
      expect(response.status, await response.clone().text()).toBe(200);
      return Buffer.from(await response.arrayBuffer());
    };
    const importInto = async (zip, name) => {
      roomFor(name);
      const form = new FormData(); form.append('file', new Blob([zip]), 'film.zip');
      const response = await fetch(`${base}/import-film-bundle`, { method: 'POST', body: form }), result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(201);
      workIds.push(result.work.id);
      const paths = result.work.filmBundle.media.map(item => join(PATHS[item.area], item.localFilename));
      return { id: result.work.id, located: await Promise.all(paths.map(namesPlace)) };
    };
    try {
      const exact = await exportZip(work.id), clean = await exportZip(work.id, '?locations=omit');
      expect([await readFile(clip), await readFile(photo)]).toEqual(library);
      fixture.importPg = true;
      const fromClean = await importInto(clean, 'clean');
      expect(fromClean.located).toEqual([false, false]);
      await exportZip(fromClean.id);
      const fromExact = await importInto(exact, 'exact');
      expect(fromExact.located).toEqual([true, true]);
      const cleaned = await exportZip(fromExact.id, '?locations=omit');
      expect((await importInto(cleaned, 'last')).located).toEqual([false, false]);
    } finally { fixture.importPg = false; fixture.root = sourceRoot; await closeLoopbackServer(server); }
  }, 30000);

  it('streams a large ZIP64 render through the endpoint and resumes after publication fails', async () => {
    const sourceRoot = createTempDataRoot('portos-film-large-source-');
    const destinationRoot = createTempDataRoot('portos-film-large-target-');
    roots.push(sourceRoot, destinationRoot);
    fixture.root = sourceRoot;
    const source = await createWork({ title: `Fictional large film ${randomUUID()}`, kind: 'screenplay' });
    workIds.push(source.id);
    await mkdir(PATHS.videos, { recursive: true });
    await mkdir(PATHS.imageRefs, { recursive: true });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    await writeFile(join(PATHS.imageRefs, 'fictional.png'), png);
    const created = await createCharacter(source.id, { name: 'Fictional voice', voiceId: 'kokoro:af_heart' });
    const character = sanitizeCharacter({ ...created, imageRefs: ['fictional.png'], primaryImageRef: 'fictional.png',
      referenceSheetImageRef: 'fictional.png', referenceSheetRequests: { standard: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } },
    { idPrefix: 'wr-char-', preserveTimestamps: true });
    await writeFile(join(PATHS.data, 'writers-room', 'works', source.id, 'characters.json'), JSON.stringify({ characters: [character], updatedAt: character.updatedAt }));
    const file = await open(join(PATHS.videos, 'large.mp4'), 'wx');
    const fixtureMiB = Math.max(65, Math.min(Number(process.env.PORTOS_BUNDLE_TEST_MIB) || 65, 5120));
    try { await file.truncate(fixtureMiB * 1024 * 1024); } finally { await file.close(); }
    await saveDraftBody(source.id, 'INT. FICTIONAL ROOM\n[[TAKE large.mp4]]');
    const app = express();
    app.use(express.json());
    app.use('/api/writers-room', routes);
    app.use('/data', express.static(destinationRoot));
    app.get('/fixture', (_req, res) => res.type('html').send(`<a id="download" href="/api/writers-room/works/${source.id}/film-bundle-stream" download="portos-film.zip">Export bundle</a><input id="bundle" type="file">`));
    app.use(errorMiddleware);
    const server = await startLoopbackServer(app);
    const base = `http://127.0.0.1:${server.address().port}`;
    let browser;
    try {
      const zipPath = join(sourceRoot, 'large.zip');
      const chrome = process.env.PORTOS_BUNDLE_TEST_NO_BROWSER === '1' ? null : resolveTestChrome();
      let page;
      if (chrome) {
        browser = await chromium.launch({ executablePath: chrome, headless: true, chromiumSandbox: true });
        page = await browser.newPage({ acceptDownloads: true });
        await page.goto(`${base}/fixture`);
        const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download').click()]);
        await download.saveAs(zipPath);
      } else {
        const exported = await fetch(`${base}/api/writers-room/works/${source.id}/film-bundle-stream`);
        expect(exported.status).toBe(200);
        await pipeline(Readable.fromWeb(exported.body), createWriteStream(zipPath));
      }
      fixture.root = destinationRoot;
      fixture.importPg = true;
      if (page) await page.locator('#bundle').setInputFiles(zipPath);
      const upload = async () => {
        if (page) {
          const result = await page.evaluate(async () => {
            const form = new FormData();
            form.append('file', document.querySelector('#bundle').files[0]);
            const response = await fetch('/api/writers-room/works/import-film-bundle', { method: 'POST', body: form });
            return { status: response.status, body: await response.json() };
          });
          return { status: result.status, json: async () => result.body };
        }
        const form = new FormData();
        form.append('file', await openAsBlob(zipPath, { type: 'application/zip' }), 'film.zip');
        return fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form });
      };
      fixture.failWork = true;
      expect((await upload()).status).toBe(500);
      expect((await query('SELECT id FROM writers_room_works WHERE title = $1', [source.title])).rows).toEqual([]);
      fixture.failWork = false;
      const imported = await upload();
      const result = await imported.json();
      expect(imported.status, JSON.stringify(result)).toBe(201);
      workIds.push(result.work.id);
      const asset = result.work.filmBundle.media.find(entry => entry.area === 'videos');
      const opened = await fetch(`${base}/data/videos/${asset.localFilename}`, { headers: { range: 'bytes=0-31' } });
      expect(opened.status).toBe(206);
      expect(Buffer.from(await opened.arrayBuffer())).toEqual(Buffer.alloc(32));
      expect(result.work.filmBundle.voiceBindings).toEqual([{ characterId: character.id, voiceId: 'kokoro:af_heart' }]);
      const restoredBible = JSON.parse(await readFile(join(destinationRoot, 'writers-room', 'works', result.work.id, 'characters.json'), 'utf8'));
      expect(restoredBible.characters[0]).toMatchObject({ voiceId: 'kokoro:af_heart', referenceSheetRequests: {} });
      expect(await readFile(join(PATHS.imageRefs, restoredBible.characters[0].primaryImageRef))).toEqual(png);
      const retry = await upload();
      const retried = await retry.json();
      expect(retry.status).toBe(201);
      expect(retried.work.id).toBe(result.work.id);
      expect(retried.report.reusedImport).toBe(true);
      expect((await query('SELECT id FROM writers_room_works WHERE title = $1', [source.title])).rows).toEqual([{ id: result.work.id }]);
    } finally {
      fixture.importPg = false;
      fixture.failWork = false;
      await browser?.close();
      await closeLoopbackServer(server);
    }
  }, 180000);

  it('cleans up an interrupted multipart upload', async () => {
    const suffix = randomUUID().replaceAll('-', '');
    const app = express();
    app.use('/api/writers-room', routes);
    app.use(errorMiddleware);
    const server = await startLoopbackServer(app);
    const boundary = `fixture${suffix}`;
    const request = httpRequest(`http://127.0.0.1:${server.address().port}/api/writers-room/works/import-film-bundle`, {
      method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    request.on('error', () => {});
    try {
      request.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="fixture.${suffix}"\r\nContent-Type: application/zip\r\n\r\n`);
      request.write(Buffer.alloc(1024 * 1024));
      let found = [];
      for (let i = 0; i < 100 && !found.length; i++) {
        found = (await readdir(tmpdir())).filter(name => name.startsWith('upload-') && name.endsWith(`.${suffix}`));
        if (!found.length) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(found).toHaveLength(1);
      request.destroy();
      for (let i = 0; i < 100 && found.length; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        found = (await readdir(tmpdir())).filter(name => name.startsWith('upload-') && name.endsWith(`.${suffix}`));
      }
      expect(found).toEqual([]);
    } finally {
      request.destroy();
      await closeLoopbackServer(server);
    }
  });

  it('rolls back Catalog and work together when publication fails', async () => {
    const sourceRoot = createTempDataRoot('portos-film-tx-source-');
    const destinationRoot = createTempDataRoot('portos-film-tx-target-');
    roots.push(sourceRoot, destinationRoot);
    fixture.root = sourceRoot;
    const source = await createWork({ title: `Transactional fictional film ${randomUUID()}`, kind: 'screenplay' });
    workIds.push(source.id);
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'collection.png'), 'fictional collection image');
    await writeFile(join(PATHS.images, 'collection-copy.png'), 'fictional collection image');
    const sourceCollection = await ensureWorkMediaCollection(source.id);
    await addItem(sourceCollection.id, { kind: 'image', ref: 'collection.png' });
    await addItem(sourceCollection.id, { kind: 'image', ref: 'collection-copy.png' });
    const originalCollection = await getCollection(sourceCollection.id);
    const item = await createIngredient({ type: 'character', name: `Fictional tx ${randomUUID()}`, payload: {}, tags: [] });
    ids.push(item.id);
    await linkIngredientToRef(item.id, 'work', source.id, 'cast');
    const app = express();
    app.use(express.json());
    app.use('/api/writers-room', routes);
    app.use(errorMiddleware);
    const server = await startLoopbackServer(app);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const exported = await fetch(`${base}/api/writers-room/works/${source.id}/film-bundle`);
      expect(exported.status).toBe(200);
      const zip = Buffer.from(await exported.arrayBuffer());
      await query('DELETE FROM catalog_ingredient_refs WHERE ingredient_id = $1', [item.id]);
      await query('DELETE FROM catalog_ingredient_revisions WHERE ingredient_id = $1', [item.id]);
      await query('DELETE FROM catalog_ingredients WHERE id = $1', [item.id]);
      fixture.root = destinationRoot;
      fixture.importPg = true;
      const upload = () => { const form = new FormData(); form.append('file', new Blob([zip]), 'film.zip'); return fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form }); };
      subscribed.length = 0;
      registerSubscriptionAdapter({ autoSubscribeRecordToAllPeers: async (kind, id) => subscribed.push([kind, id]) });
      fixture.failWork = true;
      expect((await upload()).status).toBe(500);
      expect((await query('SELECT id FROM catalog_ingredients WHERE id = $1', [item.id])).rows).toEqual([]);
      expect((await query('SELECT id FROM writers_room_works WHERE title = $1', [source.title])).rows).toEqual([]);
      expect((await query('SELECT ref_id FROM catalog_ingredient_refs WHERE ingredient_id = $1', [item.id])).rows).toEqual([]);
      expect(subscribed).toEqual([]);
      fixture.failWork = false;
      const worksDir = join(PATHS.data, 'writers-room', 'works');
      const [partialWork] = await readdir(worksDir);
      const abandoned = join(worksDir, partialWork, '.film-stage-deadbe');
      await mkdir(abandoned);
      await writeFile(join(abandoned, 'partial'), 'fictional interrupted scratch');
      const draftsDir = join(worksDir, partialWork, 'drafts');
      const [draftFile] = await readdir(draftsDir);
      await writeFile(join(draftsDir, draftFile), 'unrelated content');
      expect((await upload()).status).toBe(409);
      expect(await readFile(join(draftsDir, draftFile), 'utf8')).toBe('unrelated content');
      expect((await query('SELECT id FROM catalog_ingredients WHERE id = $1', [item.id])).rows).toEqual([]);
      await writeFile(join(draftsDir, draftFile), '');
      const response = await upload();
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(201);
      expect(result.work.id).toBe(partialWork);
      expect(await readFile(join(abandoned, 'partial'), 'utf8')).toBe('fictional interrupted scratch');
      const collection = await getCollection(result.work.mediaCollectionId);
      expect(collection.id).not.toBe(sourceCollection.id);
      const expectedSubscriptions = [['writersRoomWork', result.work.id], ['mediaCollection', collection.id]];
      expect(subscribed).toEqual(expectedSubscriptions);
      expect(new Set(collection.items.map(item => item.ref)).size).toBe(2);
      for (const entry of collection.items) expect(await readFile(join(PATHS.images, entry.ref), 'utf8')).toBe('fictional collection image');
      expect(result.work.filmBundle.sourceCollection).toEqual(originalCollection);
      workIds.push(result.work.id);
      expect((await query('SELECT id FROM writers_room_works WHERE id = $1', [result.work.id])).rows).toEqual([{ id: result.work.id }]);
      expect((await query('SELECT ref_id FROM catalog_ingredient_refs WHERE ingredient_id = $1 AND deleted = false', [item.id])).rows).toEqual([{ ref_id: result.work.id }]);
      const retried = await upload();
      const reused = await retried.json();
      expect(retried.status, JSON.stringify(reused)).toBe(201);
      expect(reused.work.id).toBe(result.work.id);
      expect(reused.work.mediaCollectionId).toBe(collection.id);
      expect(reused.report.reusedImport).toBe(true);
      // A retry asks for the same records only; subscribing them is idempotent per peer.
      expect(subscribed).toEqual([...expectedSubscriptions, ...expectedSubscriptions]);
      expect((await query('SELECT id FROM writers_room_works WHERE title = $1', [source.title])).rows).toEqual([{ id: result.work.id }]);
      expect((await query('SELECT ref_id FROM catalog_ingredient_refs WHERE ingredient_id = $1 AND deleted = false', [item.id])).rows).toEqual([{ ref_id: result.work.id }]);
    } finally {
      fixture.importPg = false;
      fixture.failWork = false;
      __resetSubscriptionAdapter();
      await closeLoopbackServer(server);
    }
  });
  it('creates a missing Catalog item on a clean target and reuses it on retry', async () => {
    const sourceRoot = createTempDataRoot('portos-film-source-');
    const destinationRoot = createTempDataRoot('portos-film-target-');
    roots.push(sourceRoot, destinationRoot);
    fixture.root = sourceRoot;
    await mkdir(PATHS.images, { recursive: true });
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    await writeFile(join(PATHS.images, 'shot.png'), image);
    await writeFile(join(PATHS.images, 'reference.png'), image);
    const source = await createWork({ title: 'Clean destination film', kind: 'screenplay' });
    workIds.push(source.id);
    const item = await createIngredient({ type: 'character', name: `Fictional ${randomUUID()}`, payload: {}, tags: [] });
    ids.push(item.id);
    await linkIngredientToRef(item.id, 'work', source.id, 'cast');
    await attachMedia(item.id, 'reference.png', 'reference', { metadata: { prompt: 'fictional reference' } });
    await saveDraftBody(source.id, 'INT. ROOM\n[[SHOT s1 3s]]\n[[TAKE shot.png]]\nA fictional scene.', { referencedIngredientIds: [item.id] });
    const app = express();
    app.use(express.json());
    app.use('/api/writers-room', routes);
    app.use('/data', express.static(destinationRoot));
    app.use(errorMiddleware);
    const server = await startLoopbackServer(app);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const exported = await fetch(`${base}/api/writers-room/works/${source.id}/film-bundle`);
      expect(exported.status).toBe(200);
      const zip = Buffer.from(await exported.arrayBuffer());
      await query('DELETE FROM catalog_ingredient_refs WHERE ingredient_id = $1', [item.id]);
      await query('DELETE FROM catalog_ingredient_media WHERE ingredient_id = $1', [item.id]);
      await query('DELETE FROM catalog_ingredient_revisions WHERE ingredient_id = $1', [item.id]);
      await query('DELETE FROM catalog_ingredients WHERE id = $1', [item.id]);
      fixture.root = destinationRoot;
      const entries = readZipArchive(zip);
      const damaged = JSON.parse(entries.find(entry => entry.name === 'manifest.json').read().toString());
      damaged.project.drafts[0].body += ' tampered';
      const invalid = createZip([{ name: 'manifest.json', data: JSON.stringify(damaged) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
      const invalidForm = new FormData();
      invalidForm.append('file', new Blob([invalid], { type: 'application/zip' }), 'film.zip');
      expect((await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: invalidForm })).status).toBe(400);
      expect((await query('SELECT id FROM catalog_ingredients WHERE id = $1', [item.id])).rows).toEqual([]);
      expect(existsSync(PATHS.images)).toBe(false);
      const conflictId = `cat-chr-${randomUUID()}`;
      ids.push(conflictId);
      await query('INSERT INTO catalog_ingredients (id, type, name, payload, origin_instance_id) VALUES ($1,$2,$3,$4::jsonb,$5)',
        [conflictId, 'character', item.name, '{}', 'film-bundle-test']);
      const conflictForm = new FormData();
      conflictForm.append('file', new Blob([zip], { type: 'application/zip' }), 'film.zip');
      expect((await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: conflictForm })).status).toBe(409);
      expect((await query('SELECT id FROM catalog_ingredients WHERE id = $1', [item.id])).rows).toEqual([]);
      expect(existsSync(PATHS.images)).toBe(false);
      await query('DELETE FROM catalog_ingredients WHERE id = $1', [conflictId]);
      for (let attempt = 0; attempt < 2; attempt++) {
        const form = new FormData();
        form.append('file', new Blob([zip], { type: 'application/zip' }), 'film.zip');
        const imported = await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form });
        const result = await imported.json();
        expect(imported.status, JSON.stringify(result)).toBe(201);
        workIds.push(result.work.id);
        expect(result.report.catalog).toMatchObject([{ sourceId: item.id, targetId: item.id, action: attempt ? 'reuse' : 'create' }]);
        const opened = await (await fetch(`${base}/api/writers-room/works/${result.work.id}`)).json();
        const rendered = opened.filmBundle.media.find(entry => entry.filename === 'shot.png');
        const response = await fetch(`${base}/data/images/${rendered.localFilename}`);
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(image);
      }
      expect((await query('SELECT id FROM catalog_ingredients WHERE id = $1 AND deleted = false', [item.id])).rows).toEqual([{ id: item.id }]);
      const restoredMedia = (await query('SELECT media_key, metadata FROM catalog_ingredient_media WHERE ingredient_id = $1 AND deleted = false', [item.id])).rows;
      expect(restoredMedia).toHaveLength(1);
      expect(restoredMedia[0]).toMatchObject({ metadata: { prompt: 'fictional reference' } });
      expect(await readFile(join(PATHS.images, restoredMedia[0].media_key))).toEqual(image);
    } finally { await closeLoopbackServer(server); }
  });

  it('opens the packaged render and links the renamed canonical record on import and retry', async () => {
    const placeId = `cat-plc-${randomUUID()}`;
    const objectId = `cat-obj-${randomUUID()}`;
    ids.push(placeId, objectId);
    const sourceRoot = createTempDataRoot('portos-film-source-');
    const destinationRoot = createTempDataRoot('portos-film-target-');
    roots.push(sourceRoot, destinationRoot);
    fixture.root = sourceRoot;
    await mkdir(PATHS.images, { recursive: true });
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    await writeFile(join(PATHS.images, 'shot.png'), image);
    await writeFile(join(PATHS.images, 'reference.png'), image);
    await writeFile(join(PATHS.images, 'reference.metadata.json'), JSON.stringify({ prompt: 'fictional older reference' }));
    const source = await createWork({ title: 'Fictional film', kind: 'screenplay' });
    const galleryBytes = `fictional collection media ${randomUUID()}`;
    await writeFile(join(PATHS.images, 'gallery.png'), galleryBytes);
    await Promise.all([PATHS.videos, PATHS.videoThumbnails].map(path => mkdir(path, { recursive: true })));
    await writeFile(join(PATHS.videos, 'canonical-video.mp4'), 'fictional collection video');
    await writeFile(join(PATHS.videoThumbnails, 'canonical-thumb.png'), image);
    const originalVideo = { id: 'canonical-fixture-video', filename: 'canonical-video.mp4', thumbnail: 'canonical-thumb.png',
      prompt: 'Fictional clip', createdAt: '2026-01-01T00:00:00.000Z' };
    await mutateVideoHistory(rows => [...rows, originalVideo], { stampOrigin: false });
    const collection = await ensureWorkMediaCollection(source.id);
    await addItem(collection.id, { kind: 'image', ref: 'gallery.png' });
    await addItem(collection.id, { kind: 'video', ref: originalVideo.id });
    await createCharacter(source.id, { name: 'Fictional Pilot', personality: 'Curious' });
    const charactersPath = join(PATHS.data, 'writers-room', 'works', source.id, 'characters.json');
    const characters = JSON.parse(await readFile(charactersPath, 'utf8'));
    characters.characters[0].ingredientId = oldId;
    await writeFile(charactersPath, JSON.stringify(characters));
    await createPlace(source.id, { slugline: 'INT. ROOM', description: 'A small room' });
    await createObject(source.id, { name: 'Fictional Key', description: 'A small key' });
    workIds.push(source.id);
    await query('INSERT INTO catalog_ingredients (id, type, name, payload, origin_instance_id) VALUES ($1,$2,$3,$4::jsonb,$5)',
      [oldId, 'character', 'Fictional Original', JSON.stringify({ description: 'Older look' }), 'film-bundle-test']);
    await query('INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role) VALUES ($1,$2,$3,$4)', [oldId, 'work', source.id, 'cast']);
    for (const [id, type, name, role] of [[placeId, 'place', 'Fictional Room', 'environment'], [objectId, 'object', 'Fictional Key', 'object']]) {
      await query('INSERT INTO catalog_ingredients (id, type, name, payload, origin_instance_id) VALUES ($1,$2,$3,$4::jsonb,$5)',
        [id, type, name, '{}', 'film-bundle-test']);
      await query('INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role) VALUES ($1,$2,$3,$4)', [id, 'work', source.id, role]);
    }
    await query('INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, metadata) VALUES ($1,$2,$3,$4::jsonb)',
      [oldId, 'reference.png', 'reference', JSON.stringify({ prompt: 'fictional older reference' })]);
    await saveDraftBody(source.id, 'INT. ROOM\n[[SHOT s1 3s]]\n[[TAKE shot.png]]\nFirst draft.', { referencedIngredientIds: [oldId] });
    await snapshotDraft(source.id, { label: 'Revision' });
    await saveDraftBody(source.id, 'INT. ROOM\n[[SHOT s1 3s]]\n[[TAKE shot.png]]\nFinal draft.', { referencedIngredientIds: [oldId] });
    const app = express();
    app.use(express.json());
    app.use('/api/writers-room', routes);
    app.get('/api/image-gen/gallery', createImageGalleryHandlers(async () => []).list);
    app.use('/data', express.static(destinationRoot));
    app.use(errorMiddleware);
    const server = await startLoopbackServer(app);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const exported = await fetch(`${base}/api/writers-room/works/${source.id}/film-bundle`);
      expect(exported.status).toBe(200);
      const zip = Buffer.from(await exported.arrayBuffer());
      fixture.root = destinationRoot;
      fixture.importPg = true;
      await mkdir(PATHS.images, { recursive: true });
      await writeFile(join(PATHS.images, 'new-reference.png'), Buffer.from('fictional newer reference'));
      for (const [id, name, description] of [[canonicalId, 'Fictional Renamed', 'Newer look'], [otherId, 'Fictional Original', 'Different person']]) {
        await query('INSERT INTO catalog_ingredients (id, type, name, payload, origin_instance_id) VALUES ($1,$2,$3,$4::jsonb,$5)',
          [id, 'character', name, JSON.stringify({ description }), 'film-bundle-test']);
      }
      await query('INSERT INTO catalog_ingredient_merges (id, source_id, survivor_id, before_state, after_fingerprint) VALUES ($1,$2,$3,$4::jsonb,$5)', [mergeId, oldId, canonicalId, '{}', 'fixture']);
      await query('INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, metadata) VALUES ($1,$2,$3,$4::jsonb)',
        [canonicalId, 'new-reference.png', 'reference', JSON.stringify({ prompt: 'fictional newer reference' })]);
      const before = (await query('SELECT id, name, payload, updated_at FROM catalog_ingredients WHERE id = ANY($1) ORDER BY id', [ids])).rows;
      let importedId;
      for (let attempt = 0; attempt < 2; attempt++) {
        const form = new FormData();
        form.append('file', new Blob([zip], { type: 'application/zip' }), 'film.zip');
        const imported = await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form });
        const result = await imported.json();
        expect(imported.status, JSON.stringify(result)).toBe(201);
        if (attempt) expect(result.work.id).toBe(importedId);
        else importedId = result.work.id;
        workIds.push(result.work.id);
        expect(result.report.catalog).toEqual(expect.arrayContaining([
          expect.objectContaining({ sourceId: oldId, targetId: canonicalId, action: 'reuse', referenceMismatch: true }),
          expect.objectContaining({ sourceId: placeId, targetId: placeId, action: 'reuse' }),
          expect.objectContaining({ sourceId: objectId, targetId: objectId, action: 'reuse' }),
        ]));
        const opened = await (await fetch(`${base}/api/writers-room/works/${result.work.id}`)).json();
        const restoredCollection = await getCollection(opened.mediaCollectionId);
        expect(restoredCollection.id).not.toBe(collection.id);
        expect(await readFile(join(PATHS.images, restoredCollection.items[0].ref), 'utf8')).toBe(galleryBytes);
        const restoredVideo = (await readHistorySnapshot()).find(row => row.id === restoredCollection.items[1].ref);
        expect(restoredVideo).toMatchObject({ prompt: originalVideo.prompt });
        expect(await readFile(join(PATHS.videos, restoredVideo.filename), 'utf8')).toBe('fictional collection video');
        const gallery = await (await fetch(`${base}/api/image-gen/gallery?limit=20&media=true&kind=all&collectionId=${restoredCollection.id}`)).json();
        expect(gallery.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'video', data: expect.objectContaining({ id: restoredVideo.id }) }),
          expect.objectContaining({ kind: 'image', data: expect.objectContaining({ filename: restoredCollection.items[0].ref }) }),
        ]));
        expect(opened.drafts).toHaveLength(2);
        expect(opened.drafts[1].createdFromVersionId).toBe(opened.drafts[0].id);
        expect(opened.drafts[1].referencedIngredientIds).toEqual([canonicalId]);
        expect(await (await fetch(`${base}/api/writers-room/works/${result.work.id}/characters`)).json()).toMatchObject([{ name: 'Fictional Pilot', personality: 'Curious', ingredientId: canonicalId }]);
        expect(await (await fetch(`${base}/api/writers-room/works/${result.work.id}/places`)).json()).toMatchObject([{ slugline: 'INT. ROOM', description: 'A small room' }]);
        expect(await (await fetch(`${base}/api/writers-room/works/${result.work.id}/objects`)).json()).toMatchObject([{ name: 'Fictional Key', description: 'A small key' }]);
        const rendered = opened.filmBundle.media.find(item => item.filename === 'shot.png');
        expect(opened.activeDraftBody).toContain(`[[TAKE ${rendered.localFilename}]]`);
        const served = await fetch(`${base}/data/images/${rendered.localFilename}`);
        expect(served.status).toBe(200);
        const openedImage = Buffer.from(await served.arrayBuffer());
        expect(openedImage).toEqual(image);
        expect(await sharp(openedImage).raw().toBuffer({ resolveWithObject: true })).toMatchObject({ info: { width: 1, height: 1 } });
        const reference = opened.filmBundle.media.find(item => item.filename === 'reference.png');
        expect(reference.provenance).toEqual({ prompt: 'fictional older reference' });
        expect(await readFile(join(PATHS.images, reference.localFilename))).toEqual(image);
        const reexported = await fetch(`${base}/api/writers-room/works/${result.work.id}/film-bundle`);
        expect(reexported.status).toBe(200);
        const repackage = readFilmBundleArchive(Buffer.from(await reexported.arrayBuffer()));
        expect(repackage.manifest.assets.find(item => item.area === reference.area && item.filename === reference.localFilename))
          .toMatchObject({ sha256: reference.sha256, provenance: { prompt: 'fictional older reference' } });
        expect((await query('SELECT ingredient_id, role FROM catalog_ingredient_refs WHERE ref_kind = $1 AND ref_id = $2 AND deleted = false ORDER BY role', ['work', result.work.id])).rows)
          .toEqual([{ ingredient_id: canonicalId, role: 'cast' }, { ingredient_id: placeId, role: 'environment' }, { ingredient_id: objectId, role: 'object' }]);
      }
      expect((await query('SELECT id, name, payload, updated_at FROM catalog_ingredients WHERE id = ANY($1) ORDER BY id', [ids])).rows).toEqual(before);
      expect((await query('SELECT media_key FROM catalog_ingredient_media WHERE ingredient_id = $1 AND deleted = false', [canonicalId])).rows)
        .toEqual([{ media_key: 'new-reference.png' }]);
    } finally { fixture.importPg = false; await closeLoopbackServer(server); }
  });
});
