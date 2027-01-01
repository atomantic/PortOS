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
const app = express();
app.use(express.json());
app.use('/api/video-timeline', router);
app.use(errorMiddleware);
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
