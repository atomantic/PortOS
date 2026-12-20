/** Disposable end-to-end native Production Film import/export over HTTP. */
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, openAsBlob } from 'node:fs';
import { mkdir, open, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterAll, expect, it, vi } from 'vitest';
import { chromium } from 'playwright-core';
import { resolveTestChrome } from '../../scripts/lib/testChrome.js';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { createTempDataRoot, cleanupTempDataRoots, makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

const fixture = vi.hoisted(() => ({ root: '', instance: 'production-film-fixture', fail: false }));
const space = vi.hoisted(() => ({ calls: 0, exhaustAfter: Infinity }));
// Admission (the first statfs of an upload) sees real space; later calls see a full disk once armed.
vi.mock('node:fs/promises', async original => {
  const actual = await original();
  return { ...actual, statfs: async (...args) => (space.calls++ >= space.exhaustAfter ? { bavail: 0, bsize: 4096 } : actual.statfs(...args)) };
});
vi.mock('../lib/paths.js', async original => {
  const actual = await original();
  const wrapped = makePathsProxy(actual, { dataRoot: () => fixture.root });
  return { ...actual, PATHS: new Proxy({}, { get: (_target, key) => wrapped.PATHS[key] }) };
});
vi.mock('../services/writersRoom/filmBundleCatalogCommit.js', async original => {
  const actual = await original();
  return { ...actual, linkFilmBundleCatalog: async (...args) => {
    const result = await actual.linkFilmBundleCatalog(...args);
    if (fixture.fail && !args[2]?.dryRun) throw new Error('injected Film publication failure');
    return result;
  } };
});
vi.mock('../lib/staticImportGraph.js', async original => ({ ...await original(), staticImportSpecifiersFromSource: vi.fn(() => []) }));
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => fixture.instance, UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../services/codeAnimation/execution.js', async original => ({ ...await original(), getCodeAnimationExecution: async () => ({ executionMode: 'contained', lanes: { blender: { ready: false } }, tools: { blender: {} } }) }));
const { checkHealth, close, ensureSchema, query } = await import('../lib/db.js');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Production Film bundle', health.connected, health.error);
if (ready) await ensureSchema();
const { PATHS } = await import('../lib/fileUtils.js');
const { staticImportSpecifiersFromSource } = await import('../lib/staticImportGraph.js');
const { createIngredient } = await import('../services/catalogDB/ingredients.js');
const { createFilmProject, requireFilmProject } = await import('../services/codeAnimation/films.js');
const { mutateFilmProject } = await import('../services/codeAnimation/projectStore.js');
const { mutateVideoHistory, readHistorySnapshot } = await import('../services/videoGen/history.js');
const { findFfmpegWithLimiterLatency } = await import('../lib/ffmpeg/discovery.js');
const { runFfmpegProcess } = await import('../lib/ffmpeg/process.js');
const { probeVideoDuration } = await import('../lib/ffmpeg/probe.js');
const { default: routes } = await import('./codeAnimationFilms.js');
const { default: codeRoutes } = await import('./codeAnimation.js');
const { default: catalogRoutes } = await import('./catalogIngredients.js');
const { withTemporaryStoredZip64 } = await import('../lib/projectBundles/seekableStoredZip64.js');
const { streamStoredZip } = await import('../lib/streamingZip.js');
const projectIds = [], catalogIds = [], mergeIds = [], roots = [];
afterAll(async () => {
  if (ready) {
    await query("DELETE FROM catalog_ingredient_refs WHERE ref_kind = 'production-film' AND ref_id = ANY($1)", [projectIds]);
    await query('DELETE FROM code_animation_projects WHERE id = ANY($1)', [projectIds]);
    await query('DELETE FROM catalog_ingredient_media WHERE ingredient_id = ANY($1)', [catalogIds]);
    await query('DELETE FROM catalog_ingredient_merges WHERE id = ANY($1)', [mergeIds]);
    await query('DELETE FROM catalog_ingredient_revisions WHERE ingredient_id = ANY($1)', [catalogIds]);
    await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [catalogIds]);
  }
  await close(); cleanupTempDataRoots();
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
});

it.skipIf(!ready)('round trips a Film with media and a canonical Catalog match, then retries after failure', async () => {
  const sourceRoot = createTempDataRoot('production-film-source-');
  const targetRoot = createTempDataRoot('production-film-target-');
  roots.push(sourceRoot, targetRoot);
  fixture.root = sourceRoot;
  const title = `Fictional production film ${randomUUID()}`;
  const source = await createFilmProject({ title, timeline: { durationSec: 6, fps: 24 } });
  projectIds.push(source.id);
  const workspace = join(PATHS.data, 'code-animation', 'films', source.id);
  await mkdir(join(workspace, 'src'), { recursive: true });
  await mkdir(join(workspace, 'renders', 's010', 'stills'), { recursive: true });
  await mkdir(PATHS.images, { recursive: true });
  await mkdir(PATHS.videos, { recursive: true });
  await mkdir(PATHS.music, { recursive: true });
  await mkdir(PATHS.videoThumbnails, { recursive: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const python = "raise RuntimeError('never execute imported source')\n";
  const opaqueBlend = Buffer.from('fictional opaque blend bytes');
  await mkdir(join(workspace, 'src', 'models'), { recursive: true });
  await writeFile(join(workspace, 'src', 'models', 'asset.glb'), Buffer.from('fictional embedded dependency'));
  await writeFile(join(workspace, 'renders', 's010', 'shot.blend'), opaqueBlend);
  await writeFile(join(workspace, 'src', 'film.py'), python);
  await writeFile(join(workspace, 'src', 'film.js'), 'throw new Error("never execute imported code")');
  await writeFile(join(workspace, 'manifest.json'), JSON.stringify({ title, fps: 24, options: [], shots: [{ id: 's010', label: 'Opening', start: 0, end: 6, renderer: 'code', entry: 'film.js', deps: ['film.py', 'models'] }] }));
  await writeFile(join(workspace, 'renders', 's010', 'stills', 't000000000.png'), png);
  await writeFile(join(workspace, 'renders', 's010', 'stills', 'stills.json'), JSON.stringify([{ file: 't000000000.png', timeSec: 0, createdAt: '2026-01-01T00:00:00.000Z' }]));
  await writeFile(join(PATHS.images, 'old-reference.png'), png);
  await writeFile(join(PATHS.videoThumbnails, 'thumb.png'), png);
  const bin = await findFfmpegWithLimiterLatency();
  expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'color=c=blue:s=16x16:r=2', '-t', '1', '-c:v', 'mpeg4', join(PATHS.videos, 'final.mp4')] })).ok).toBe(true);
  expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'pcm_s16le', join(PATHS.music, 'score.wav')] })).ok).toBe(true);
  const soundtrack = await readFile(join(PATHS.music, 'score.wav'));
  const video = await readFile(join(PATHS.videos, 'final.mp4'));
  await writeFile(join(PATHS.videos, 'older-take.mp4'), video);
  await mutateVideoHistory(rows => [...rows, { id: 'fictional-old-take', filename: 'older-take.mp4', thumbnail: 'thumb.png', createdAt: '2025-12-01T00:00:00.000Z', codeAnimation: { projectId: source.id, kind: 'film' } }, { id: 'fictional-final', filename: 'final.mp4', thumbnail: 'thumb.png', createdAt: '2026-01-01T00:00:00.000Z', codeAnimation: { projectId: source.id, kind: 'film' } }], { stampOrigin: false });
  await mutateFilmProject(source.id, current => ({ film: { ...current.film, audio: { source: 'track', filename: 'score.wav' },
    analysis: { durationSec: 6, bpm: 120, beats: [], downbeats: [], sections: [] },
    motionReferences: { s010: [{ id: 'mr-12345678', filename: 'older-take.mp4', inSec: 0, outSec: 1, speed: 1, note: '' }] } }, acceptedOutput: { kind: 'film', videoId: 'fictional-final', filename: 'final.mp4', thumbnail: 'thumb.png', path: '/data/videos/final.mp4' } }));
  const [oldId, canonicalId, otherId] = Array.from({ length: 3 }, () => `cat-chr-${randomUUID()}`);
  catalogIds.push(oldId, canonicalId, otherId);
  await createIngredient({ id: oldId, type: 'character', name: 'Fictional Original', payload: {}, tags: [] });
  await query('INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role) VALUES ($1,$2,$3,$4)', [oldId, 'production-film', source.id, 'cast']);
  await query('INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, metadata) VALUES ($1,$2,$3,$4::jsonb)', [oldId, 'old-reference.png', 'reference', '{}']);
  const app = express(); app.use(express.json()); app.use('/api/code-animation', codeRoutes); app.use('/api/catalog', catalogRoutes);
  app.use('/data', (req, res, next) => express.static(fixture.root)(req, res, next)); app.use(errorMiddleware);
  const server = await startLoopbackServer(app), base = `http://127.0.0.1:${server.address().port}/api/code-animation/films`;
  try {
    const pending = join(workspace, 'renders', 'pending.json');
    await writeFile(pending, '[]');
    expect((await fetch(`${base}/${source.id}/bundle-stream`)).status).toBe(400);
    await unlink(pending);
    const indexPath = join(workspace, 'manifest.json'), originalIndex = await readFile(indexPath);
    const missingIndex = JSON.parse(originalIndex.toString()); missingIndex.shots[0].deps.push('missing.glb');
    await writeFile(indexPath, JSON.stringify(missingIndex));
    const missingExport = await fetch(`${base}/${source.id}/bundle-stream`);
    expect(missingExport.status).toBe(400); expect((await missingExport.json()).error).toContain('unresolved workspace dependency');
    await writeFile(indexPath, originalIndex);
    const response = await fetch(`${base}/${source.id}/bundle-stream`);
    expect(response.status, await response.clone().text()).toBe(200);
    const zip = Buffer.from(await response.arrayBuffer());
    fixture.root = targetRoot;
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'new-reference.png'), 'newer reference');
    for (const [id, name] of [[canonicalId, 'Fictional Renamed'], [otherId, 'Fictional Original']]) await query(
      'INSERT INTO catalog_ingredients (id, type, name, payload, origin_instance_id) VALUES ($1,$2,$3,$4::jsonb,$5)', [id, 'character', name, '{}', 'production-film-fixture']);
    const mergeId = `production-film-merge-${randomUUID()}`; mergeIds.push(mergeId);
    await query('INSERT INTO catalog_ingredient_merges (id, source_id, survivor_id, before_state, after_fingerprint) VALUES ($1,$2,$3,$4::jsonb,$5)', [mergeId, oldId, canonicalId, '{}', 'fixture']);
    await query('INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, metadata) VALUES ($1,$2,$3,$4::jsonb)', [canonicalId, 'new-reference.png', 'reference', '{}']);
    const before = (await query('SELECT id, name, payload, updated_at FROM catalog_ingredients WHERE id = ANY($1) ORDER BY id', [[canonicalId, otherId]])).rows;
    const unsafeZip = await withTemporaryStoredZip64(await (async () => { const path = join(sourceRoot, 'archive.zip'); await writeFile(path, zip); return path; })(), async archive => {
      const manifest = JSON.parse((await archive.readSmall('manifest.json', 4 * 1024 * 1024)).toString());
      manifest.workspace.files[0].path = '../escape';
      const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }];
      for (const entry of archive.entries.filter(value => value.name.startsWith('assets/'))) {
        const sha = entry.name.slice('assets/'.length);
        entries.push({ name: entry.name, path: await archive.extract(entry.name, sha) });
      }
      const chunks = []; for await (const chunk of streamStoredZip(entries)) chunks.push(chunk);
      return Buffer.concat(chunks);
    });
    const malformedIndex = await withTemporaryStoredZip64(join(sourceRoot, 'archive.zip'), async archive => {
      const manifest = JSON.parse((await archive.readSmall('manifest.json', 4 * 1024 * 1024)).toString());
      const indexed = manifest.workspace.files.find(file => file.path === 'manifest.json');
      const oldSha = indexed.sha256, bytes = Buffer.from('{"shots":[null]}');
      indexed.sha256 = createHash('sha256').update(bytes).digest('hex'); indexed.size = bytes.length;
      const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }, { name: `assets/${indexed.sha256}`, data: bytes }];
      for (const entry of archive.entries.filter(value => value.name.startsWith('assets/') && value.name !== `assets/${oldSha}`)) {
        entries.push({ name: entry.name, path: await archive.extract(entry.name, entry.name.slice('assets/'.length)) });
      }
      const chunks = []; for await (const chunk of streamStoredZip(entries)) chunks.push(chunk);
      return Buffer.concat(chunks);
    });
    const missingDependency = await withTemporaryStoredZip64(join(sourceRoot, 'archive.zip'), async archive => {
      const manifest = JSON.parse((await archive.readSmall('manifest.json', 4 * 1024 * 1024)).toString());
      const indexed = manifest.workspace.files.find(file => file.path === 'manifest.json');
      const oldSha = indexed.sha256;
      const index = JSON.parse((await readFile(await archive.extract(`assets/${oldSha}`, oldSha))).toString());
      index.shots[0].deps.push('not-in-workspace.png');
      const bytes = Buffer.from(JSON.stringify(index));
      indexed.sha256 = createHash('sha256').update(bytes).digest('hex'); indexed.size = bytes.length;
      const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }, { name: `assets/${indexed.sha256}`, data: bytes }];
      for (const entry of archive.entries.filter(value => value.name.startsWith('assets/') && value.name !== `assets/${oldSha}`)) {
        entries.push({ name: entry.name, path: await archive.extract(entry.name, entry.name.slice('assets/'.length)) });
      }
      const chunks = []; for await (const chunk of streamStoredZip(entries)) chunks.push(chunk);
      return Buffer.concat(chunks);
    });
    const missingForm = new FormData(); missingForm.append('file', new Blob([missingDependency]), 'missing.zip');
    const missingResponse = await fetch(`${base}/import-bundle`, { method: 'POST', body: missingForm });
    expect(missingResponse.status).toBe(400);
    expect((await missingResponse.json()).error).toContain('unresolved workspace dependency');
    const invalidIndexForm = new FormData(); invalidIndexForm.append('file', new Blob([malformedIndex]), 'unsafe.zip');
    expect((await fetch(`${base}/import-bundle`, { method: 'POST', body: invalidIndexForm })).status).toBe(400);
    const unsafeForm = new FormData(); unsafeForm.append('file', new Blob([unsafeZip]), 'unsafe.zip');
    expect((await fetch(`${base}/import-bundle`, { method: 'POST', body: unsafeForm })).status).toBe(400);
    expect(existsSync(join(PATHS.data, 'code-animation', 'films'))).toBe(false);
    const upload = () => { const form = new FormData(); form.append('file', new Blob([zip]), 'film.zip'); return fetch(`${base}/import-bundle`, { method: 'POST', body: form }); };
    space.calls = 0; space.exhaustAfter = 1;
    const full = await upload();
    space.exhaustAfter = Infinity;
    expect(full.status).toBe(507);
    expect(await full.json()).toMatchObject({ code: 'BUNDLE_NO_SPACE', error: expect.stringContaining('stage Film') });
    fixture.fail = true;
    expect((await upload()).status).toBe(500);
    fixture.fail = false;
    expect((await query('SELECT id FROM code_animation_projects WHERE title = $1', [title])).rows).toEqual([{ id: source.id }]);
    const [partialId] = (await readdir(join(PATHS.data, 'code-animation', 'films'))).filter(value => !value.startsWith('.'));
    const partialSource = join(PATHS.data, 'code-animation', 'films', partialId, 'src', 'film.py');
    await writeFile(partialSource, 'unrelated user content');
    expect((await upload()).status).toBe(409);
    expect(await readFile(partialSource, 'utf8')).toBe('unrelated user content');
    await writeFile(partialSource, python);
    const imported = await upload(), result = await imported.json();
    expect(imported.status, JSON.stringify(result)).toBe(201);
    projectIds.push(result.project.id);
    expect(result.report.catalog).toEqual([expect.objectContaining({ sourceId: oldId, targetId: canonicalId, action: 'reuse', referenceMismatch: true })]);
    expect((await query("SELECT ingredient_id, role FROM catalog_ingredient_refs WHERE ref_kind = 'production-film' AND ref_id = $1 AND deleted = false", [result.project.id])).rows)
      .toEqual([{ ingredient_id: canonicalId, role: 'cast' }]);
    expect((await requireFilmProject(result.project.id)).film.importedCodeInert).toBe(true);
    const openedProject = await fetch(`http://127.0.0.1:${server.address().port}/api/code-animation/projects/${result.project.id}`);
    expect(openedProject.status).toBe(200);
    expect((await openedProject.json()).film.importedCodeInert).toBe(true);
    const catalogResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/catalog/refs/production-film/${result.project.id}/ingredients`);
    expect(catalogResponse.status).toBe(200);
    expect(await catalogResponse.json()).toEqual([expect.objectContaining({ ingredient: expect.objectContaining({ id: canonicalId, name: 'Fictional Renamed' }), role: 'cast' })]);
    const state = await fetch(`${base}/${result.project.id}/blender`);
    expect(state.status).toBe(200);
    const stateBody = await state.json();
    expect(stateBody.importedCodeInert).toBe(true);
    expect(staticImportSpecifiersFromSource).not.toHaveBeenCalled();
    expect(stateBody.renders.s010.stills).toEqual([expect.objectContaining({ file: 's010/stills/t000000000.png' })]);
    expect(stateBody.motionReferences.s010).toEqual([expect.objectContaining({ missing: false })]);
    expect(stateBody.audioUrl).toContain(encodeURIComponent(result.project.film.audio.filename));
    expect(await readFile(join(PATHS.music, result.project.film.audio.filename))).toEqual(soundtrack);
    const sourceRead = await fetch(`${base}/${result.project.id}/blender/file?path=film.py`);
    expect(sourceRead.status).toBe(200);
    expect((await sourceRead.json()).content).toBe(python);
    const sync = await fetch(`${base}/${result.project.id}/blender/sync`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(sync.status).toBe(409);
    expect((await sync.json()).code).toBe('FILM_IMPORTED_SOURCE_INERT');
    expect(await readFile(join(PATHS.data, 'code-animation', 'films', result.project.id, 'src', 'film.py'), 'utf8')).toBe(python);
    expect(await readFile(join(PATHS.data, 'code-animation', 'films', result.project.id, 'renders', 's010', 'shot.blend'))).toEqual(opaqueBlend);
    expect(await readFile(join(PATHS.data, 'code-animation', 'films', result.project.id, 'src', 'models', 'asset.glb'), 'utf8')).toBe('fictional embedded dependency');
    const still = await fetch(`${base}/${result.project.id}/blender/media?path=s010%2Fstills%2Ft000000000.png`);
    expect(still.status).toBe(200); expect(Buffer.from(await still.arrayBuffer())).toEqual(png);
    const restored = result.project.acceptedOutput;
    expect(await readFile(join(PATHS.videos, restored.filename))).toEqual(video);
    const servedVideo = await fetch(`http://127.0.0.1:${server.address().port}${restored.path}`);
    expect(servedVideo.status).toBe(200);
    expect(Buffer.from(await servedVideo.arrayBuffer())).toEqual(video);
    expect(await probeVideoDuration(join(PATHS.videos, restored.filename))).toBeCloseTo(1, 1);
    expect((await readHistorySnapshot()).filter(row => row.codeAnimation?.projectId === result.project.id)).toHaveLength(2);
    const historyResponse = await fetch(`${base}/${result.project.id}/video-history`);
    expect(historyResponse.status).toBe(200);
    const history = await historyResponse.json();
    expect(history).toHaveLength(2);
    expect(history.map(row => row.createdAt)).toEqual(['2026-01-01T00:00:00.000Z', '2025-12-01T00:00:00.000Z']);
    expect(Buffer.from(await (await fetch(`http://127.0.0.1:${server.address().port}${history[1].path}`)).arrayBuffer())).toEqual(video);
    expect((await (await upload()).json()).project.id).toBe(result.project.id);
    expect((await query('SELECT id, name, payload, updated_at FROM catalog_ingredients WHERE id = ANY($1) ORDER BY id', [[canonicalId, otherId]])).rows).toEqual(before);
    expect(await readFile(join(PATHS.images, 'new-reference.png'), 'utf8')).toBe('newer reference');
    expect(await readFile(join(PATHS.images, result.project.bundleImport.media.find(item => item.filename === 'old-reference.png').localFilename))).toEqual(png);
    expect((await fetch(`${base}/${result.project.id}/bundle-stream`)).status).toBe(200);
    const badTrust = await fetch(`${base}/${result.project.id}/trust-imported-source`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(badTrust.status).toBe(400);
    expect((await requireFilmProject(result.project.id)).film.importedCodeInert).toBe(true);
    const trust = await fetch(`${base}/${result.project.id}/trust-imported-source`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ acknowledgeLocalExecution: true }) });
    expect(trust.status).toBe(200);
    expect((await trust.json()).film.importedCodeInert).toBeUndefined();
    expect((await requireFilmProject(result.project.id)).bundleImport.trustedAt).toBeTruthy();
    expect(staticImportSpecifiersFromSource).not.toHaveBeenCalled();
    const trustedExport = await fetch(`${base}/${result.project.id}/bundle-stream`);
    expect(trustedExport.status).toBe(200);
    const trustedZip = Buffer.from(await trustedExport.arrayBuffer());
    // A second installation has no source identity. It must create it once.
    await query('DELETE FROM catalog_ingredient_merges WHERE id = $1', [mergeId]);
    await query('DELETE FROM catalog_ingredient_refs WHERE ingredient_id = $1', [oldId]);
    await query('DELETE FROM catalog_ingredient_media WHERE ingredient_id = $1', [oldId]);
    await query('DELETE FROM catalog_ingredient_revisions WHERE ingredient_id = $1', [oldId]);
    await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [[oldId, otherId]]);
    const cleanRoot = createTempDataRoot('production-film-clean-'); roots.push(cleanRoot);
    fixture.root = cleanRoot; fixture.instance = 'production-film-clean-install';
    const cleanResponse = await upload(), clean = await cleanResponse.json();
    expect(cleanResponse.status, JSON.stringify(clean)).toBe(201);
    projectIds.push(clean.project.id);
    expect(clean.project.film.importedCodeInert).toBe(true);
    expect((await fetch(`http://127.0.0.1:${server.address().port}/api/code-animation/projects/${clean.project.id}`)).status).toBe(200);
    const cleanLinks = await (await fetch(`http://127.0.0.1:${server.address().port}/api/catalog/refs/production-film/${clean.project.id}/ingredients`)).json();
    expect(cleanLinks).toEqual([expect.objectContaining({ ingredient: expect.objectContaining({ id: oldId }), role: 'cast' })]);
    expect(clean.report.catalog).toEqual([expect.objectContaining({ sourceId: oldId, targetId: oldId, action: 'create' })]);
    expect((await query('SELECT id FROM catalog_ingredients WHERE id = $1', [oldId])).rows).toEqual([{ id: oldId }]);
    expect((await query("SELECT ingredient_id, role FROM catalog_ingredient_refs WHERE ref_kind = 'production-film' AND ref_id = $1 AND deleted = false", [clean.project.id])).rows)
      .toEqual([{ ingredient_id: oldId, role: 'cast' }]);
    expect(await readFile(join(PATHS.videos, clean.project.acceptedOutput.filename))).toEqual(video);
    const cleanRetry = await (await upload()).json();
    expect(cleanRetry.project.id).toBe(clean.project.id);
    expect(cleanRetry.report.reusedImport).toBe(true);
    const thirdRoot = createTempDataRoot('production-film-reexport-'); roots.push(thirdRoot);
    fixture.root = thirdRoot; fixture.instance = 'production-film-reexport-install';
    const reexportForm = new FormData(); reexportForm.append('file', new Blob([trustedZip]), 'film.zip');
    const reimportResponse = await fetch(`${base}/import-bundle`, { method: 'POST', body: reexportForm });
    const reimport = await reimportResponse.json();
    expect(reimportResponse.status, JSON.stringify(reimport)).toBe(201); projectIds.push(reimport.project.id);
    expect(reimport.project.film.importedCodeInert).toBe(true);
    expect((await fetch(`http://127.0.0.1:${server.address().port}/api/code-animation/projects/${reimport.project.id}`)).status).toBe(200);
    expect(reimport.report.catalog).toEqual([expect.objectContaining({ targetId: canonicalId, action: 'reuse' })]);
    const retained = reimport.project.bundleImport.media.find(item => item.sha256 === result.project.bundleImport.media.find(value => value.filename === 'old-reference.png').sha256);
    expect(await readFile(join(PATHS.images, retained.localFilename))).toEqual(png);
  } finally { fixture.fail = false; await closeLoopbackServer(server); }
}, 30000);


it.skipIf(!ready)('streams a Production Film archive larger than 64 MiB through both endpoints', async () => {
  const sourceRoot = createTempDataRoot('production-film-large-source-'), targetRoot = createTempDataRoot('production-film-large-target-');
  roots.push(sourceRoot, targetRoot); fixture.root = sourceRoot; fixture.instance = 'production-film-large-install';
  const source = await createFilmProject({ title: `Fictional large Film ${randomUUID()}`, timeline: { durationSec: 6, fps: 24 } });
  projectIds.push(source.id);
  const directory = join(PATHS.data, 'code-animation', 'films', source.id, 'renders', 's010', 'final');
  await mkdir(directory, { recursive: true });
  const size = 65 * 1024 * 1024, file = await open(join(directory, 'shot.mp4'), 'wx');
  try { await file.truncate(size); } finally { await file.close(); }
  const app = express(); app.use('/api/code-animation/films', routes);
  app.get('/fixture', (_req, res) => res.type('html').send(`<a id="download" href="/api/code-animation/films/${source.id}/bundle-stream" download="film.zip">Export</a><input id="bundle" type="file">`));
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app), origin = `http://127.0.0.1:${server.address().port}`, base = `${origin}/api/code-animation/films`;
  let browser;
  try {
    const zipPath = join(sourceRoot, 'large.zip'), chrome = resolveTestChrome();
    let page;
    if (chrome) {
      browser = await chromium.launch({ executablePath: chrome, headless: true, chromiumSandbox: true });
      page = await browser.newPage({ acceptDownloads: true });
      await page.goto(`${origin}/fixture`);
      const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
      await download.saveAs(zipPath);
    } else {
      const exported = await fetch(`${base}/${source.id}/bundle-stream`);
      expect(exported.status).toBe(200);
      await pipeline(Readable.fromWeb(exported.body), createWriteStream(zipPath));
    }
    expect((await stat(zipPath)).size).toBeGreaterThan(size);
    fixture.root = targetRoot;
    if (page) await page.setInputFiles('#bundle', zipPath);
    const upload = async () => {
      if (page) return page.evaluate(async () => {
        const form = new FormData(); form.append('file', document.querySelector('#bundle').files[0]);
        const response = await fetch('/api/code-animation/films/import-bundle', { method: 'POST', body: form });
        return { status: response.status, body: await response.json() };
      });
      const form = new FormData(); form.append('file', await openAsBlob(zipPath), 'large.zip');
      const response = await fetch(`${base}/import-bundle`, { method: 'POST', body: form });
      return { status: response.status, body: await response.json() };
    };
    const response = await upload(), result = response.body;
    expect(response.status, JSON.stringify(result)).toBe(201); projectIds.push(result.project.id);
    const restored = join(PATHS.data, 'code-animation', 'films', result.project.id, 'renders', 's010', 'final', 'shot.mp4');
    expect((await stat(restored)).size).toBe(size);
    const retry = (await upload()).body;
    expect(retry.project.id).toBe(result.project.id); expect(retry.report.reusedImport).toBe(true);
  } finally { await browser?.close(); await closeLoopbackServer(server); }
}, 180000);

it.skipIf(!ready)('round trips a frame-heavy Production workspace beyond 4095 distinct entries', async () => {
  const sourceRoot = createTempDataRoot('production-film-frames-source-'), targetRoot = createTempDataRoot('production-film-frames-target-');
  roots.push(sourceRoot, targetRoot); fixture.root = sourceRoot; fixture.instance = 'production-film-frames-source';
  const source = await createFilmProject({ title: `Fictional frame sequence ${randomUUID()}`, timeline: { durationSec: 6, fps: 24 } });
  projectIds.push(source.id);
  const frameDir = join(PATHS.data, 'code-animation', 'films', source.id, 'renders', 's010', 'frames');
  await mkdir(frameDir, { recursive: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const count = 4100, name = index => `frame-${String(index).padStart(5, '0')}.png`;
  const contents = index => Buffer.concat([png, Buffer.from(String(index))]);
  for (let base = 0; base < count; base += 100) await Promise.all(Array.from({ length: Math.min(100, count - base) }, (_, offset) => {
    const index = base + offset; return writeFile(join(frameDir, name(index)), contents(index));
  }));
  const app = express(); app.use('/api/code-animation/films', routes); app.use(errorMiddleware);
  const server = await startLoopbackServer(app), base = `http://127.0.0.1:${server.address().port}/api/code-animation/films`;
  const start = performance.now();
  try {
    const exported = await fetch(`${base}/${source.id}/bundle-stream`); expect(exported.status, await exported.clone().text()).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    fixture.root = targetRoot; fixture.instance = 'production-film-frames-target';
    const form = new FormData(); form.append('file', new Blob([zip]), 'frames.zip');
    const response = await fetch(`${base}/import-bundle`, { method: 'POST', body: form }), body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201); projectIds.push(body.project.id);
    const restored = join(PATHS.data, 'code-animation', 'films', body.project.id, 'renders', 's010', 'frames');
    expect((await readdir(restored)).sort()).toEqual(Array.from({ length: count }, (_, index) => name(index)));
    for (let index = 0; index < count; index++) expect(await readFile(join(restored, name(index)))).toEqual(contents(index));
    expect(body.project.film.importedCodeInert).toBe(true);
    expect((await fetch(`${base}/${body.project.id}/blender`)).status).toBe(200);
    process.stdout.write(`Frame-heavy fixture: ${count} unique files, ${zip.length} archive bytes, ${Math.round(performance.now() - start)} ms\n`);
  } finally { await closeLoopbackServer(server); }
}, 180000);
