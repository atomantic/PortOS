import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockPathsDataRoot, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { timelineCutHash } from '../lib/video/timelineRenders.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'timeline-adoption-' });
const state = vi.hoisted(() => ({ history: [], releaseRows: [], creativeProjects: [] }));
vi.mock('../lib/paths.js', async original => makeProxy(await original()));
vi.mock('../lib/fileUtils.js', async original => makeProxy(await original()));
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', async original => mockNoPeerSync(await original()));
vi.mock('../services/videoGen/history.js', async original => ({
  ...await original(), readHistorySnapshot: async () => state.history, getHistoryItem: async id => state.history.find(entry => entry.id === id), loadHistory: async () => state.history,
}));
vi.mock('../services/creativeDirector/local.js', async original => ({ ...await original(), listProjects: async () => state.creativeProjects }));
vi.mock('../services/musicVideo/publish/platforms.js', async original => ({
  ...await original(), getPublishPlatformsSnapshot: async () => ({ youtube: { enabled: true } }),
}));
vi.mock('../lib/db.js', async original => ({
  ...await original(), query: async sql => {
    if (sql.startsWith('SELECT id, data')) return { rows: state.releaseRows };
    throw Error('Unexpected DB read');
  },
}));
const { PATHS } = await import('../lib/paths.js');
const { default: router } = await import('./videoTimeline.js');
const { getProject, updateProject } = await import('../services/videoTimeline/local.js');
const { writersRoomStore } = await import('../services/writersRoom/store.js');
const { getWorkForSync, listWorkIdsForSync, listWorksForSync, pruneTombstonedWorks } = await import('../services/writersRoom/sync.js');
const { updateFilmChapterCut } = await import('../services/writersRoom/filmChapterCut.js');
const { exportFilmBundle } = await import('../services/writersRoom/filmBundleExport.js');
const { sanitizeWorkForSync } = await import('../services/writersRoom/syncLogic.js');
const { default: writersRoomRouter } = await import('./writersRoom.js');
const { writersRoomEvents } = await import('../services/writersRoomEvents.js');
const app = express();
app.use(express.json());
app.use('/api/video-timeline', router);
app.use(errorMiddleware);
const worksApp = express();
worksApp.use('/api/writers-room', writersRoomRouter);
worksApp.use(errorMiddleware);
const base = '/api/video-timeline';
const projectId = 'fixture-cut';
const path = join(PATHS.data, 'video-projects.json');
const original = {
  id: projectId, name: 'Fictional cut', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  schemaVersion: 2, canvas: { width: 960, height: 720 },
  segments: [{ type: 'clip', clipId: 'clip-id', inSec: 0.5, outSec: 3, volume: 0.8, placementId: '11111111-1111-4111-8111-111111111111' }],
  clips: [{ clipId: 'clip-id', inSec: 0.5, outSec: 3 }],
  overlays: [{ assetKind: 'images', assetFile: 'overlay.png', startSec: 1, durationSec: 1, width: 0.3, x: 0.1, y: 0.2, opacity: 0.8 }],
  audio: { clipVolume: 0.7, tracks: [{ assetKind: 'music', assetFile: 'cue.wav', startSec: 0.5, offsetSec: 0.25, durationSec: 1.5, volume: 0.5, fadeOutSec: 0.25 }] },
  keptRenders: ['finished'],
};
const endpoint = `${base}/projects/${projectId}/film-adoption`;
beforeEach(async () => {
  state.creativeProjects = [];
  await mkdir(PATHS.videos, { recursive: true });
  await writeFile(path, JSON.stringify([original]));
  state.history = [{ id: 'finished', timelineProjectId: projectId, filename: 'finished.mp4', createdAt: '2026-01-02T00:00:00Z', width: 960, height: 720, timelineCutHash: timelineCutHash(await getProject(projectId)) },
    { id: 'unavailable', timelineProjectId: projectId, filename: 'gone.mp4', createdAt: '2026-01-03T00:00:00Z' }];
  await writeFile(join(PATHS.videos, 'finished.mp4'), 'fictional rendered bytes');
  state.releaseRows = [{ id: 'mp-finished', source: { timelineId: projectId, filename: 'finished.mp4' }, name: 'Released film', posts: { youtube: { url: 'https://example.org/watch' } } },
    { id: 'mp-unavailable', source: { timelineId: projectId, filename: 'gone.mp4' }, name: 'Archived unprepared', unprepared: true, archivedAt: '2026-01-04' }];
});
afterAll(cleanup);

it('previews read-only and adopts the exact cut twice without changing the lanes, renders or publication records', async () => {
  const originalBytes = await readFile(path, 'utf8');
  const priorHash = timelineCutHash(await getProject(projectId));
  const history = structuredClone(state.history);
  const receipts = structuredClone(state.releaseRows);
  const preview = await request(app).get(endpoint);
  expect(preview.status).toBe(200);
  expect(preview.body).toMatchObject({ segments: 1, overlays: 1, audioTracks: 1, renders: 2, adopted: false });
  expect(await readFile(path, 'utf8')).toBe(originalBytes);
  expect(await writersRoomStore().listWorks()).toEqual([]);
  const adopt = async () => request(app).post(endpoint).send({ revision: preview.body.revision });
  const first = await adopt();
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ filmId: preview.body.filmId, projectId });
  const linked = JSON.parse(await readFile(path, 'utf8'))[0];
  expect({ ...linked, updatedAt: original.updatedAt }).toMatchObject(original);
  expect(linked.source).toMatchObject({ workId: first.body.filmId, adoptedTimeline: true, independent: true, namedByFilm: false });
  expect(timelineCutHash(await getProject(projectId))).toBe(priorHash);
  expect(await adopt()).toMatchObject({ status: 200, body: first.body });
  expect(JSON.parse(await readFile(path, 'utf8'))[0]).toEqual(linked);
  expect(await writersRoomStore().listWorks()).toHaveLength(1);
  const work = await writersRoomStore().readWork(first.body.filmId);
  expect(work.timelineImport).toEqual({ projectId });
  expect(await writersRoomStore().listWorkSummaries()).toMatchObject([{ id: work.id, timelineImport: { projectId } }]);
  expect(await getWorkForSync(work.id)).toBeNull();
  expect(await listWorkIdsForSync()).not.toContain(work.id);
  expect(await listWorksForSync()).toEqual([]);
  expect(sanitizeWorkForSync(work)).toBeNull();
  expect(sanitizeWorkForSync({ id: work.id })).toBeNull();
  await expect(exportFilmBundle(work.id)).rejects.toThrow(/edit-first Film/);
  await expect(updateFilmChapterCut(work.id, projectId, { expectedUpdatedAt: linked.updatedAt })).rejects.toThrow(/independent edit/);
  expect((await request(app).get(base + '/releases?view=completed')).body.items).toMatchObject([{ id: 'mp-finished', progress: { posted: [{ url: 'https://example.org/watch' }] } }]);
  expect((await request(app).get(base + '/releases?view=archived')).body.items).toMatchObject([{ id: 'mp-unavailable', started: false, unavailable: true }]);
  expect(state.history).toEqual(history);
  expect(state.releaseRows).toEqual(receipts);
  expect(await readFile(join(PATHS.videos, 'finished.mp4'), 'utf8')).toBe('fictional rendered bytes');

  // Simulate a crash after the owner committed but before the independently
  // serialized source link was published. Same deterministic owner is reused.
  await writeFile(path, originalBytes);
  expect((await adopt()).body).toEqual(first.body);
  expect(await writersRoomStore().listWorks()).toHaveLength(1);
  expect(timelineCutHash(await getProject(projectId))).toBe(priorHash);
  await writersRoomStore().writeWork({ ...work, deleted: true, deletedAt: '2001-01-01T00:00:00Z' });
  await writeFile(path, originalBytes);
  expect(await pruneTombstonedWorks(Date.parse('2026-01-01T00:00:00Z'))).toEqual({ pruned: 0 });
  expect((await adopt()).status).toBe(409);
  expect((await writersRoomStore().readWork(work.id, { includeDeleted: true })).deleted).toBe(true);
  await rm(join(PATHS.data, 'writers-room'), { recursive: true, force: true });
});

it('refuses a stale preview before creating an owner, and refuses an occupied deterministic owner', async () => {
  const preview = (await request(app).get(endpoint)).body;
  await updateProject(projectId, { name: 'Edited' });
  expect((await request(app).post(endpoint).send({ revision: preview.revision })).status).toBe(409);
  expect(await writersRoomStore().listWorks()).toEqual([]);
  await writersRoomStore().writeWork({ id: preview.filmId.toUpperCase(), title: 'Collision', kind: 'screenplay', drafts: [] });
  expect((await request(app).get(endpoint)).status).toBe(409);
  expect((await request(app).post(endpoint).send({ revision: preview.revision })).status).toBe(409);
  expect((await getProject(projectId)).source).toBeUndefined();
  await rm(join(PATHS.data, 'writers-room'), { recursive: true, force: true });
});

it('leaves a Creative Director-owned cut alone, including ownership acquired after preview', async () => {
  const preview = await request(app).get(endpoint);
  expect(preview.status).toBe(200);
  state.creativeProjects = [{ timelineProjectId: projectId }];
  expect((await request(app).get(endpoint)).status).toBe(409);
  expect((await request(app).post(endpoint).send({ revision: preview.body.revision })).status).toBe(409);
  expect((await getProject(projectId)).source).toBeUndefined();
});

const adoptedFilm = async () => {
  const { revision } = (await request(app).get(endpoint)).body;
  return (await request(app).post(endpoint).send({ revision })).body.filmId;
};
const worksPage = async () => (await request(worksApp).get('/api/writers-room/works?limit=10')).body.items;

it('renames and deletes the adopted Film with its timeline, announcing both', async () => {
  const filmId = await adoptedFilm();
  const announced = [];
  const listen = event => announced.push(event.workId);
  writersRoomEvents.on('work-changed', listen);
  expect((await request(app).patch(`${base}/projects/${projectId}`).send({ name: 'Renamed cut' })).status).toBe(200);
  expect(await worksPage()).toMatchObject([{ id: filmId, title: 'Renamed cut', timelineImport: { projectId } }]);
  expect((await worksPage())[0].timelineImport.missing).toBeUndefined();
  expect((await request(app).delete(`${base}/projects/${projectId}`)).status).toBe(200);
  writersRoomEvents.off('work-changed', listen);
  expect(await worksPage()).toEqual([]);
  // A recoverable tombstone, not a hard delete.
  expect((await writersRoomStore().readWork(filmId, { includeDeleted: true })).deleted).toBe(true);
  expect(announced).toEqual([filmId, filmId]);
  await rm(join(PATHS.data, 'writers-room'), { recursive: true, force: true });
});

it('keeps the timeline result when the Film cannot be updated', async () => {
  const filmId = await adoptedFilm();
  const store = writersRoomStore();
  const remove = vi.spyOn(store, 'deleteWork').mockRejectedValueOnce(Error('injected'));
  expect((await request(app).delete(`${base}/projects/${projectId}`)).status).toBe(200);
  expect(remove).toHaveBeenCalled();
  remove.mockRestore();
  expect(await getProject(projectId)).toBeNull();
  // The card left behind is marked, so the library can offer Remove.
  expect(await worksPage()).toMatchObject([{ id: filmId, timelineImport: { projectId, missing: true } }]);
  await rm(join(PATHS.data, 'writers-room'), { recursive: true, force: true });
});

it('leaves another Film alone when a timeline is deleted or the delete is refused', async () => {
  const filmId = await adoptedFilm();
  const normalId = 'wr-work-00000000-0000-4000-8000-000000000000';
  const other = { ...original, id: 'normal-cut', source: { kind: 'film', workId: normalId, draftId: 'wr-draft-example', contentHash: 'x'.repeat(64), chapterId: null } };
  await writeFile(path, JSON.stringify([...JSON.parse(await readFile(path, 'utf8')), other]));
  await writersRoomStore().writeWork({ id: normalId, title: 'Normal Film', kind: 'screenplay', drafts: [] });
  expect((await request(app).delete(`${base}/projects/normal-cut`)).status).toBe(200);
  expect((await request(app).delete(`${base}/projects/unknown-cut`)).status).toBe(404);
  expect((await request(app).delete(`${base}/projects/${projectId}?preview=${'0'.repeat(64)}`)).status).toBe(409);
  expect((await writersRoomStore().listWorks()).map(work => work.id).sort()).toEqual([filmId, normalId].sort());
  await rm(join(PATHS.data, 'writers-room'), { recursive: true, force: true });
});

const copyOf = id => request(app).post(`${base}/projects/${id}/duplicate`).send({});
const stored = async () => JSON.parse(await readFile(path, 'utf8'));

it('duplicates a cut with its lanes and shared media, and neither edit, export list nor delete reaches the other', async () => {
  const history = structuredClone(state.history);
  const before = await getProject(projectId);
  const priorHash = timelineCutHash(before);
  const first = await copyOf(projectId);
  expect(first.status).toBe(201);
  const { id } = first.body;
  expect(id).not.toBe(projectId);
  expect(first.body).toMatchObject({ name: 'Fictional cut copy', canvas: original.canvas, segments: original.segments, overlays: original.overlays, audio: original.audio });
  expect(first.body.keptRenders).toBeUndefined();
  expect(first.body.source).toBeUndefined();
  expect(timelineCutHash(await getProject(id))).toBe(priorHash);
  expect((await copyOf(projectId)).body.name).toBe('Fictional cut copy (2)');
  await updateProject(id, { segments: [{ ...original.segments[0], outSec: 2 }] });
  expect(await getProject(projectId)).toEqual(before);
  await updateProject(projectId, { name: 'Renamed original' });
  expect((await getProject(id)).name).toBe('Fictional cut copy');
  const preview = (await request(app).get(`${base}/projects/${id}/storage`)).body;
  expect(preview.rows).toEqual([]);
  expect((await request(app).delete(`${base}/projects/${id}?preview=${preview.preview}`)).status).toBe(200);
  expect(state.history).toEqual(history);
  expect(await readFile(join(PATHS.videos, 'finished.mp4'), 'utf8')).toBe('fictional rendered bytes');
  expect((await copyOf('unknown-cut')).status).toBe(404);
});

it('keeps a copy of a Film cut on its film as an editing copy that Update cut refuses', async () => {
  const source = { kind: 'film', workId: 'wr-work-00000000-0000-4000-8000-000000000000', draftId: 'wr-draft-abc', contentHash: 'a'.repeat(64), chapterId: null,
    managed: true, namedByFilm: true, nativeReleaseId: 'mp-example', nativeContentHash: 'b'.repeat(64) };
  await writeFile(path, JSON.stringify([{ ...original, source }]));
  const copy = (await copyOf(projectId)).body;
  const { nativeReleaseId: _release, nativeContentHash: _hash, ...link } = source;
  expect(copy.source).toEqual({ ...link, managed: false, independent: true, namedByFilm: false, copy: true });
  await expect(updateFilmChapterCut(source.workId, copy.id, { expectedUpdatedAt: copy.updatedAt })).rejects.toThrow(/copy to edit by hand/);
  expect((await stored()).find(project => project.id === projectId).source).toEqual(source);
});

it('duplicates an adopted cut as an ordinary timeline whose rename and delete leave the original Film alone', async () => {
  const filmId = await adoptedFilm();
  const before = await getProject(projectId);
  const { id, source } = (await copyOf(projectId)).body;
  expect(source).toBeUndefined();
  expect((await request(app).get(`${base}/projects/${id}/film-adoption`)).body).toMatchObject({ adopted: false });
  expect((await request(app).patch(`${base}/projects/${id}`).send({ name: 'Short version' })).status).toBe(200);
  expect((await request(app).delete(`${base}/projects/${id}`)).status).toBe(200);
  expect(await worksPage()).toMatchObject([{ id: filmId, title: 'Fictional cut', timelineImport: { projectId } }]);
  expect(await stored()).toHaveLength(1);
  expect(await getProject(projectId)).toEqual(before);
  await rm(join(PATHS.data, 'writers-room'), { recursive: true, force: true });
});
