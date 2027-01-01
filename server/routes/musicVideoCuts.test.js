/** Music Video cuts through HTTP on the file backend; storage, deletion and in-use checks on PostgreSQL are in musicVideoCuts.db.test.js. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const PREFIX = 'mv-cuts-test-';
vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('mv-cuts-test-') }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
const analyzeAudioFile = vi.hoisted(() => vi.fn());
vi.mock('../lib/audioAnalysis.js', async (original) => ({ ...(await original()), analyzeAudioFile }));

const { default: routes } = await import('./musicVideo/index.js');
const store = await import('../services/musicVideo/projects/projects.js');
const songs = await import('../services/musicVideo/songRevision.js');
const { getCut, insertCut, listCutEdits, removeCut } = await import('../services/musicVideo/cuts/cutStore.js');
const { productionReviewBasis } = await import('../services/musicVideo/productionReview.js');
const { saveHistory } = await import('../services/videoGen/history.js');
const { getTrackUsage } = await import('../services/tracks/usage.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', routes);
app.use(errorMiddleware);

const analysis = (durationSec) => ({ bpm: 120, beats: [0, 1], downbeats: [0], sections: [], durationSec });
const api = (method, path, body) => request(app)[method](`/api/music-video/${path}`).send(body);
async function ok(method, path, body, status = 200) {
  const res = await api(method, path, body);
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
}
const save = async (id, label, note) => (await ok('post', `${id}/cuts`, { label, ...(note ? { note } : {}) }, 201)).cut;
const list = async (id) => (await ok('get', `${id}/cuts`)).cuts;
const restore = (id, cutId) => ok('post', `${id}/cuts/${cutId}/restore`);
const image = (name) => join(lazyTempDataRoot(PREFIX), 'images', name);
/** The board as an edit: every shot field but its takes. */
const board = (project) => project.scenes.map(({ takes: _takes, ...shot }) => shot);
const takeAssets = (project, sceneId) => project.scenes.find((s) => s.sceneId === sceneId).takes.map((t) => t.assetId);

async function seed(fields = {}) {
  const project = await store.createProject({ name: 'Example video', concept: { songStyle: 'Slow folk' }, uploadedAudioFilename: 'song-a.m4a' });
  await store.mutateProjectRecord(project.id, (p) => ({ project: { ...p, status: 'analyzed', audioAnalysis: analysis(30),
    lyricCues: [{ id: 'cue-a', text: 'Line a', startSec: 2, endSec: 6 }, { id: 'cue-b', text: 'Line b', startSec: 12, endSec: 16 }],
    scenes: [
      { sceneId: 's1', order: 0, startSec: 0, endSec: 10, prompt: 'Harbor', referenceImageId: 'one.png' },
      { sceneId: 's2', order: 1, startSec: 10, endSec: 20, prompt: 'Street', referenceImageId: 'two.png', videoHistoryId: 'clip-2' },
      { sceneId: 's3', order: 2, startSec: 20, endSec: 30, prompt: 'Roof', referenceImageId: 'three.png' },
    ], ...fields } }));
  return store.getProject(project.id);
}

beforeEach(async () => {
  for (const dir of ['images', 'videos', 'music']) mkdirSync(join(lazyTempDataRoot(PREFIX), dir), { recursive: true });
  for (const name of ['one.png', 'one-b.png', 'one-c.png', 'two.png', 'three.png']) writeFileSync(image(name), 'synthetic still');
  await saveHistory([{ id: 'clip-2', filename: 'clip-2.mp4' }]);
  analyzeAudioFile.mockReset().mockImplementation(async () => analysis(30));
  songs.__setSongRevisionDepsForTests({ startRetime: async () => null });
});
afterEach(() => songs.__setSongRevisionDepsForTests());
afterAll(cleanupTempDataRoots);

describe('Music Video cuts', () => {
  it('restores the saved board with the same shots, keeps later takes and can go back to the later edit', async () => {
    const original = await seed();
    const { id } = original;
    const cut = await save(id, '  First pass  ', 'Before the recut');
    expect(cut).toMatchObject({ label: 'First pass', note: 'Before the recut', shotCount: 3, durationSec: 30 });
    expect(cut).not.toHaveProperty('data');

    // Change timing, choose another take, render one more and delete a shot.
    await ok('patch', `${id}/scenes/s1`, { startSec: 1, endSec: 8, prompt: 'Harbor at night' });
    const { take } = await ok('post', `${id}/scenes/s1/takes`, { kind: 'image', assetId: 'one-b.png' }, 201);
    await ok('post', `${id}/scenes/s1/takes/${take.takeId}/select`, {});
    await ok('post', `${id}/scenes/s1/takes`, { kind: 'image', assetId: 'one-c.png' }, 201);
    await ok('delete', `${id}/scenes/s2`);
    const later = await store.getProject(id);
    expect(later.scenes.map((s) => s.sceneId)).toEqual(['s1', 's3']);

    const { project, before, missing } = await restore(id, cut.id);
    expect(board(project)).toEqual(board(original));
    expect(missing).toEqual([]);
    expect(takeAssets(project, 's1')).toEqual(['one.png', 'one-b.png', 'one-c.png']);
    // The deleted shot comes back with its own selections as its only takes.
    expect(takeAssets(project, 's2')).toEqual(['two.png', 'clip-2']);
    expect(project.boardUndo ?? null).toBeNull();

    expect(before).toMatchObject({ label: 'Before restoring First pass', shotCount: 2 });
    expect((await list(id)).map((c) => c.label)).toEqual(['Before restoring First pass', 'First pass']);
    const again = await restore(id, before.id);
    expect(board(again.project)).toEqual(board(later));
    expect(takeAssets(again.project, 's1')).toEqual(['one.png', 'one-b.png', 'one-c.png']);
  });

  it('brings a rejected take back into use when the cut had chosen it', async () => {
    const { id } = await seed();
    const { take } = await ok('post', `${id}/scenes/s1/takes`, { kind: 'image', assetId: 'one-b.png' }, 201);
    await ok('post', `${id}/scenes/s1/takes/${take.takeId}/select`, {});
    const cut = await save(id, 'Night still');
    await store.mutateProjectRecord(id, (p) => ({ project: { ...p, scenes: p.scenes.map((s) => (s.sceneId === 's1'
      ? { ...s, referenceImageId: null, takes: s.takes.map((t) => (t.takeId === take.takeId ? { ...t, status: 'rejected' } : t)) } : s)) } }));
    const { project } = await restore(id, cut.id);
    const shot = project.scenes.find((s) => s.sceneId === 's1');
    expect(shot.referenceImageId).toBe('one-b.png');
    expect(shot.takes.find((t) => t.takeId === take.takeId).status).toBe('candidate');
  });

  it('changes the song from a library track in place and restores the previous song, its timing and its approval basis', async () => {
    const original = await seed({ productionReview: { draft: { cast: 'Figure', lyricsMode: 'vocal', timingStatus: 'verified', storyboard: [{ id: 'row-1', sceneId: 's1', action: 'Walk' }] },
      alignmentBasis: 'verified-basis', approvals: { storyboard: { basis: 'approved-basis' } } } });
    const { id } = original;
    const track = { id: 'track-b', title: 'Song B', prompt: 'Fast techno', audioFilename: 'song-b.m4a', lyrics: 'Line a\nA new line' };
    songs.__setSongRevisionDepsForTests({ startRetime: async () => null, getTrack: async () => track });
    const projects = (await store.listProjects({ stored: true })).length;
    const revised = await ok('post', `${id}/song-revision/track`, { trackId: track.id }, 201);
    expect(revised.project).toMatchObject({ id, trackId: 'track-b', uploadedAudioFilename: null, audioAnalysis: null });
    expect(await store.listProjects({ stored: true })).toHaveLength(projects);
    expect(revised.cut.label).toBe('Before changing the song to Song B');

    const { project, before, analysisError } = await restore(id, revised.cut.id);
    expect(project).toMatchObject({ trackId: null, uploadedAudioFilename: 'song-a.m4a', status: 'analyzed', songRevision: null });
    expect(analysisError).toBeNull();
    // The song map comes back as it was set, not from a new analysis.
    expect(analyzeAudioFile).not.toHaveBeenCalled();
    expect(project.audioAnalysis).toEqual(original.audioAnalysis);
    expect(project.lyricCues).toEqual(original.lyricCues);
    const stored = await store.getProject(id);
    expect(stored.productionReview).toEqual(original.productionReview);
    expect(stored.concept.songStyle).toBe('Slow folk');
    expect(productionReviewBasis(stored).storyboard).toBe(productionReviewBasis(original).storyboard);
    expect((await getTrackUsage('track-b')).users).toEqual([{ kind: 'Music Video', id, name: 'Example video' }]);

    const forward = await restore(id, before.id);
    expect(forward.project).toMatchObject({ trackId: 'track-b', songRevision: { trackId: 'track-b', status: 'selected' } });
  });

  it('analyzes the song of a cut saved before cuts kept the analysis, and says so when it cannot', async () => {
    const { id } = await seed();
    const cut = await save(id, 'Song A');
    const saved = await getCut(id, cut.id);
    const { audioAnalysis: _analysis, audioTimingRevisions: _revisions, timed: _timed, ...data } = saved.data;
    const titleCard = { enabled: true, title: 'Example' };
    await removeCut(id, cut.id);
    await insertCut({ ...saved, data });
    await store.updateProject(id, { uploadedAudioFilename: 'song-b.m4a', titleCard });
    const old = (await restore(id, cut.id)).project;
    expect(old.audioAnalysis.durationSec).toBe(30);
    expect(old.titleCard, 'such a cut did not keep the title card, so the current one stays').toMatchObject(titleCard);
    expect(analyzeAudioFile).toHaveBeenCalledWith(expect.stringContaining('song-a.m4a'));

    await store.updateProject(id, { uploadedAudioFilename: 'song-b.m4a' });
    analyzeAudioFile.mockResolvedValue(null);
    const { project, analysisError } = await restore(id, cut.id);
    expect(project).toMatchObject({ uploadedAudioFilename: 'song-a.m4a', audioAnalysis: null, status: 'draft' });
    expect(analysisError).toMatch(/Could not analyze/);
  });

  it('restores around media deleted since the cut and names what is gone', async () => {
    const { id } = await seed();
    const cut = await save(id, 'All stills');
    await store.mutateProjectRecord(id, (p) => ({ project: { ...p, scenes: p.scenes.filter((s) => s.sceneId !== 's2') } }));
    rmSync(image('two.png'));
    const { project, missing } = await restore(id, cut.id);
    expect(missing).toEqual(['image:two.png']);
    expect(project.scenes[1]).toMatchObject({ sceneId: 's2', referenceImageId: null, videoHistoryId: 'clip-2', prompt: 'Street' });
  });

  it('restores the final the cut had, with the evidence it was rendered from', async () => {
    const rendered = { id: 'final-1', filename: 'final-1.mp4', musicVideoRenderDependencies: { marker: 'first' } };
    const { id } = await seed({ status: 'complete', renderHistoryId: 'final-1' });
    await saveHistory([{ id: 'clip-2', filename: 'clip-2.mp4' }, { ...rendered, musicVideoProjectId: id }]);
    writeFileSync(join(lazyTempDataRoot(PREFIX), 'videos', 'final-1.mp4'), 'synthetic video');
    const cut = await save(id, 'Released');
    await store.mutateProjectRecord(id, (p) => ({ project: { ...p, status: 'ready', renderHistoryId: null } }));
    const { project } = await restore(id, cut.id);
    expect(project).toMatchObject({ status: 'complete', renderHistoryId: 'final-1', renderDependencies: { marker: 'first' } });
  });

  it('refuses while production runs, saving nothing and changing nothing', async () => {
    const { id } = await seed();
    const cut = await save(id, 'Quiet');
    await store.mutateProjectRecord(id, (p) => ({ project: { ...p, status: 'rendering', scenes: [] } }));
    const refused = await api('post', `${id}/cuts/${cut.id}/restore`);
    expect(refused).toMatchObject({ status: 409, body: { code: 'MUSIC_VIDEO_CUT_BUSY' } });
    expect((await store.getProject(id)).scenes).toEqual([]);
    expect(await list(id)).toHaveLength(1);
  });

  it('validates input and scopes a cut to its project', async () => {
    const { id } = await seed();
    const other = await seed();
    const cut = await save(id, 'Mine');
    expect((await api('post', `${id}/cuts`, { label: '   ' })).status).toBe(400);
    expect((await api('post', `${id}/cuts`, { label: 'x', data: {} })).status).toBe(400);
    expect((await api('get', 'mv-missing/cuts')).status).toBe(404);
    expect((await api('post', 'mv-missing/cuts', { label: 'x' })).status).toBe(404);
    expect((await api('post', `${other.id}/cuts/${cut.id}/restore`)).status).toBe(404);
    expect((await api('delete', `${other.id}/cuts/${cut.id}`)).status).toBe(404);
    await ok('delete', `${id}/cuts/${cut.id}`);
    expect(await list(id)).toEqual([]);
  });

  it('keeps an audio layer file only a cut uses, and frees it with the cut', async () => {
    const layer = { id: 'layer-1', filename: 'layer-one.wav', label: 'Rain', startSec: 0, durationSec: 5 };
    const { id } = await seed({ audioLayers: [layer] });
    const file = join(lazyTempDataRoot(PREFIX), 'music', layer.filename);
    writeFileSync(file, 'synthetic audio');
    const { existsSync } = await import('node:fs');
    const cut = await save(id, 'With rain');
    await ok('patch', id, { audioLayers: [] });
    expect(existsSync(file)).toBe(true);
    await ok('delete', `${id}/cuts/${cut.id}`);
    expect(existsSync(file)).toBe(false);
  });

  it('goes with its project', async () => {
    const { id } = await seed();
    await save(id, 'Gone soon');
    await ok('put', `${id}/library-archive`, { archived: true });
    await ok('delete', id);
    expect((await listCutEdits()).filter(({ projectId }) => projectId === id)).toEqual([]);
  });
});
