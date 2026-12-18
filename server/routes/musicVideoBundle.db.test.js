/** Disposable endpoint round trip for the footage-based Music Video bundle. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { createTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

const fixture = vi.hoisted(() => ({ root: '', instance: 'fictional-mv-bundle', fail: false }));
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
vi.mock('../services/sharing/peerSync.js', async original => mockNoPeerSync(await original()));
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
const projects = await import('../services/musicVideo/projects/projectsDB.js');
const { createIngredient } = await import('../services/catalogDB/ingredients.js');
const { linkIngredientToRef } = await import('../services/catalogDB/refs.js');
const { mutateVideoHistory, readHistorySnapshot } = await import('../services/videoGen/history.js');
const { findOrCreateMusicVideoCollection, addItem, getCollection, musicVideoCollectionId } = await import('../services/mediaCollections.js');
const { findFfmpegWithLimiterLatency } = await import('../lib/ffmpeg/discovery.js');
const { runFfmpegProcess } = await import('../lib/ffmpeg/process.js');
const { probeVideoDuration } = await import('../lib/ffmpeg/probe.js');
const { default: routes } = await import('./musicVideo/index.js');
const { withTemporaryStoredZip64 } = await import('../lib/seekableStoredZip64.js');
const { streamStoredZip } = await import('../lib/streamingZip.js');
const roots = [], projectIds = [], catalogIds = [], mergeIds = [];
afterAll(async () => {
  if (ready) {
    await query("DELETE FROM media_assets WHERE data->>'musicVideoImportProjectId' = ANY($1)", [projectIds]);
    await query("DELETE FROM catalog_ingredient_refs WHERE ref_kind = 'music-video' AND ref_id = ANY($1)", [projectIds]);
    await query('DELETE FROM music_video_projects WHERE id = ANY($1)', [projectIds]);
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
  expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'color=c=blue:s=16x16:r=2', '-t', '1', '-c:v', 'mpeg4', join(PATHS.videos, 'clip.mp4')] })).ok).toBe(true);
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
  try {
    const exported = await fetch(`${base}/${project.id}/bundle-stream`); expect(exported.status, await exported.clone().text()).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    const sourceArchive = join(sourceRoot, 'fixture.zip'); await writeFile(sourceArchive, zip);
    const unsafeZip = await withTemporaryStoredZip64(sourceArchive, async archive => {
      const manifest = JSON.parse((await archive.readSmall('manifest.json', 4 * 1024 * 1024)).toString());
      manifest.project.composition = { mode: 'code', codeVideo: { source: 'throw new Error("must not run")' } };
      const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }];
      for (const entry of archive.entries.filter(value => value.name.startsWith('assets/'))) entries.push({ name: entry.name, path: await archive.extract(entry.name, entry.name.slice('assets/'.length)) });
      const chunks = []; for await (const chunk of streamStoredZip(entries)) chunks.push(chunk);
      return Buffer.concat(chunks);
    });
    fixture.root = targetRoot;
    const unsafeForm = new FormData(); unsafeForm.append('file', new Blob([unsafeZip]), 'unsafe.zip');
    expect((await fetch(`${base}/import-bundle`, { method: 'POST', body: unsafeForm })).status).toBe(422);
    expect((await query('SELECT id FROM music_video_projects WHERE data->>\'name\' = $1', [project.name])).rows).toEqual([{ id: project.id }]);
    await mkdir(PATHS.images, { recursive: true }); await writeFile(join(PATHS.images, 'new-reference.png'), 'newer reference');
    for (const [id, name] of [[canonicalId, 'Fictional Renamed'], [otherId, 'Fictional Original']]) await createIngredient({ id, type: 'character', name, payload: {}, tags: [] });
    const mergeId = `mv-bundle-merge-${randomUUID()}`; mergeIds.push(mergeId);
    await query('INSERT INTO catalog_ingredient_merges (id, source_id, survivor_id, before_state, after_fingerprint) VALUES ($1,$2,$3,$4::jsonb,$5)', [mergeId, oldId, canonicalId, '{}', 'fixture']);
    await query('INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, metadata) VALUES ($1,$2,$3,$4::jsonb)', [canonicalId, 'new-reference.png', 'reference', '{}']);
    const before = (await query('SELECT id, name, payload, updated_at FROM catalog_ingredients WHERE id = ANY($1) ORDER BY id', [[canonicalId, otherId]])).rows;
    const upload = () => { const form = new FormData(); form.append('file', new Blob([zip]), 'music-video.zip'); return fetch(`${base}/import-bundle`, { method: 'POST', body: form }); };
    fixture.fail = true; expect((await upload()).status).toBe(500); fixture.fail = false;
    expect((await query('SELECT id FROM music_video_projects WHERE data->>\'name\' = $1', [project.name])).rows).toEqual([{ id: project.id }]);
    const partialImage = (await readdir(PATHS.images)).find(name => name.startsWith('film-'));
    expect(partialImage).toBeTruthy(); await writeFile(join(PATHS.images, partialImage), 'unrelated');
    expect((await upload()).status).toBe(409); expect(await readFile(join(PATHS.images, partialImage), 'utf8')).toBe('unrelated');
    await writeFile(join(PATHS.images, partialImage), png);
    const response = await upload(), imported = await response.json(); expect(response.status, JSON.stringify(imported)).toBe(201); projectIds.push(imported.project.id);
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
    expect((await (await upload()).json()).project.id).toBe(imported.project.id);
    expect((await getCollection(musicVideoCollectionId(imported.project.id))).items).toEqual(restoredPool.items);
    expect(imported.project.bundleImport.media.find(item => item.filename === 'frame.png').provenance.sidecars[0].content).toContain('fictional old frame');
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
  } finally { fixture.fail = false; await closeLoopbackServer(server); }
}, 30000);
