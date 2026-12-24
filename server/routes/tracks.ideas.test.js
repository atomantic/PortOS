/** One track per idea: import as a take, rate takes, and merge tracks, over the real file stores. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-track-ideas-') }));
vi.mock('../services/instances.js', () => mockNoPeers());
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
// No network, browser or ffmpeg: a Suno song is a page string and some bytes.
vi.mock('../lib/safeUrlFetch.js', async (importOriginal) => ({
  ...(await importOriginal()), fetchPublicText: vi.fn(), fetchPublicBinary: vi.fn(), resolvePublicUrl: vi.fn(),
}));
vi.mock('../lib/ffmpeg.js', async (importOriginal) => ({ ...(await importOriginal()), probeVideoDuration: vi.fn(async () => 120) }));
vi.mock('../services/musicVideo/autonomous/autonomousSuno.js', () => ({
  generateSunoSong: vi.fn(async () => { throw new Error('Sign in to Suno'); }),
  readSunoSongPage: vi.fn(async () => { throw new Error('Sign in to Suno'); }),
}));
let downloads = 0;
vi.mock('../services/pipeline/musicLibrary.js', async (importOriginal) => ({
  ...(await importOriginal()),
  importUploadedTrack: vi.fn(async () => ({ filename: `suno-${++downloads}.mp3`, sizeBytes: 3 })),
}));
// The real DAW store, with a switch that fails one save part-way through a merge.
vi.mock('../services/dawSessions/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, patchDawSession: vi.fn(actual.patchDawSession) };
});
afterAll(cleanupTempDataRoots);

const { default: tracksRoutes } = await import('./tracks.js');
const { fetchPublicText, fetchPublicBinary } = await import('../lib/safeUrlFetch.js');
const { PATHS } = await import('../lib/fileUtils.js');
const tracks = await import('../services/tracks/index.js');
const albums = await import('../services/albums/index.js');
const { createAlbumWithTracks } = await import('../services/trackAlbumMembership.js');
const { createDawSession, getDawSession, patchDawSession } = await import('../services/dawSessions/index.js');
const { createProject, updateProject } = await import('../services/musicVideo/projects/projects.js');
const { saveCut } = await import('../services/musicVideo/cuts/cuts.js');
const { writeRaw } = await import('../services/games/store.js');
const brainStorage = await import('../services/brain/brainStorage.js');
const intelStore = await import('../services/trackAudioIntel/file.js');
const { startSunoImport, attachSunoImportSseClient } = await import('../services/trackSunoImport.js');

const app = express();
app.use(express.json());
app.use('/api/tracks', tracksRoutes);
app.use(errorMiddleware);

const SONG = '33333333-3333-4333-8333-333333333333';
const page = (id, title) => `<script>self.__next_f.push([1,${JSON.stringify(`5:${JSON.stringify({ id, title, metadata: { prompt: '[Verse]\nwords', tags: 'folk' } })}\n`)}])</script>`;

const importSong = async (id, title, options) => {
  fetchPublicText.mockResolvedValue(page(id, title));
  const { jobId } = await startSunoImport(`https://suno.com/song/${id}`, options);
  return new Promise((resolve) => {
    attachSunoImportSseClient(jobId, {
      writeHead() {}, on() {}, end() {},
      write(line) {
        const frame = JSON.parse(line.replace('data: ', ''));
        if (['complete', 'error'].includes(frame.type)) resolve(frame);
      },
    });
  });
};

const take = (id, audioFilename, extra = {}) => ({ id, audioFilename, createdAt: '2026-12-01T00:00:00.000Z', ...extra });
const makeTrack = (title, renders, extra = {}) => tracks.createTrack({ title, audioFilename: renders[0]?.audioFilename || '', renders, ...extra });
const liveIds = async () => (await tracks.listTracks()).map((track) => track.id);

beforeEach(async () => {
  fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from('ID3'), contentType: 'audio/mpeg' });
  await mkdir(PATHS.music, { recursive: true });
});

describe('import as a take', () => {
  it('adds one take without a new track or a new active take, once per song even when run twice at once', async () => {
    const idea = await makeTrack('Tides', [take('render-first', 'tides-1.mp3')]);
    const before = await liveIds();

    const frames = await Promise.all([
      importSong(SONG, 'Tides 2', { trackId: idea.id }),
      importSong(SONG, 'Tides 2', { trackId: idea.id }),
    ]);

    expect(frames.map((frame) => frame.type)).toEqual(['complete', 'complete']);
    expect(frames.filter((frame) => frame.reused)).toHaveLength(1);
    expect(frames[0].renderId).toBe(frames[1].renderId);
    const saved = await tracks.getTrack(idea.id);
    expect(await liveIds()).toEqual(before);
    expect(saved.audioFilename).toBe('tides-1.mp3');
    expect(saved.renders.map((render) => render.sunoSongId)).toEqual([undefined, SONG]);
    expect(saved.renders[1]).toMatchObject({ title: 'Tides 2', lyrics: '[Verse]\nwords', prompt: 'folk' });
  });

  it('creates one new track for two imports at once, and offers the track it looks like', async () => {
    const original = await makeTrack('Harbor Lights', [take('render-h', 'harbor.mp3')]);
    const song = '44444444-4444-4444-8444-444444444444';
    const count = (await liveIds()).length;

    const frames = await Promise.all([importSong(song, 'Harbor Lights (2)'), importSong(song, 'Harbor Lights (2)')]);

    expect(await liveIds()).toHaveLength(count + 1);
    expect(frames.filter((frame) => frame.takeCandidate)).toEqual([
      expect.objectContaining({ takeCandidate: { id: original.id, title: 'Harbor Lights' } }),
    ]);
    // Nothing merged by itself.
    expect((await tracks.getTrack(original.id)).renders).toHaveLength(1);
  });

  it('refuses a take for a track that does not exist', async () => {
    const res = await request(app).post('/api/tracks/import/suno').send({ url: `https://suno.com/song/${SONG}`, trackId: 'track-missing' });
    expect(res.status).toBe(404);
  });
});

describe('take rating and note', () => {
  it('saves them, keeps absent fields, clears on null or empty, and lists rated takes', async () => {
    const track = await makeTrack('Rated', [take('render-a', 'rated-a.mp3', { prompt: 'slow folk', lyrics: 'la' }), take('render-b', 'rated-b.mp3')]);
    const url = `/api/tracks/${track.id}/renders/render-a`;

    expect((await request(app).patch(url).send({ rating: 'up', note: 'best chorus' })).status).toBe(200);
    const { ratedAt } = (await request(app).get(`/api/tracks/${track.id}`)).body.renders[0];
    expect(Date.parse(ratedAt)).not.toBeNaN();
    await request(app).patch(url).send({ title: 'Keeper' });
    // A new name is not a new judgement.
    expect((await request(app).get(`/api/tracks/${track.id}`)).body.renders[0].ratedAt).toBe(ratedAt);
    const rated = await request(app).get('/api/tracks?view=takes&rating=up&q=rated');
    expect(rated.body).toEqual([expect.objectContaining({
      trackId: track.id, renderId: 'render-a', rating: 'up', note: 'best chorus', title: 'Keeper', style: 'slow folk', lyrics: 'la',
    })]);

    await request(app).patch(url).send({ rating: null, note: '' });
    const reloaded = (await request(app).get(`/api/tracks/${track.id}`)).body.renders[0];
    expect(reloaded).toMatchObject({ rating: null, note: '', title: 'Keeper' });
    expect((await request(app).get('/api/tracks?view=takes&q=rated')).body).toEqual([]);

    expect((await request(app).patch(url).send({})).status).toBe(400);
    expect((await request(app).patch(url).send({ note: 'x'.repeat(1001) })).status).toBe(400);
    expect((await request(app).patch(`/api/tracks/${track.id}/renders/render-z`).send({ rating: 'up' })).status).toBe(404);
  });
});

describe('POST /api/tracks/:id/merge', () => {
  const merge = (from, into) => request(app).post(`/api/tracks/${from}/merge`).send({ intoTrackId: into });

  it('moves takes, album, DAW references and analysis, keeps the audio, and survives a failed attempt', async () => {
    const kept = await makeTrack('Orchard', [take('render-k', 'orchard.mp3')]);
    const extra = await makeTrack('Orchard 2', [
      take('render-x', 'orchard-2.mp3', { rating: 'up', note: 'warmer' }), take('render-y', 'orchard-3.mp3', { rating: 'down' }),
    ], { lyrics: 'apples' });
    await writeFile(join(PATHS.music, 'orchard-2.mp3'), 'ID3');
    const album = await createAlbumWithTracks({ title: 'Fields', trackIds: [extra.id] });
    const session = await createDawSession({
      title: 'Mix', trackId: extra.id,
      lanes: [{ id: 'lane-1', name: 'Vox', kind: 'audio', clips: [{ id: 'clip-1', label: 'Vox', audioFilename: 'orchard-2.mp3', sourceTrackId: extra.id, sourceRenderId: 'render-x', startSec: 0, durationSec: 4, outSec: 4 }] }],
    });
    await intelStore.save({ trackId: extra.id, audioFilename: 'orchard-2.mp3', audioSha256: 'a'.repeat(64), lyricCues: { cues: [] } });

    patchDawSession.mockRejectedValueOnce(new Error('disk full'));
    expect((await merge(extra.id, kept.id)).status).toBe(500);
    // Part-way: both tracks are still there with their audio.
    expect((await tracks.getTrack(extra.id)).renders).toHaveLength(2);
    expect((await tracks.getTrack(kept.id)).renders).toHaveLength(3);

    const res = await merge(extra.id, kept.id);
    expect(res.status).toBe(200);
    const merged = await tracks.getTrack(kept.id);
    expect(merged.renders.map(({ id, rating, note, title }) => ({ id, rating, note, title }))).toEqual([
      { id: 'render-k', rating: undefined, note: undefined, title: undefined },
      { id: 'render-x', rating: 'up', note: 'warmer', title: 'Orchard 2' },
      { id: 'render-y', rating: 'down', note: undefined, title: 'Orchard 2' },
    ]);
    expect(merged).toMatchObject({ audioFilename: 'orchard.mp3', lyrics: 'apples', albumId: album.id });
    expect((await albums.getAlbum(album.id)).trackIds).toEqual([kept.id]);
    expect(await tracks.getTrack(extra.id)).toBeNull();
    const moved = await getDawSession(session.id);
    expect(moved.trackId).toBe(kept.id);
    expect(moved.lanes[0].clips[0]).toMatchObject({ sourceTrackId: kept.id, sourceRenderId: 'render-x' });
    expect(await intelStore.read(kept.id, 'orchard-2.mp3')).toMatchObject({ lyricCues: { cues: [] } });
    await expect(access(join(PATHS.music, 'orchard-2.mp3'))).resolves.toBeUndefined();
    expect((await merge(extra.id, kept.id)).status).toBe(404);
  });

  it('keeps a track that only a saved cut of a Music Video still plays', async () => {
    const [old, current, other] = await Promise.all(['Old', 'Current', 'Other'].map((title) => makeTrack(title, [take(`render-${title}`, `${title}.mp3`)])));
    const project = await createProject({ name: 'Night Drive', trackId: old.id });
    await saveCut(project.id, { label: 'First song' });
    await updateProject(project.id, { trackId: current.id });

    const res = await merge(old.id, other.id);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('saved cut of Music Video "Night Drive"');
    expect(await tracks.getTrack(old.id)).not.toBeNull();
  });

  it('keeps the links an idea and a song sheet have to the merged track', async () => {
    const kept = await makeTrack('Lantern', [take('render-lk', 'lantern.mp3')]);
    const extra = await makeTrack('Lantern 2', [take('render-lx', 'lantern-2.mp3')]);
    const idea = { kind: 'brain.idea', id: 'idea-1', label: 'Lantern' };
    const thread = await brainStorage.createThread({ title: 'Lantern', status: 'done', refs: [idea, { kind: 'track', id: extra.id, label: 'Lantern 2' }] });
    const song = await brainStorage.create('songs', { title: 'Lantern', links: [{ type: 'round', id: 'round-1' }, { type: 'track', id: extra.id, label: 'Lantern 2' }] });

    expect((await merge(extra.id, kept.id)).status).toBe(200);

    expect((await brainStorage.getThreadById(thread.id)).refs).toEqual([idea, { kind: 'track', id: kept.id, label: 'Lantern' }]);
    expect((await brainStorage.getById('songs', song.id)).links).toEqual([{ type: 'round', id: 'round-1' }, { type: 'track', id: kept.id, label: 'Lantern' }]);
  });

  it('refuses a self-merge, and names the Music Video or game that plays the track', async () => {
    const used = await makeTrack('Used', [take('render-u', 'used.mp3')]);
    const other = await makeTrack('Other', [take('render-o', 'other.mp3')]);
    expect((await merge(used.id, used.id)).status).toBe(400);

    await createProject({ name: 'Night Drive', trackId: used.id });
    await writeRaw('game-1', { id: 'game-1', schemaVersion: 2, appId: 'app-1', name: 'Orbit', musicBindings: [{ id: 'b1', trackId: used.id }], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' });
    const res = await merge(used.id, other.id);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('Music Video "Night Drive"');
    expect(res.body.error).toContain('game "Orbit"');
    expect((await tracks.getTrack(other.id)).renders).toHaveLength(1);
    expect(await tracks.getTrack(used.id)).not.toBeNull();
  });

  it('refuses two different albums, and more takes than a track holds, before writing', async () => {
    const left = await makeTrack('Left', [take('render-l', 'left.mp3')]);
    const right = await makeTrack('Right', [take('render-r', 'right.mp3')]);
    await createAlbumWithTracks({ title: 'One', trackIds: [left.id] });
    await createAlbumWithTracks({ title: 'Two', trackIds: [right.id] });
    expect((await merge(left.id, right.id)).body.code).toBe('TRACK_MERGE_ALBUMS');

    const many = (prefix) => Array.from({ length: 51 }, (_, i) => take(`render-${prefix}${i}`, `${prefix}${i}.mp3`));
    const big = await makeTrack('Big', many('p'));
    const bigger = await makeTrack('Bigger', many('q'));
    expect((await merge(big.id, bigger.id)).body.code).toBe('TRACK_TAKES_FULL');
    expect((await tracks.getTrack(bigger.id)).renders).toHaveLength(51);
  });
});
