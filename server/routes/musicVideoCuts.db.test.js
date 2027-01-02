/** Music Video cuts on PostgreSQL: their rows, what deletes them, and the media-in-use check that reads them. Restore behavior is in musicVideoCuts.test.js. */
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { makePathsProxy, createTempDataRoot, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { checkHealth, close, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('../lib/paths.js', async (original) => {
  const actual = await original();
  const wrapped = makePathsProxy(actual, { dataRoot: () => fixture.root });
  return { ...actual, PATHS: new Proxy({}, { get: (_target, key) => wrapped.PATHS[key] }) };
});
vi.mock('../services/instances.js', async (original) => mockNoPeers(await original()));
vi.mock('../services/instanceIdentity.js', async original => ({ ...await original(), getInstanceId: async () => 'synthetic-local' }));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../lib/trashFiles.js', async (original) => ({ ...(await original()), trashFiles: async (files) => { for (const file of files) if (file) await rm(file, { force: true }); } }));
// Test runners pick the file backends; this suite is about the PostgreSQL rows.
vi.mock('../lib/pgFileFacade.js', async (original) => {
  const actual = await original();
  return { ...actual, isFileBackend: () => false,
    createPgFileFacade: (options) => actual.createPgFileFacade({ ...options, isFile: () => false }),
    createRecordStoreBackendSelector: (options) => actual.createRecordStoreBackendSelector({ ...options, isTestMode: () => false }) };
});

fixture.root = createTempDataRoot('portos-mv-cuts-');
const health = await checkHealth().catch((error) => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Music Video cuts', health.connected, health.error);
if (ready) await ensureSchema();
const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const { default: videoHistoryRoutes } = await import('./videoGenHistory.js');
const store = await import('../services/musicVideo/projects/projects.js');
const { saveCutOf } = await import('../services/musicVideo/cuts/cuts.js');
const { readShotCodeStamps } = await import('../services/musicVideo/shotCodeStamp.js');
const { fileShotCodeClip } = await import('../services/musicVideo/shotCodeClips.js');
const { findFfmpeg } = await import('../lib/ffmpeg.js');
const { saveHistory } = await import('../services/videoGen/history.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use('/api/video-gen', videoHistoryRoutes);
app.use(errorMiddleware);

const ids = [];
async function seed(scenes = []) {
  const { id } = await store.createProject({ name: `Cuts ${randomUUID()}` });
  ids.push(id);
  await store.mutateProjectRecord(id, (project) => ({ project: { ...project, scenes } }));
  return id;
}
async function save(id, label) {
  const res = await request(app).post(`/api/music-video/${id}/cuts`).send({ label });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.cut;
}
const rows = async (id) => (await query('SELECT label FROM music_video_cuts WHERE project_id = $1 ORDER BY created_at', [id])).rows.map(({ label }) => label);

afterAll(async () => {
  if (ready) {
    await query('DELETE FROM music_video_projects WHERE id = ANY($1)', [ids]);
    await close();
  }
  await rm(fixture.root, { recursive: true, force: true });
});

describe.skipIf(!ready)('Music Video cuts on PostgreSQL', () => {
  it('stores a cut as a row, lists its shots and length from there, and restores from it', async () => {
    const id = await seed([{ sceneId: 's1', order: 0, startSec: 0, endSec: 4, prompt: 'Harbor' }, { sceneId: 's2', order: 1, startSec: 4, endSec: 9.5, prompt: 'Street' }]);
    const cut = await save(id, 'Both shots');
    expect(await rows(id)).toEqual(['Both shots']);
    const { body } = await request(app).get(`/api/music-video/${id}/cuts`);
    expect(body.cuts).toEqual([cut]);
    expect(cut).toMatchObject({ shotCount: 2, durationSec: 9.5 });

    await request(app).delete(`/api/music-video/${id}/scenes/s1`);
    const restored = await request(app).post(`/api/music-video/${id}/cuts/${cut.id}/restore`);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.project.scenes.map(({ sceneId }) => sceneId)).toEqual(['s1', 's2']);
    expect(await rows(id)).toEqual(['Both shots', 'Before restoring Both shots']);
  });

  it('keeps no "Before restoring" cut of a restore that failed after saving it', async () => {
    const id = await seed();
    await expect(store.mutateProjectRecord(id, async (_project, { client, storedProject }) => {
      await saveCutOf(storedProject, { label: 'Before restoring example' }, { client });
      throw new Error('example failure');
    })).rejects.toThrow('example failure');
    expect(await rows(id)).toEqual([]);
  });

  it('refuses to delete a clip only a cut uses, until that cut is deleted', async () => {
    const clip = `clip-${randomUUID()}`;
    await saveHistory([{ id: clip, filename: `${clip}.mp4` }]);
    const id = await seed([{ sceneId: 's1', order: 0, startSec: 0, endSec: 4, videoHistoryId: clip }]);
    const cut = await save(id, 'With the clip');
    await request(app).delete(`/api/music-video/${id}/scenes/s1`);

    const refused = await request(app).delete(`/api/video-gen/history/${clip}`);
    expect(refused).toMatchObject({ status: 409, body: { code: 'MEDIA_IN_USE' } });
    expect(refused.body.context.usages).toEqual([expect.objectContaining({ source: 'music-video-cut', title: expect.stringContaining('With the clip') })]);

    await request(app).delete(`/api/music-video/${id}/cuts/${cut.id}`);
    expect((await request(app).delete(`/api/video-gen/history/${clip}`)).status).toBe(200);
  });

  it('keeps the clip a version of the code drew before while another shot or a cut plays it', async () => {
    const ffmpeg = await findFfmpeg();
    if (!ffmpeg) return;
    const id = await seed([{ sceneId: 's1', order: 0, startSec: 0, endSec: 4, code: { files: ['shot.mjs'], run: 'node shot.mjs {out}' } }, { sceneId: 's2', order: 1, startSec: 4, endSec: 8 }]);
    const movie = join(fixture.root, 'drawn.mp4');
    const codeDir = join(fixture.root, 'music-video', id, 'code');
    await mkdir(codeDir, { recursive: true });
    const draw = async (shape) => {
      await writeFile(join(codeDir, 'shot.mjs'), `// synthetic ${shape}`);
      execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=24', '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', movie]);
      const project = await store.getProject(id);
      const stamp = (await readShotCodeStamps(project, { fresh: true }))(project.scenes[0]);
      return (await fileShotCodeClip(id, 's1', { movie, title: shape, code: { version: 'v1', ...stamp } })).id;
    };
    const clips = async () => (await store.getProject(id)).scenes[0].takes.map(({ assetId }) => assetId);
    const plays = (videoHistoryId) => request(app).patch(`/api/music-video/${id}/scenes/s2`).send({ videoHistoryId });

    const circle = await draw('circle');
    await plays(circle);
    const star = await draw('star');
    expect(await clips()).toEqual([circle, star]);
    const cut = await save(id, 'Star and circle');
    await plays(null);
    const heart = await draw('heart');
    expect(await clips()).toEqual([circle, star, heart]);

    await request(app).delete(`/api/music-video/${id}/cuts/${cut.id}`);
    const moon = await draw('moon');
    // The circle is still another shot's unused take; only the unreferenced
    // star and heart are cache derivatives eligible for automatic retirement.
    expect(await clips()).toEqual([circle, moon]);
    const current = await store.getProject(id);
    expect(current.scenes[0].videoHistoryId).toBe(moon);
    expect(current.scenes[1].takes).toContainEqual(expect.objectContaining({ assetId: circle }));
  });

  it('refuses to delete the clip of a shot removed with its part of the song, which only the saved cut uses', async () => {
    const ffmpeg = await findFfmpeg();
    if (!ffmpeg) return;
    const [clip, song] = [`clip-${randomUUID()}`, 'example-song.wav'];
    await mkdir(join(fixture.root, 'music'), { recursive: true });
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=6', '-y', join(fixture.root, 'music', song)]);
    await saveHistory([{ id: clip, filename: `${clip}.mp4` }]);
    const id = await seed([{ sceneId: 's1', order: 0, startSec: 0, endSec: 4 }, { sceneId: 's2', order: 1, startSec: 4, endSec: 6, videoHistoryId: clip }]);
    await store.mutateProjectRecord(id, (project) => ({ project: { ...project, uploadedAudioFilename: song,
      audioAnalysis: { bpm: 120, durationSec: 6, masterFilename: song, beats: [], downbeats: [], sections: [] } } }));
    const removed = await request(app).post(`/api/music-video/${id}/audio-timing/remove-range`).send({ startSec: 4, endSec: 6 });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.project.scenes.map(({ sceneId }) => sceneId)).toEqual(['s1']);
    expect(await rows(id)).toEqual(['Before removing 0:04.0 to 0:06.0']);

    const refused = await request(app).delete(`/api/video-gen/history/${clip}`);
    expect(refused).toMatchObject({ status: 409, body: { code: 'MEDIA_IN_USE' } });
    await request(app).post(`/api/music-video/${id}/cuts/${removed.body.cut.id}/restore`);
    expect((await store.getProject(id)).scenes.find(({ sceneId }) => sceneId === 's2').videoHistoryId).toBe(clip);
  });

  it('deletes cuts with their project here, and with the pruned tombstone after a synced deletion', async () => {
    const here = await seed();
    await save(here, 'Local');
    await request(app).put(`/api/music-video/${here}/library-archive`).send({ archived: true });
    expect((await request(app).delete(`/api/music-video/${here}`)).status).toBe(200);
    expect(await rows(here)).toEqual([]);

    const synced = await seed();
    await save(synced, 'Synced');
    const { deletedAt: _deletedAt, ...record } = await store.getProject(synced);
    const at = new Date(Date.now() + 1000).toISOString();
    await store.mergeProjectsFromSync([{ ...record, deleted: true, deletedAt: at, updatedAt: at }]);
    expect((await request(app).get(`/api/music-video/${synced}/cuts`)).status).toBe(404);
    expect(await rows(synced)).toEqual(['Synced']);
    await query("UPDATE music_video_projects SET deleted_at = '2020-01-01', data = data || '{\"deletedAt\":\"2020-01-01T00:00:00.000Z\"}' WHERE id = $1", [synced]);
    await store.pruneTombstonedProjects(Date.parse('2020-06-01T00:00:00.000Z'));
    expect(await rows(synced)).toEqual([]);
  });
});
