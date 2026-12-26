/** Disposable endpoint round trip for the footage-based Music Video bundle. */
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { browserSuiteCanRun, resolveTestChrome, resolveClientBundler } from '../lib/browserSuiteGate.js';
import { buildRecordedViteFixture } from '../../scripts/lib/browserServedFiles.js';
import { afterAll, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { createTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { assertSongAudioCurrent } from '../lib/musicVideo/musicVideoSongAudio.js';

const fixture = vi.hoisted(() => ({ root: '', instance: 'fictional-mv-bundle', fail: false }));
const space = vi.hoisted(() => ({ calls: 0, exhaustAfter: Infinity }));
// Admission (the first statfs of an upload) sees real space; later calls see a full disk once armed.
vi.mock('node:fs/promises', async original => {
  const actual = await original();
  return { ...actual, statfs: async (...args) => (space.calls++ >= space.exhaustAfter ? { bavail: 0, bsize: 4096 } : actual.statfs(...args)) };
});
vi.mock('../lib/paths.js', async original => {
  const actual = await original(), wrapped = makePathsProxy(actual, { dataRoot: () => fixture.root });
  return { ...actual, PATHS: new Proxy({}, { get: (_target, key) => wrapped.PATHS[key] }) };
});
vi.mock('../lib/pgFileFacade.js', async original => {
  const actual = await original();
  return { ...actual, isFileBackend: () => false,
    createRecordStoreBackendSelector: options => actual.createRecordStoreBackendSelector({ ...options, isTestMode: () => false }) };
});
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => fixture.instance, UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../services/writersRoom/filmBundleCatalogCommit.js', async original => {
  const actual = await original();
  return { ...actual, linkFilmBundleCatalog: async (...args) => {
    const value = await actual.linkFilmBundleCatalog(...args);
    if (fixture.fail && !args[2]?.dryRun) throw new Error('injected Music Video publication failure');
    return value;
  } };
});
const { checkHealth, close, ensureSchema, query } = await import('../lib/db.js');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Music Video bundle', health.connected, health.error);
if (ready) await ensureSchema();
const { PATHS } = await import('../lib/fileUtils.js');
const { recordEvents, registerSubscriptionAdapter, __resetSubscriptionAdapter } = await import('../services/sharing/recordEvents.js');
const projects = await import('../services/musicVideo/projects/projectsDB.js');
const { createIngredient } = await import('../services/catalogDB/ingredients.js');
const { linkIngredientToRef } = await import('../services/catalogDB/refs.js');
const { mutateVideoHistory, readHistorySnapshot } = await import('../services/videoGen/history.js');
const { findOrCreateMusicVideoCollection, addItem, getCollection, musicVideoCollectionId } = await import('../services/mediaCollections.js');
const { findFfmpegWithLimiterLatency } = await import('../lib/ffmpeg/discovery.js');
const { runFfmpegProcess } = await import('../lib/ffmpeg/process.js');
const { probeVideoDuration } = await import('../lib/ffmpeg/probe.js');
const { sharedMediaKind, withoutLocation } = await import('../lib/sharing/withoutLocation.js');
const { default: routes } = await import('./musicVideo/index.js');
const { withTemporaryStoredZip64 } = await import('../lib/projectBundles/seekableStoredZip64.js');
const { streamStoredZip } = await import('../lib/streamingZip.js');
const { resolveSoundBedPath } = await import('../services/musicVideo/render/renderPlan.js');
const roots = [], projectIds = [], catalogIds = [], mergeIds = [], trackIds = [];
afterAll(async () => {
  if (ready) {
    await query("DELETE FROM media_assets WHERE data->>'musicVideoImportProjectId' = ANY($1)", [projectIds]);
    await query("DELETE FROM catalog_ingredient_refs WHERE ref_kind = 'music-video' AND ref_id = ANY($1)", [projectIds]);
    await query('DELETE FROM music_video_projects WHERE id = ANY($1)', [projectIds]);
    await query('DELETE FROM tracks WHERE id = ANY($1)', [trackIds]);
    await query('DELETE FROM catalog_ingredient_media WHERE ingredient_id = ANY($1)', [catalogIds]);
    await query('DELETE FROM catalog_ingredient_merges WHERE id = ANY($1)', [mergeIds]);
    await query('DELETE FROM catalog_ingredient_revisions WHERE ingredient_id = ANY($1)', [catalogIds]);
    await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [catalogIds]);
  }
  await close(); await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
});

it.skipIf(!ready)('restores the board, pool, soundtrack, history and canonical Catalog links without overwriting', async () => {
  const sourceRoot = createTempDataRoot('mv-bundle-source-'), targetRoot = createTempDataRoot('mv-bundle-target-');
  roots.push(sourceRoot, targetRoot); fixture.root = sourceRoot;
  await Promise.all([PATHS.images, PATHS.videos, PATHS.videoThumbnails, PATHS.music, PATHS.audio].map(path => mkdir(path, { recursive: true })));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await writeFile(join(PATHS.images, 'frame.png'), png); await writeFile(join(PATHS.images, 'alternate.png'), png);
  await writeFile(join(PATHS.images, 'frame.metadata.json'), JSON.stringify({ prompt: 'fictional old frame' }));
  await writeFile(join(PATHS.videoThumbnails, 'thumb.png'), png);
  const bin = await findFfmpegWithLimiterLatency();
  expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'color=c=blue:s=16x16:r=2', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(PATHS.videos, 'clip.mp4')] })).ok).toBe(true);
  const video = await readFile(join(PATHS.videos, 'clip.mp4')); await writeFile(join(PATHS.videos, 'final.mp4'), video);
  expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'pcm_s16le', join(PATHS.music, 'same.wav')] })).ok).toBe(true);
  const audio = await readFile(join(PATHS.music, 'same.wav')); await writeFile(join(PATHS.audio, 'same.wav'), Buffer.from('different catalog audio'));
  const project = await projects.createProject({ name: `Fictional music video ${randomUUID()}`, uploadedAudioFilename: 'same.wav' }); projectIds.push(project.id);
  const [oldId, canonicalId, otherId] = Array.from({ length: 3 }, () => `cat-chr-${randomUUID()}`); catalogIds.push(oldId, canonicalId, otherId);
  await createIngredient({ id: oldId, type: 'character', name: 'Fictional Original', payload: {}, tags: [] });
  await linkIngredientToRef(oldId, 'music-video', project.id, 'cast');
  await query('INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, metadata) VALUES ($1,$2,$3,$4::jsonb)', [oldId, 'same.wav', 'audio', '{}']);
  await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, status: 'ready',
    concept: { subjects: [{ ingredientId: oldId, type: 'character', name: 'Fictional Original' }] },
    scenes: [{ sceneId: 's1', order: 0, label: 'Opening', startSec: 0, endSec: 1, referenceImageId: 'frame.png', videoHistoryId: 'frame.png',
      takes: [{ takeId: 't1', kind: 'image', assetId: 'frame.png', source: 'manual', status: 'candidate' },
        { takeId: 't2', kind: 'image', assetId: 'alternate.png', source: 'manual', status: 'candidate' },
        { takeId: 't3', kind: 'video', assetId: 'frame.png', sourceImageId: 'frame.png', source: 'manual', status: 'candidate' }] }],
    renderHistoryId: 'final-video' } }));
  await mutateVideoHistory(rows => [...rows, { id: 'frame.png', filename: 'clip.mp4', thumbnail: 'thumb.png', modelId: 'example', prompt: 'First take',
    createdAt: '2026-01-01T00:00:00.000Z', musicVideo: { projectId: project.id, sceneId: 's1', sourceImageId: 'frame.png' } },
  { id: 'prior-video', filename: 'clip.mp4', thumbnail: 'thumb.png', modelId: 'example', prompt: 'Historical take',
    createdAt: '2025-12-01T00:00:00.000Z', musicVideo: { projectId: project.id, sceneId: 's1', sourceImageId: 'frame.png' } },
  { id: 'final-video', filename: 'final.mp4', thumbnail: 'thumb.png', modelId: 'music-video', prompt: 'Final take',
    createdAt: '2026-02-01T00:00:00.000Z', musicVideoProjectId: project.id }], { stampOrigin: false });
  const pool = await findOrCreateMusicVideoCollection({ projectId: project.id, projectName: project.name });
  for (const item of [{ kind: 'image', ref: 'frame.png' }, { kind: 'image', ref: 'alternate.png' }, { kind: 'video', ref: 'frame.png' }]) await addItem(pool.id, item);
  const app = express(); app.use(express.json()); app.use('/api/music-video', routes);
  app.use('/data', (req, res, next) => express.static(fixture.root)(req, res, next)); app.use(errorMiddleware);
  const server = await startLoopbackServer(app), origin = `http://127.0.0.1:${server.address().port}`, base = `${origin}/api/music-video`;
  const updated = [], onUpdated = event => updated.push(event.recordId);
  try {
    const exported = await fetch(`${base}/${project.id}/bundle-stream`); expect(exported.status, await exported.clone().text()).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    const sourceCode = 'function render(ctx) { ctx.fillRect(0, 0, 1, 1); }';
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, composition: { mode: 'code',
      codeVideo: { sections: [{ id: 's1', source: sourceCode }] } } } }));
    const codeExport = await fetch(`${base}/${project.id}/bundle-stream`);
    expect(codeExport.status, await codeExport.clone().text()).toBe(200);
    const codeZip = Buffer.from(await codeExport.arrayBuffer());
    const sourceArchive = join(sourceRoot, 'fixture.zip'); await writeFile(sourceArchive, zip);
    const unsafeZip = await withTemporaryStoredZip64(sourceArchive, async archive => {
      const manifest = JSON.parse((await archive.readSmall('manifest.json', 4 * 1024 * 1024)).toString());
      manifest.project.composition = { mode: 'document', document: { directory: '../escape' } };
      const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }];
      for (const entry of archive.entries.filter(value => value.name.startsWith('assets/'))) entries.push({ name: entry.name, path: await archive.extract(entry.name, entry.name.slice('assets/'.length)) });
      const chunks = []; for await (const chunk of streamStoredZip(entries)) chunks.push(chunk);
      return Buffer.concat(chunks);
    });
    fixture.root = targetRoot;
    const unsafeForm = new FormData(); unsafeForm.append('file', new Blob([unsafeZip]), 'unsafe.zip');
    expect((await fetch(`${base}/import-bundle`, { method: 'POST', body: unsafeForm })).status).toBe(400);
    expect((await query('SELECT id FROM music_video_projects WHERE data->>\'name\' = $1', [project.name])).rows).toEqual([{ id: project.id }]);
    await mkdir(PATHS.images, { recursive: true }); await writeFile(join(PATHS.images, 'new-reference.png'), 'newer reference');
    for (const [id, name] of [[canonicalId, 'Fictional Renamed'], [otherId, 'Fictional Original']]) await createIngredient({ id, type: 'character', name, payload: {}, tags: [] });
    const mergeId = `mv-bundle-merge-${randomUUID()}`; mergeIds.push(mergeId);
    await query('INSERT INTO catalog_ingredient_merges (id, source_id, survivor_id, before_state, after_fingerprint) VALUES ($1,$2,$3,$4::jsonb,$5)', [mergeId, oldId, canonicalId, '{}', 'fixture']);
    await query('INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, metadata) VALUES ($1,$2,$3,$4::jsonb)', [canonicalId, 'new-reference.png', 'reference', '{}']);
    const before = (await query('SELECT id, name, payload, updated_at FROM catalog_ingredients WHERE id = ANY($1) ORDER BY id', [[canonicalId, otherId]])).rows;
    const upload = () => { const form = new FormData(); form.append('file', new Blob([zip]), 'music-video.zip'); return fetch(`${base}/import-bundle`, { method: 'POST', body: form }); };
    space.calls = 0; space.exhaustAfter = 1;
    const full = await upload();
    space.exhaustAfter = Infinity;
    expect(full.status).toBe(507);
    expect(await full.json()).toMatchObject({ code: 'BUNDLE_NO_SPACE', error: expect.stringContaining('stage Music Video') });
    const subscribed = [];
    registerSubscriptionAdapter({ autoSubscribeRecordToAllPeers: async (kind, id) => subscribed.push([kind, id]) });
    recordEvents.on('updated', onUpdated);
    fixture.fail = true; expect((await upload()).status).toBe(500); fixture.fail = false;
    expect(subscribed).toEqual([]);
    expect(updated).toEqual([]);
    expect((await query('SELECT id FROM music_video_projects WHERE data->>\'name\' = $1', [project.name])).rows).toEqual([{ id: project.id }]);
    const partialImage = (await readdir(PATHS.images)).find(name => name.startsWith('film-'));
    expect(partialImage).toBeTruthy(); await writeFile(join(PATHS.images, partialImage), 'unrelated');
    expect((await upload()).status).toBe(409); expect(await readFile(join(PATHS.images, partialImage), 'utf8')).toBe('unrelated');
    await writeFile(join(PATHS.images, partialImage), png);
    const response = await upload(), imported = await response.json(); expect(response.status, JSON.stringify(imported)).toBe(201); projectIds.push(imported.project.id);
    const expectedSubscriptions = [['musicVideoProject', imported.project.id], ['mediaCollection', musicVideoCollectionId(imported.project.id)]];
    expect(subscribed).toEqual(expectedSubscriptions);
    expect(updated).toContain(imported.project.id);
    expect(imported.report.catalog).toEqual([expect.objectContaining({ sourceId: oldId, targetId: canonicalId, action: 'reuse' })]);
    expect(imported.project.concept.subjects[0].ingredientId).toBe(canonicalId);
    expect(imported.project.scenes[0].referenceImageId).not.toBe(imported.project.scenes[0].videoHistoryId);
    expect(imported.project.scenes[0].takes[0].assetId).not.toBe(imported.project.scenes[0].takes[1].assetId);
    expect(await readFile(join(PATHS.music, imported.project.uploadedAudioFilename))).toEqual(audio);
    expect(await readFile(join(PATHS.audio, imported.project.bundleImport.media.find(item => item.area === 'audio').localFilename), 'utf8')).toBe('different catalog audio');
    const restoredPool = await getCollection(musicVideoCollectionId(imported.project.id)); expect(restoredPool.items).toHaveLength(5);
    const restoredHistory = (await readHistorySnapshot()).filter(row => row.musicVideo?.projectId === imported.project.id); expect(restoredHistory).toHaveLength(3);
    expect(restoredHistory).toEqual(expect.arrayContaining([expect.objectContaining({ prompt: 'Historical take' })]));
    expect(await probeVideoDuration(join(PATHS.videos, restoredHistory[0].filename))).toBeCloseTo(1, 1);
    expect((await fetch(`${base}/${imported.project.id}`)).status).toBe(200);
    const poolResponse = await fetch(`${base}/${imported.project.id}/media-pool`); expect(poolResponse.status).toBe(200);
    expect((await poolResponse.json()).items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'video', assetId: imported.project.scenes[0].videoHistoryId })]));
    subscribed.length = 0;
    expect((await (await upload()).json()).project.id).toBe(imported.project.id);
    // A retry asks for the same records only; subscribing them is idempotent per peer.
    expect(subscribed).toEqual(expectedSubscriptions);
    expect((await getCollection(musicVideoCollectionId(imported.project.id))).items).toEqual(restoredPool.items);
    expect(imported.project.bundleImport.media.find(item => item.filename === 'frame.png').provenance.sidecars[0].content).toContain('fictional old frame');
    const codeForm = new FormData(); codeForm.append('file', new Blob([codeZip]), 'code-music-video.zip');
    const codeResponse = await fetch(`${base}/import-bundle`, { method: 'POST', body: codeForm }), codeImport = await codeResponse.json();
    expect(codeResponse.status, JSON.stringify(codeImport)).toBe(201); projectIds.push(codeImport.project.id);
    expect(codeImport.project.importedCodeInert).toBe(true);
    expect(codeImport.project.composition.codeVideo.sections[0].source).toBe(sourceCode);
    expect((await fetch(`${base}/${codeImport.project.id}`)).status).toBe(200);
    expect((await fetch(`${base}/${codeImport.project.id}/code/document`)).status).toBe(409);
    expect((await fetch(`${base}/${codeImport.project.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ importedCodeInert: false }) })).status).toBe(400);
    const clonedResponse = await fetch(`${base}/${codeImport.project.id}/clone`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(clonedResponse.status).toBe(201); const cloned = await clonedResponse.json(); projectIds.push(cloned.id);
    expect(cloned.importedCodeInert).toBe(true);
    expect((await fetch(`${base}/${cloned.id}/code/document`)).status).toBe(409);
    expect((await fetch(`${base}/${codeImport.project.id}/render`, { method: 'POST' })).status).toBe(409);
    const codeHistory = (await readHistorySnapshot()).find(row => row.id === codeImport.project.renderHistoryId);
    expect(await probeVideoDuration(join(PATHS.videos, codeHistory.filename))).toBeCloseTo(1, 1);
    const badTrust = await fetch(`${base}/${codeImport.project.id}/trust-imported-source`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(badTrust.status).toBe(400);
    const chrome = resolveTestChrome(), client = resolve(import.meta.dirname, '../../client');
    const browserReady = browserSuiteCanRun('Music Video bundle browser fixture', { Chrome: chrome, 'client workspace dependencies': resolveClientBundler(resolve(client, '..')) });
    if (browserReady) {
    const ui = join(targetRoot, 'browser-ui'); await mkdir(ui, { recursive: true });
    await symlink(join(client, 'node_modules'), join(ui, 'node_modules'), 'dir');
    const entry = `import React,{useState}from'react';import{createRoot}from'react-dom/client';import{createBrowserRouter,RouterProvider}from'${client}/src/lib/router/index.js';import Panel from'${client}/src/components/musicVideo/CodeVideoPanel.jsx';import Trust from'${client}/src/components/musicVideo/bundle/ImportedSourceTrust.jsx';function App(){const[p,setP]=useState(${JSON.stringify(codeImport.project)});return <main><Trust project={p} onTrusted={setP}/><Panel project={p} onProject={setP} productionReadiness={{}}/><video data-testid="saved-render" controls muted src=${JSON.stringify('/data/videos/' + codeHistory.filename)}/></main>}createRoot(document.getElementById('root')).render(<RouterProvider router={createBrowserRouter([{path:'*',element:<App/>}])}/>);`;
    await writeFile(join(ui, 'entry.jsx'), entry);
    await writeFile(join(ui, 'index.html'), '<html><body><div id="root"></div><script type="module" src="/entry.jsx"></script></body></html>');
    const { build, react } = await import('../../client/src/test/clientBundler.js');
    await buildRecordedViteFixture({ build, recordedRoot: client, temp: ui,
      config: { configFile: false, root: ui, base: '/browser/', plugins: [react()], build: { outDir: join(ui, 'dist') }, logLevel: 'warn' } });
    app.use('/browser', express.static(join(ui, 'dist')));
    const browser = await chromium.launch({ executablePath: chrome, headless: true, chromiumSandbox: true });
    try {
      const page = await browser.newPage();
      let sourceRequests = 0;
      page.on('request', request => { if (request.url().includes('/code/document')) sourceRequests++; });
      await page.goto(`${origin}/browser/index.html`);
      await page.getByText(sourceCode, { exact: true }).waitFor();
      expect(sourceRequests).toBe(0);
      expect(await page.getByRole('button', { name: 'Trust imported source' }).isDisabled()).toBe(true);
      await page.locator('[data-testid="saved-render"]').evaluate(video => video.play());
      await page.waitForFunction(() => document.querySelector('video').currentTime > 0);
      await page.getByLabel('I reviewed this source and trust it to run locally.').check();
      const afterTrust = page.waitForResponse(response => response.url().includes('/code/document'));
      await page.getByRole('button', { name: 'Trust imported source' }).click();
      expect((await afterTrust).status()).toBe(200);
      expect((await (await fetch(`${base}/${codeImport.project.id}`)).json()).importedCodeInert).toBeUndefined();
    } finally { await browser.close(); }
    } else {
      const trusted = await fetch(`${base}/${codeImport.project.id}/trust-imported-source`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ acknowledgeLocalExecution: true }) });
      expect(trusted.status).toBe(200);
    }
    const codeDocument = await fetch(`${base}/${codeImport.project.id}/code/document`);
    expect(codeDocument.status, await codeDocument.clone().text()).toBe(200);
    const trustedCodeExport = await fetch(`${base}/${codeImport.project.id}/bundle-stream`); expect(trustedCodeExport.status).toBe(200);
    const trustedCodeZip = Buffer.from(await trustedCodeExport.arrayBuffer());
    const reexport = await fetch(`${base}/${imported.project.id}/bundle-stream`); expect(reexport.status).toBe(200);
    const reexportedZip = Buffer.from(await reexport.arrayBuffer());
    expect((await query('SELECT id, name, payload, updated_at FROM catalog_ingredients WHERE id = ANY($1) ORDER BY id', [[canonicalId, otherId]])).rows).toEqual(before);
    expect(await readFile(join(PATHS.images, 'new-reference.png'), 'utf8')).toBe('newer reference');
    await query('DELETE FROM catalog_ingredient_merges WHERE id = $1', [mergeId]);
    await query('DELETE FROM catalog_ingredient_refs WHERE ingredient_id = $1', [oldId]);
    await query('DELETE FROM catalog_ingredient_media WHERE ingredient_id = $1', [oldId]);
    await query('DELETE FROM catalog_ingredient_revisions WHERE ingredient_id = $1', [oldId]);
    await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [[oldId, otherId]]);
    const cleanRoot = createTempDataRoot('mv-bundle-clean-'); roots.push(cleanRoot); fixture.root = cleanRoot; fixture.instance = 'fictional-mv-clean';
    const cleanResponse = await upload(), clean = await cleanResponse.json();
    expect(cleanResponse.status, JSON.stringify(clean)).toBe(201); projectIds.push(clean.project.id);
    expect(clean.report.catalog).toEqual([expect.objectContaining({ sourceId: oldId, targetId: oldId, action: 'create' })]);
    expect(await readFile(join(PATHS.music, clean.project.uploadedAudioFilename))).toEqual(audio);
    expect((await fetch(`${base}/${clean.project.id}`)).status).toBe(200);
    expect((await (await upload()).json()).project.id).toBe(clean.project.id);
    const thirdRoot = createTempDataRoot('mv-bundle-reexport-'); roots.push(thirdRoot); fixture.root = thirdRoot; fixture.instance = 'fictional-mv-reexport';
    const reimportForm = new FormData(); reimportForm.append('file', new Blob([reexportedZip]), 'music-video.zip');
    const reimportResponse = await fetch(`${base}/import-bundle`, { method: 'POST', body: reimportForm }), reimport = await reimportResponse.json();
    expect(reimportResponse.status, JSON.stringify(reimport)).toBe(201); projectIds.push(reimport.project.id);
    expect(reimport.project.scenes[0].referenceImageId).not.toBe(reimport.project.scenes[0].videoHistoryId);
    expect(await readFile(join(PATHS.music, reimport.project.uploadedAudioFilename))).toEqual(audio);
    const fourthRoot = createTempDataRoot('mv-bundle-code-reimport-'); roots.push(fourthRoot); fixture.root = fourthRoot; fixture.instance = 'fictional-mv-code-reimport';
    const trustedForm = new FormData(); trustedForm.append('file', new Blob([trustedCodeZip]), 'trusted-code.zip');
    const trustedImportResponse = await fetch(`${base}/import-bundle`, { method: 'POST', body: trustedForm }), trustedImport = await trustedImportResponse.json();
    expect(trustedImportResponse.status, JSON.stringify(trustedImport)).toBe(201); projectIds.push(trustedImport.project.id);
    expect(trustedImport.project.importedCodeInert).toBe(true);
    expect((await fetch(`${base}/${trustedImport.project.id}/code/document`)).status).toBe(409);
  } finally { fixture.fail = false; __resetSubscriptionAdapter(); recordEvents.off('updated', onUpdated); await closeLoopbackServer(server); }
}, 120000);

it.skipIf(!ready)('leaves rebuildable state out, lists it first, and carries the sound files and development files', async () => {
  const sourceRoot = createTempDataRoot('mv-bundle-omit-source-'), targetRoot = createTempDataRoot('mv-bundle-omit-target-');
  roots.push(sourceRoot, targetRoot); fixture.root = sourceRoot; fixture.instance = 'fictional-mv-omit';
  await Promise.all([PATHS.music, PATHS.videoThumbnails].map(path => mkdir(path, { recursive: true })));
  const bin = await findFfmpegWithLimiterLatency();
  for (const [name, hz] of [['song.wav', 440], ['line.wav', 500], ['stem.wav', 600], ['bed.wav', 300], ['voice.wav', 700]]) {
    expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=1`, '-c:a', 'pcm_s16le', join(PATHS.music, name)] })).ok).toBe(true);
  }
  await writeFile(join(PATHS.videoThumbnails, 'cover.jpg'), 'fictional cover');
  const bedId = `track-${randomUUID()}`; trackIds.push(bedId);
  await query('INSERT INTO tracks (id, title, data, created_at, updated_at, deleted) VALUES ($1,$2,$3::jsonb,NOW(),NOW(),FALSE)',
    [bedId, 'Fictional rain', JSON.stringify({ id: bedId, title: 'Fictional rain', audioFilename: 'bed.wav' })]);
  const project = await projects.createProject({ name: `Fictional omissions ${randomUUID()}`, uploadedAudioFilename: 'song.wav' }); projectIds.push(project.id);
  const sheet = `music-video/${project.id}/dev/mvd-sheet/v1.md`;
  await mkdir(join(PATHS.data, sheet, '..'), { recursive: true }); await writeFile(join(PATHS.data, sheet), '# Fictional sheet');
  const version = { version: 1, file: sheet, mimeType: 'text/markdown', bytes: 17 };
  await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
    concept: { universeId: 'fictional-universe', universeStyle: 'Kept style text' },
    soundBed: { trackId: bedId, volume: 0.4 },
    audioLayers: [{ id: 'l1', filename: 'stem.wav', label: 'Line', startSec: 0, durationSec: 1, volume: 1, muted: false, originalFilename: 'line.wav', originalDurationSec: 1 }],
    devArtifacts: [{ id: 'mvd-sheet', kind: 'treatment', title: 'Sheet', status: 'pending', deleted: false, ...version, versions: [version], notes: [] }],
    audioAnalysis: { bpm: 120, durationSec: 1, beats: [], sections: [], masterFilename: 'song.wav' }, lyricTimingMasterFilename: 'song.wav',
    lyricCues: [{ id: 'c1', text: 'Fictional line', startSec: 0, endSec: 1 }],
    excerpts: [{ id: 'e1', status: 'complete', filename: 'gone.mp4' },
      { id: 'e2', status: 'complete', filename: 'gone-too.mp4', contactSheetFilename: 'gone.jpg', startSec: 0, endSec: 1, sections: [{ sceneId: 's1', layer: 'footage', startSec: 0, endSec: 1, performance: { takeId: 'gone' } }],
        notes: [{ id: 'n1', atSec: 0.5, note: 'Fictional hand is wrong', verdict: 'flagged' }] }],
    festivalVariants: [{ id: 'fv-example', festival: 'Fictional Fest', titleCardLine: 'Fictional line', creditsRole: '', creditsLine: '', createdAt: '',
      render: { historyId: 'gone', filename: 'gone.mp4' }, published: { youtube: { url: 'https://example.invalid/f' } } }],
    productionReview: { feedback: [], approvals: {}, proof: { excerptId: 'e1' } },
    autonomousRun: { id: 'run-1', status: 'completed' }, vocalStemFilename: 'voice.wav', vocalStemMasterFilename: 'song.wav', vocalStemDerived: false, performanceConditioningSource: 'vocal-stem',
    publishKit: { copy: { youtube: { title: 'Fictional title' } }, posts: { youtube: { url: 'https://example.invalid/v' } }, exports: [{ filename: 'gone-export.mp4' }], youtubeThumbnail: { filename: 'gone-thumb.jpg', title: 'Fictional' },
      coverArt: { filename: 'cover.jpg', source: { kind: 'image', filename: 'gone-source.png' }, title: 'Fictional' } } } }));
  const app = express(); app.use(express.json()); app.use('/api/music-video', routes); app.use(errorMiddleware);
  const server = await startLoopbackServer(app), base = `http://127.0.0.1:${server.address().port}/api/music-video`;
  try {
    const expected = ['Excerpt renders (your notes and verdicts are kept)', 'Finished or stopped run records', 'Publish kit posts and built files', 'YouTube thumbnail design',
      'Production proof and its approval', 'Which render and upload belong to each festival version (its text is kept)', 'Link to a universe'];
    const check = await (await fetch(`${base}/${project.id}/bundle-check`)).json();
    const sizeOf = async (area, name) => (await stat(join(PATHS[area], name))).size;
    const sizes = await Promise.all(['song.wav', 'line.wav', 'stem.wav', 'bed.wav', 'voice.wav'].map(name => sizeOf('music', name)));
    expect(check).toEqual({ ok: true, omitted: expect.arrayContaining(expected),
      sizeBytes: sizes.reduce((sum, size) => sum + size, 'fictional cover'.length + '# Fictional sheet'.length) });
    expect(check.omitted).toHaveLength(expected.length);
    const exported = await fetch(`${base}/${project.id}/bundle-stream`); expect(exported.status, await exported.clone().text()).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    fixture.root = targetRoot;
    const form = new FormData(); form.append('file', new Blob([zip]), 'music-video.zip');
    const response = await fetch(`${base}/import-bundle`, { method: 'POST', body: form }), { project: imported, ...rest } = await response.json();
    expect(response.status, JSON.stringify(rest)).toBe(201); projectIds.push(imported.id); trackIds.push(imported.soundBed.trackId);
    expect(imported.bundleImport.omitted).toEqual(check.omitted);
    expect(imported.excerpts).toEqual([expect.objectContaining({ id: 'e2', status: 'complete', filename: null, contactSheetFilename: null,
      notes: [{ id: 'n1', atSec: 0.5, note: 'Fictional hand is wrong', verdict: 'flagged' }] })]);
    expect(imported.festivalVariants).toEqual([expect.objectContaining({ festival: 'Fictional Fest', render: null, published: {} })]);
    // The renamed song still owns its beat grid, lyric timing and uploaded stem, so a render is not refused.
    expect(() => assertSongAudioCurrent(imported, imported.uploadedAudioFilename)).not.toThrow();
    expect(imported.lyricTimingMasterFilename).toBe(imported.uploadedAudioFilename);
    expect(imported.vocalStemMasterFilename).toBe(imported.uploadedAudioFilename);
    expect(imported.performanceConditioningSource).toBe('vocal-stem');
    expect(await sizeOf('music', imported.vocalStemFilename)).toBe(sizes[4]);
    expect(imported.concept).toEqual({ universeStyle: 'Kept style text' });
    expect(imported.autonomousRun).toBeUndefined();
    expect(imported.productionReview.proof).toBeNull();
    expect(imported.publishKit).toEqual({ copy: { youtube: { title: 'Fictional title' } }, coverArt: { filename: expect.stringMatching(/\.jpg$/), title: 'Fictional' } });
    expect(await readFile(join(PATHS.videoThumbnails, imported.publishKit.coverArt.filename), 'utf8')).toBe('fictional cover');
    expect(imported.soundBed.trackId).not.toBe(bedId);
    const mix = await resolveSoundBedPath(imported);
    expect(mix.path).toContain(targetRoot);
    expect(mix.layers).toEqual([expect.objectContaining({ layerId: 'l1', durationSec: expect.closeTo(1, 1) })]);
    expect((await readFile(join(PATHS.music, imported.audioLayers[0].originalFilename))).length).toBeGreaterThan(0);
    expect(imported.devArtifacts[0].file).toBe(`music-video/${imported.id}/dev/mvd-sheet/v1.md`);
    const artifact = await fetch(`${base}/${imported.id}/dev-artifacts/mvd-sheet/file`);
    expect(artifact.status).toBe(200);
    expect(await artifact.text()).toBe('# Fictional sheet');
    // The imported copy exports again, and a removed layer file is not pinned as retained media.
    await rm(join(PATHS.music, imported.audioLayers[0].originalFilename));
    await projects.mutateProjectRecord(imported.id, current => ({ project: { ...current, audioLayers: [] } }));
    const again = await fetch(`${base}/${imported.id}/bundle-check`);
    expect(again.status, await again.clone().text()).toBe(200);
    await projects.mutateProjectRecord(imported.id, current => ({ project: { ...current, composition: { mode: 'blender' } } }));
    for (const path of ['bundle-check', 'bundle-stream']) {
      const refused = await fetch(`${base}/${imported.id}/${path}`);
      expect(refused.status).toBe(422);
      expect(refused.headers.get('content-disposition')).toBeNull();
      expect((await refused.json()).error).toMatch(/Blender film/);
    }
  } finally { await closeLoopbackServer(server); }
}, 120000);

it.skipIf(!ready)('carries the code behind the shots, and stays readable for older installs without it', async () => {
  const sourceRoot = createTempDataRoot('mv-bundle-code-source-'), targetRoot = createTempDataRoot('mv-bundle-code-target-');
  roots.push(sourceRoot, targetRoot); fixture.root = sourceRoot; fixture.instance = 'fictional-mv-code';
  await mkdir(PATHS.music, { recursive: true });
  const bin = await findFfmpegWithLimiterLatency();
  expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'pcm_s16le', join(PATHS.music, 'song.wav')] })).ok).toBe(true);
  const project = await projects.createProject({ name: `Fictional code ${randomUUID()}`, uploadedAudioFilename: 'song.wav' }); projectIds.push(project.id);
  const code = { files: ['shot-versions/opening-v2-ab12/'], run: 'python scenes/s1/shot.py', note: 'Slower', version: { id: 'opening-v2-ab12', number: 2, from: 'v1' },
    versions: [{ files: ['scenes/s1/', 'engine/draw.py'], run: 'python scenes/s1/shot.py', note: null }] };
  await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
    scenes: [{ sceneId: 's1', order: 0, label: 'Opening', startSec: 0, endSec: 1, codeClip: true, code, takes: [] }] } }));
  const app = express(); app.use(express.json()); app.use('/api/music-video', routes); app.use(errorMiddleware);
  const server = await startLoopbackServer(app), base = `http://127.0.0.1:${server.address().port}/api/music-video`;
  const exportBundle = async () => {
    const exported = await fetch(`${base}/${project.id}/bundle-stream`); expect(exported.status, await exported.clone().text()).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer()), path = join(sourceRoot, `${randomUUID()}.zip`);
    await writeFile(path, zip);
    return { zip, manifest: await withTemporaryStoredZip64(path, async archive => JSON.parse((await archive.readSmall('manifest.json', 4 * 1024 * 1024)).toString())) };
  };
  try {
    const plain = (await exportBundle()).manifest;
    expect(plain.version).toBe(1); expect(plain).not.toHaveProperty('codeFiles');

    const files = { 'engine/draw.py': Buffer.from('# draws'), 'scenes/s1/shot.py': Buffer.from('# shot one'), 'scenes/s1/data/fish.npz': Buffer.from([0, 1, 2, 255]),
      'shot-versions/opening-v2-ab12/scenes/s1/shot.py': Buffer.from('# shot one, slower') };
    const folder = id => join(PATHS.data, 'music-video', id, 'code');
    for (const [path, bytes] of Object.entries(files)) {
      await mkdir(join(folder(project.id), path, '..'), { recursive: true }); await writeFile(join(folder(project.id), path), bytes);
    }
    // Windows has no executable mark.
    const startable = process.platform === 'win32' ? [] : ['engine/draw.py'];
    for (const path of startable) await chmod(join(folder(project.id), path), 0o755);
    const songBytes = (await stat(join(PATHS.music, 'song.wav'))).size;
    expect(await (await fetch(`${base}/${project.id}/bundle-check`)).json()).toMatchObject({ ok: true, sizeBytes: songBytes + Object.values(files).reduce((sum, bytes) => sum + bytes.length, 0) });
    const { zip, manifest } = await exportBundle();
    expect(manifest.version).toBe(4);
    expect(manifest.codeFiles.map(file => file.path)).toEqual(Object.keys(files).sort());
    expect(manifest.codeFiles.filter(file => file.executable).map(file => file.path)).toEqual(startable);

    fixture.root = targetRoot;
    const form = new FormData(); form.append('file', new Blob([zip]), 'music-video.zip');
    const response = await fetch(`${base}/import-bundle`, { method: 'POST', body: form }), { project: imported, ...rest } = await response.json();
    expect(response.status, JSON.stringify(rest)).toBe(201); projectIds.push(imported.id);
    expect(imported.scenes[0]).toMatchObject({ codeClip: true, code });
    for (const [path, bytes] of Object.entries(files)) {
      expect(await readFile(join(folder(imported.id), path))).toEqual(bytes);
      expect(((await stat(join(folder(imported.id), path))).mode & 0o111) !== 0, path).toBe(startable.includes(path));
    }
    const listed = await (await fetch(`${base}/${imported.id}/shot-code`)).json();
    expect(listed.files.map(file => file.path)).toEqual(Object.keys(files).sort());
  } finally { await closeLoopbackServer(server); }
}, 120000);

it.skipIf(!ready)('says the true size of a project with document versions, keeps no derived stem, and refuses a damaged copy', async () => {
  const sourceRoot = createTempDataRoot('mv-bundle-size-source-'), targetRoot = createTempDataRoot('mv-bundle-size-target-');
  roots.push(sourceRoot, targetRoot); fixture.root = sourceRoot; fixture.instance = 'fictional-mv-size';
  await mkdir(PATHS.music, { recursive: true });
  const bin = await findFfmpegWithLimiterLatency();
  for (const [name, hz] of [['song.wav', 440], ['separated.wav', 550]]) {
    expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=1`, '-c:a', 'pcm_s16le', join(PATHS.music, name)] })).ok).toBe(true);
  }
  const name = `Fictional sizes ${randomUUID()}`;
  const project = await projects.createProject({ name, uploadedAudioFilename: 'song.wav' }); projectIds.push(project.id);
  const versions = ['doc-active', 'doc-draft'].map(version => `music-video/${project.id}/composition/${version}`);
  for (const directory of versions) {
    const path = join(PATHS.data, ...directory.split('/')); await mkdir(join(path, 'media'), { recursive: true });
    await writeFile(join(path, 'index.html'), `<p>${directory.split('/').at(-1)}</p>`);
    await writeFile(join(path, 'manifest.json'), JSON.stringify({ version: 1, basis: 'fictional', sections: [], baseDocumentDirectory: versions[0] }));
    // Both versions use the same picture, which the ZIP holds once.
    await writeFile(join(path, 'media', 'shared.bin'), Buffer.alloc(300_000, 7));
  }
  const pointer = directory => ({ directory, entry: 'index.html', source: { kind: 'generated', name: null }, revisionNotes: [] });
  await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
    vocalStemFilename: 'separated.wav', vocalStemMasterFilename: 'song.wav', vocalStemDerived: true, performanceConditioningSource: 'vocal-stem',
    composition: { mode: 'document', document: pointer(versions[0]), documentDraft: pointer(versions[1]) } } }));
  const app = express(); app.use(express.json()); app.use('/api/music-video', routes); app.use(errorMiddleware);
  const server = await startLoopbackServer(app), base = `http://127.0.0.1:${server.address().port}/api/music-video`;
  const upload = bytes => { const form = new FormData(); form.append('file', new Blob([bytes]), 'music-video.zip'); return fetch(`${base}/import-bundle`, { method: 'POST', body: form }); };
  try {
    const check = await (await fetch(`${base}/${project.id}/bundle-check`)).json();
    expect(check.omitted).toEqual(['Vocal stem (separate it from the song again)']);
    const exported = await fetch(`${base}/${project.id}/bundle-stream`); expect(exported.status, await exported.clone().text()).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer()), archivePath = join(sourceRoot, 'fixture.zip');
    await writeFile(archivePath, zip);
    const packed = await withTemporaryStoredZip64(archivePath, async archive => archive.entries.filter(entry => entry.name.startsWith('assets/')).reduce((sum, entry) => sum + entry.size, 0));
    expect(check.sizeBytes).toBe(packed);

    fixture.root = targetRoot;
    const changed = Buffer.from(zip); changed[changed.indexOf(Buffer.alloc(64, 7)) + 1000] ^= 1;
    for (const damaged of [changed, zip.subarray(0, zip.length - 200), zip.subarray(0, 5000)]) {
      const refused = await upload(damaged);
      expect(refused.status).toBe(400);
      expect((await refused.json()).error).toEqual(expect.any(String));
    }
    expect((await query("SELECT id FROM music_video_projects WHERE data->>'name' = $1", [name])).rows).toEqual([{ id: project.id }]);
    expect(await readdir(PATHS.data).catch(() => [])).not.toContain('music-video');

    const response = await upload(zip), { project: imported, ...rest } = await response.json();
    expect(response.status, JSON.stringify(rest)).toBe(201); projectIds.push(imported.id);
    expect(imported.vocalStemFilename ?? null).toBeNull();
    expect(imported.performanceConditioningSource).toBe('master');
    expect(await readFile(join(PATHS.data, ...imported.composition.documentDraft.directory.split('/'), 'index.html'), 'utf8')).toBe('<p>doc-draft</p>');
    const again = await (await fetch(`${base}/${imported.id}/bundle-check`)).json();
    expect(again).toMatchObject({ ok: true, sizeBytes: packed });
  } finally { await closeLoopbackServer(server); }
}, 120000);

it.skipIf(!ready)('leaves out filming locations only when asked, from every media file, and the copy exports again', async () => {
  const sourceRoot = createTempDataRoot('mv-bundle-place-source-');
  roots.push(sourceRoot); fixture.root = sourceRoot; fixture.instance = 'fictional-mv-place';
  await Promise.all([PATHS.images, PATHS.videos, PATHS.music].map(path => mkdir(path, { recursive: true })));
  const bin = await findFfmpegWithLimiterLatency();
  const ffmpeg = async (...args) => expect((await runFfmpegProcess({ bin, args: ['-v', 'error', ...args] })).ok).toBe(true);
  const place = '+12.3456-045.6789/', plainClip = join(PATHS.videos, 'plain.mov'), located = { videos: 'phone.mov', images: 'phone.jpg', music: 'song.m4a' };
  await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=64x32:r=10', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', plainClip);
  await ffmpeg('-display_rotation', '90', '-i', plainClip, '-c', 'copy', '-metadata', `location=${place}`, join(PATHS.videos, located.videos));
  await ffmpeg('-i', plainClip, '-vn', '-c:a', 'copy', '-movflags', 'use_metadata_tags', '-metadata', `com.apple.quicktime.location.ISO6709=${place}`, join(PATHS.music, located.music));
  const picture = () => sharp({ create: { width: 8, height: 4, channels: 3, background: 'blue' } });
  await picture().withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 34/1 56/1' } }).toFile(join(PATHS.images, located.images));
  await picture().png().toFile(join(PATHS.images, 'plain.png'));
  const project = await projects.createProject({ name: `Fictional places ${randomUUID()}`, uploadedAudioFilename: located.music }); projectIds.push(project.id);
  const documentDirectory = `music-video/${project.id}/composition/doc-place`, documentRoot = join(PATHS.data, ...documentDirectory.split('/'));
  await mkdir(documentRoot, { recursive: true });
  await writeFile(join(documentRoot, 'index.html'), '<video src="inside.mov"></video>');
  await writeFile(join(documentRoot, 'manifest.json'), JSON.stringify({ version: 1, basis: 'fictional', sections: [] }));
  await copyFile(join(PATHS.videos, located.videos), join(documentRoot, 'inside.mov'));
  await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
    composition: { mode: 'document', document: { directory: documentDirectory, entry: 'index.html', source: { kind: 'generated', name: null }, revisionNotes: [] } },
    scenes: [{ sceneId: 's1', order: 0, label: 'Opening', startSec: 0, endSec: 1, referenceImageId: located.images, videoHistoryId: 'phone-take',
      takes: [{ takeId: 't1', kind: 'image', assetId: 'plain.png', source: 'manual', status: 'candidate' }] }] } }));
  await mutateVideoHistory(rows => [...rows, { id: 'phone-take', filename: located.videos, modelId: 'example', prompt: 'Phone take', createdAt: '2026-01-01T00:00:00.000Z',
    musicVideo: { projectId: project.id, sceneId: 's1' } }], { stampOrigin: false });
  const app = express(); app.use(express.json()); app.use('/api/music-video', routes); app.use(errorMiddleware);
  const server = await startLoopbackServer(app), base = `http://127.0.0.1:${server.address().port}/api/music-video`;
  /** Export a project and unpack the media into its own folder, one file for each manifest entry. */
  const unpack = async (id, query, folder) => {
    const exported = await fetch(`${base}/${id}/bundle-stream${query}`); expect(exported.status, await exported.clone().text()).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer()), root = join(sourceRoot, folder), archivePath = join(root, 'bundle.zip');
    await mkdir(root); await writeFile(archivePath, zip);
    const files = await withTemporaryStoredZip64(archivePath, async archive => {
      const manifest = JSON.parse((await archive.readSmall('manifest.json', 4 * 1024 * 1024)).toString()), found = [];
      const entries = [...manifest.assets.map(asset => [asset.filename, asset.sha256]), ...manifest.documents[0].files.map(file => [`document-${file.path}`, file.sha256])];
      for (const [name, sha256] of entries) {
        const path = join(root, name);
        await copyFile(await archive.extract(`assets/${sha256}`, sha256), path);
        found.push(path);
      }
      return found;
    });
    return { zip, files, media: files.filter(path => sharedMediaKind(path)) };
  };
  const importInto = async (zip, name) => {
    const root = createTempDataRoot(`mv-bundle-place-${name}-`); roots.push(root); fixture.root = root; fixture.instance = `fictional-mv-place-${name}`;
    const form = new FormData(); form.append('file', new Blob([zip]), 'music-video.zip');
    const response = await fetch(`${base}/import-bundle`, { method: 'POST', body: form }), { project: imported, ...rest } = await response.json();
    expect(response.status, JSON.stringify(rest)).toBe(201); projectIds.push(imported.id);
    return imported;
  };
  const expectNoPlace = async (media) => {
    expect(media.length).toBe(5);
    for (const path of media) {
      expect((await readFile(path)).includes('12.3456'), path).toBe(false);
      expect(await withoutLocation(path, `${path}-unused`, { kind: sharedMediaKind(path) })).toBe(path);
    }
  };
  try {
    const libraryFiles = Object.entries(located).map(([area, name]) => join(PATHS[area], name));
    const library = await Promise.all(libraryFiles.map(path => readFile(path)));
    expect(library[0].includes('12.3456')).toBe(true);
    const exact = await unpack(project.id, '', 'exact');
    for (const [index, path] of libraryFiles.entries()) expect(await readFile(exact.media.find(file => basename(file) === basename(path)))).toEqual(library[index]);

    const clean = await unpack(project.id, '?locations=omit', 'clean');
    await expectNoPlace(clean.media);
    expect(await readFile(join(sourceRoot, 'clean', 'plain.png'))).toEqual(await readFile(join(PATHS.images, 'plain.png')));
    expect(await Promise.all(libraryFiles.map(path => readFile(path)))).toEqual(library);
    expect(await probeVideoDuration(join(sourceRoot, 'clean', located.videos))).toBeCloseTo(1, 1);

    const refused = await fetch(`${base}/${project.id}/bundle-stream?locations=no`); expect(refused.status).toBe(400);
    await writeFile(join(PATHS.images, 'plain.png'), 'not a picture');
    const unchecked = await fetch(`${base}/${project.id}/bundle-stream?locations=omit`);
    expect(unchecked.headers.get('content-disposition')).toBeNull();
    expect((await unchecked.json()).error).toMatch(/^plain\.png: .*cannot check/);

    const importedClean = await importInto(clean.zip, 'clean');
    await expectNoPlace((await unpack(importedClean.id, '', 'clean-again')).media);
    // A project from an exact bundle keeps the located files' digests as provenance; its own clean export replaces them.
    const importedExact = await importInto(exact.zip, 'exact');
    const cleanAgain = await unpack(importedExact.id, '?locations=omit', 'exact-again');
    await expectNoPlace(cleanAgain.media);
    await importInto(cleanAgain.zip, 'last');
  } finally { await closeLoopbackServer(server); }
}, 120000);
