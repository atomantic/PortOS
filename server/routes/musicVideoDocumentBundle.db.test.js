/** Disposable document/draft Music Video bundle round trip through real routes. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { chromium } from 'playwright-core';
import { resolveTestChrome } from '../lib/browserSuiteGate.js';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { createTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

const fixture = vi.hoisted(() => ({ root: '', instance: 'fictional-document-source', fail: false }));
vi.mock('../lib/paths.js', async original => {
  const actual = await original(), wrapped = makePathsProxy(actual, { dataRoot: () => fixture.root });
  return { ...actual, PATHS: new Proxy({}, { get: (_target, key) => wrapped.PATHS[key] }) };
});
vi.mock('../lib/pgFileFacade.js', async original => {
  const actual = await original();
  return { ...actual, isFileBackend: () => false, createRecordStoreBackendSelector: options => actual.createRecordStoreBackendSelector({ ...options, isTestMode: () => false }) };
});
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', async original => mockNoPeerSync(await original()));
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => fixture.instance, UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../services/musicVideo/projects/projectsDB.js', async original => {
  const actual = await original();
  return { ...actual, createImportedMusicVideoRecord: async (...args) => {
    const result = await actual.createImportedMusicVideoRecord(...args);
    if (fixture.fail) throw new Error('injected after document publication');
    return result;
  } };
});
const { checkHealth, close, ensureSchema, query } = await import('../lib/db.js');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Music Video document bundle', health.connected, health.error);
if (ready) await ensureSchema();
const { PATHS } = await import('../lib/fileUtils.js');
const projects = await import('../services/musicVideo/projects/projectsDB.js');
const { mutateVideoHistory, readHistorySnapshot } = await import('../services/videoGen/history.js');
const { findFfmpegWithLimiterLatency } = await import('../lib/ffmpeg/discovery.js');
const { runFfmpegProcess } = await import('../lib/ffmpeg/process.js');
const { default: routes } = await import('./musicVideo/index.js');
const roots = [], projectIds = [];
afterAll(async () => {
  if (ready) {
    await query("DELETE FROM media_assets WHERE data->>'musicVideoImportProjectId' = ANY($1)", [projectIds]);
    await query("DELETE FROM catalog_ingredient_refs WHERE ref_kind = 'music-video' AND ref_id = ANY($1)", [projectIds]);
    await query('DELETE FROM record_audit WHERE record_id = ANY($1)', [projectIds]);
    await query('DELETE FROM music_video_projects WHERE id = ANY($1)', [projectIds]);
  }
  await close(); await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
});

it.skipIf(!ready)('preserves active, draft, revision files and saved playback; refuses conflicts and stays inert until trust', async () => {
  const sourceRoot = createTempDataRoot('mv-doc-source-'), targetRoot = createTempDataRoot('mv-doc-target-');
  roots.push(sourceRoot, targetRoot); fixture.root = sourceRoot;
  await Promise.all([PATHS.videos, PATHS.music].map(path => mkdir(path, { recursive: true })));
  const bin = await findFfmpegWithLimiterLatency();
  expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'color=c=green:s=16x16:r=2', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(PATHS.videos, 'saved.mp4')] })).ok).toBe(true);
  expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'pcm_s16le', join(PATHS.music, 'song.wav')] })).ok).toBe(true);
  const video = await readFile(join(PATHS.videos, 'saved.mp4')), audio = await readFile(join(PATHS.music, 'song.wav'));
  const source = await projects.createProject({ name: `Fictional document video ${randomUUID()}`, uploadedAudioFilename: 'song.wav' }); projectIds.push(source.id);
  const directory = name => `music-video/${source.id}/composition/${name}`;
  const active = directory('doc-active'), draft = directory('doc-draft'), old = directory('doc-old');
  const files = new Map([[active, '<script>globalThis.sourceMustStayInert = "active"</script>'], [draft, '<script>globalThis.sourceMustStayInert = "draft"</script>'], [old, '<script>globalThis.sourceMustStayInert = "old"</script>']]);
  for (const [dir, html] of files) {
    const root = join(PATHS.data, ...dir.split('/')); await mkdir(join(root, 'assets'), { recursive: true });
    await writeFile(join(root, 'index.html'), html); await writeFile(join(root, 'assets', 'same.js'), `globalThis.importedSourceExecuted = true; // ${dir.split('/').at(-1)}`);
    await writeFile(join(root, 'manifest.json'), JSON.stringify({ version: 1, basis: 'fictional', sections: [], song: { sections: [] }, baseDocumentDirectory: active }));
  }
  const revision = { directory: old, parentDirectory: active, note: 'Earlier version', sections: [{ id: 's1', label: null, startSec: 0 }], providerId: null, model: null, createdAt: '2026-01-01' };
  const pointer = dir => ({ directory: dir, entry: 'index.html', updatedAt: '2026-01-01', source: { kind: 'generated', name: null }, revisionNotes: [revision] });
  await projects.mutateProjectRecord(source.id, current => ({ project: { ...current, status: 'ready', audioAnalysis: { durationSec: 1, beats: [], downbeats: [], sections: [] },
    scenes: [{ sceneId: 's1', order: 0, label: 'First', startSec: 0, endSec: 1 }], composition: { mode: 'document', document: pointer(active), documentDraft: pointer(draft) }, renderHistoryId: 'final-example' } }));
  const { basisFor } = await import('../services/musicVideo/documentGeneration.js');
  const { getProject } = await import('../services/musicVideo/projects.js');
  const currentSource = await getProject(source.id);
  for (const dir of files.keys()) await writeFile(join(PATHS.data, ...dir.split('/'), 'manifest.json'), JSON.stringify({
    version: 1, basis: basisFor(currentSource), structuralBasis: basisFor(currentSource, false), sections: [], song: { sections: [] }, baseDocumentDirectory: active,
  }));
  await mutateVideoHistory(rows => [...rows, { id: 'final-example', filename: 'saved.mp4', modelId: 'music-video-document', createdAt: '2026-01-01T00:00:00.000Z', musicVideoProjectId: source.id }], { stampOrigin: false });
  const app = express(); app.use(express.json()); app.use('/api/music-video', routes);
  app.use('/data', (req, res, next) => express.static(fixture.root)(req, res, next)); app.use(errorMiddleware);
  const server = await startLoopbackServer(app), origin = `http://127.0.0.1:${server.address().port}`, base = `${origin}/api/music-video`;
  try {
    const response = await fetch(`${base}/${source.id}/bundle-stream`); expect(response.status, await response.clone().text()).toBe(200);
    const zip = Buffer.from(await response.arrayBuffer()); fixture.root = targetRoot; fixture.instance = 'fictional-document-target';
    const upload = () => { const form = new FormData(); form.append('file', new Blob([zip]), 'documents.zip'); return fetch(`${base}/import-bundle`, { method: 'POST', body: form }); };
    fixture.fail = true; expect((await upload()).status).toBe(500); fixture.fail = false;
    expect((await query("SELECT id FROM music_video_projects WHERE data->>'name' = $1", [source.name])).rows).toEqual([{ id: source.id }]);
    const [partialId] = await readdir(join(PATHS.data, 'music-video'));
    const compositionRoot = join(PATHS.data, 'music-video', partialId, 'composition');
    const [partialVersion] = await readdir(compositionRoot);
    const partialFile = join(compositionRoot, partialVersion, 'index.html'), originalPartial = await readFile(partialFile);
    await writeFile(partialFile, 'unrelated destination content');
    expect((await upload()).status).toBe(409); expect(await readFile(partialFile, 'utf8')).toBe('unrelated destination content');
    await writeFile(partialFile, originalPartial);
    const importedResponse = await upload(), imported = await importedResponse.json();
    expect(importedResponse.status, JSON.stringify(imported)).toBe(201); projectIds.push(imported.project.id);
    expect(imported.project.importedCodeInert).toBe(true);
    const { document, documentDraft } = imported.project.composition, note = document.revisionNotes[0];
    expect(document.directory).not.toBe(active); expect(documentDraft.directory).not.toBe(draft);
    expect(note.directory).not.toBe(old); expect(note.parentDirectory).toBe(document.directory);
    for (const [original, remapped] of [[active, document.directory], [draft, documentDraft.directory], [old, note.directory]]) {
      expect(await readFile(join(PATHS.data, ...remapped.split('/'), 'index.html'), 'utf8')).toBe(files.get(original));
      expect(await readFile(join(PATHS.data, ...remapped.split('/'), 'assets', 'same.js'), 'utf8')).toBe(`globalThis.importedSourceExecuted = true; // ${original.split('/').at(-1)}`);
    }
    expect(await readFile(join(PATHS.music, imported.project.uploadedAudioFilename))).toEqual(audio);
    expect((await fetch(`${base}/${imported.project.id}`)).status).toBe(200);
    const listing = await fetch(`${base}/${imported.project.id}/composition/document`); expect(listing.status).toBe(200);
    expect((await listing.json()).available).toBe(true);
    const candidateResponse = await fetch(`${base}/${imported.project.id}/composition/document/candidate`);
    expect(candidateResponse.status, await candidateResponse.clone().text()).toBe(200);
    expect((await candidateResponse.json()).stale).toBe(false);
    const sourceFile = await fetch(`${base}/${imported.project.id}/composition/document/file?path=assets%2Fsame.js`);
    expect(sourceFile.status).toBe(200); expect(sourceFile.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(sourceFile.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await sourceFile.text()).toBe('globalThis.importedSourceExecuted = true; // doc-active');
    expect(await (await fetch(`${base}/${imported.project.id}/composition/document/playback`)).json()).toEqual({ native: false, reason: 'imported-source-inert' });
    expect((await fetch(`${base}/${imported.project.id}/render`, { method: 'POST' })).status).toBe(409);
    const restoredHistory = (await readHistorySnapshot()).find(row => row.id === imported.project.renderHistoryId);
    expect(await readFile(join(PATHS.videos, restoredHistory.filename))).toEqual(video);
    const chrome = resolveTestChrome();
    if (chrome) {
      app.get('/fixture', (_req, res) => res.type('html').send(`<script src="${base}/${imported.project.id}/composition/document/file?path=assets%2Fsame.js"></script><video controls muted src="/data/videos/${restoredHistory.filename}"></video>`));
      const browser = await chromium.launch({ executablePath: chrome, headless: true, chromiumSandbox: true });
      try { const page = await browser.newPage(); await page.goto(`${origin}/fixture`); await page.locator('video').evaluate(node => node.play());
        await page.waitForFunction(() => document.querySelector('video').currentTime > 0);
        expect(await page.evaluate(() => globalThis.importedSourceExecuted)).toBeUndefined(); }
      finally { await browser.close(); }
    }
    expect((await (await upload()).json()).project.id).toBe(imported.project.id);
    // Prune a historical version while leaving its old import alias in provenance.
    await projects.mutateProjectRecord(imported.project.id, current => ({ project: { ...current, composition: { ...current.composition,
      document: { ...current.composition.document, revisionNotes: [] }, documentDraft: { ...current.composition.documentDraft, revisionNotes: [] } } } }));
    await rm(join(PATHS.data, ...note.directory.split('/')), { recursive: true });
    expect((await projects.getProject(imported.project.id)).bundleImport.documentAliases[old]).toBe(note.directory);
    const reexport = await fetch(`${base}/${imported.project.id}/bundle-stream`); expect(reexport.status, await reexport.clone().text()).toBe(200);
    const rezip = Buffer.from(await reexport.arrayBuffer());
    const cleanRoot = createTempDataRoot('mv-doc-reimport-'); roots.push(cleanRoot); fixture.root = cleanRoot; fixture.instance = 'fictional-document-reimport';
    const form = new FormData(); form.append('file', new Blob([rezip]), 'documents.zip');
    const reResponse = await fetch(`${base}/import-bundle`, { method: 'POST', body: form }), reimported = await reResponse.json();
    expect(reResponse.status, JSON.stringify(reimported)).toBe(201); projectIds.push(reimported.project.id);
    expect(reimported.project.importedCodeInert).toBe(true);
    expect(reimported.project.composition.document.revisionNotes).toEqual([]);
    expect(reimported.project.bundleImport.documentAliases[old]).toBeUndefined();
    const reCandidate = await fetch(`${base}/${reimported.project.id}/composition/document/candidate`);
    expect(reCandidate.status, await reCandidate.clone().text()).toBe(200);
    expect((await reCandidate.json()).stale).toBe(false);
    expect(await readFile(join(PATHS.data, ...reimported.project.composition.documentDraft.directory.split('/'), 'index.html'), 'utf8')).toBe(files.get(draft));
    const trust = await fetch(`${base}/${reimported.project.id}/trust-imported-source`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ acknowledgeLocalExecution: true }) });
    expect(trust.status).toBe(200);
    const afterTrust = await fetch(`${base}/${reimported.project.id}/composition/document/file?path=assets%2Fsame.js`);
    expect(afterTrust.headers.get('content-type')).toMatch(/javascript/);
  } finally { fixture.fail = false; await closeLoopbackServer(server); }
}, 60000);
