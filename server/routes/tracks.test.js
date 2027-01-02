import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { EventEmitter } from 'node:events';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp, REMOTE_ADDRESS } from '../test/helpers/hostControlTestHarness.js';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFfmpeg } from '../lib/ffmpeg.js';
import { request } from '../lib/testHelper.js';

// Code-engine takes land in the shared music library; point it at a temp dir
// and keep the WAV (no ffmpeg in tests).
const { musicDir } = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { musicDir: await mkdtemp(join(tmpdir(), 'tracks-code-take-')) };
});
const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-tracks-host-'), extraOverrides: { music: musicDir } }));
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-tracks-host-'), extraOverrides: { music: musicDir } }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(), isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', async (importOriginal) => ({
  ...await importOriginal(), settingsEvents: new EventEmitter(), getSettings: vi.fn(async () => ({})),
}));
afterAll(cleanupTempDataRoots);
// The drawn-waveform draw route runs one LLM call — stub the provider seam.
const { readSuperColliderPreview } = vi.hoisted(() => ({ readSuperColliderPreview: vi.fn() }));
vi.mock('../services/superColliderRender.js', () => ({ readSuperColliderPreview }));
vi.mock('../services/promptRunner.js', async () => ({
  ...(await vi.importActual('../services/promptRunner.js')),
  resolveProviderAndModel: vi.fn(async () => ({ provider: { id: 'prov-1', type: 'api' }, selectedModel: 'model-x' })),
  runPromptThroughProvider: vi.fn(),
}));
vi.mock('../lib/ffmpeg.js', () => ({
  findFfmpeg: vi.fn().mockResolvedValue(null),
  runFfmpegProcess: vi.fn(),
  probeVideoDuration: vi.fn().mockResolvedValue(null),
}));

vi.mock('../services/tracks/index.js', () => ({
  TITLE_MAX: 200,
  ALBUM_ID_MAX: 80,
  ARTIST_ID_MAX: 80,
  ARTIST_NAME_MAX: 120,
  CONCEPT_MAX: 8000,
  LYRICS_MAX: 20000,
  PROMPT_MAX: 8000,
  ENGINE_MAX: 60,
  MODEL_ID_MAX: 120,
  AUDIO_FILENAME_MAX: 256,
  DURATION_MIN_SEC: 1,
  DURATION_MAX_SEC: 3600,
  TRACK_ID_RE: /^track-/,
  RENDER_SOURCES: { UPLOAD: 'upload', SUNO: 'suno', YOUTUBE: 'youtube' },
  listTracks: vi.fn(async () => [{ id: 'track-1', title: 'Intro' }]),
  listTrackSummaries: vi.fn(async () => [{ id: 'track-1', title: 'Intro' }]),
  listCodeSongRows: vi.fn(async () => []),
  listTrackLibraryNames: vi.fn(async () => []),
  listRatedTakeRows: vi.fn(async () => []),
  getTrack: vi.fn(),
  createTrack: vi.fn(async (input) => ({ id: 'track-new', ...input })),
  updateTrack: vi.fn(async (id, patch) => ({ id, ...patch })),
  deleteTrack: vi.fn(async (id) => ({ id })),
  mutateTrackRenders: async (id, change) => {
    const current = await tracks.getTrack(id);
    if (!current) return null;
    const { renders, patch } = change(current);
    return tracks.updateTrack(id, renders === undefined ? patch : { ...patch, renders });
  },
  buildRenderAppend: vi.fn((track, input) => {
    const render = { id: 'render-x', ...input };
    return { render, renders: [...(track?.renders || []), render] };
  }),
  selectRenderPatch: vi.fn((track, renderId) => {
    const r = (track.renders || []).find((x) => x.id === renderId);
    return r ? { audioFilename: r.audioFilename, engine: r.engine, modelId: r.modelId, durationSec: r.durationSec } : null;
  }),
  appendActiveTake: vi.fn(async (id, take, patch) => ({ id, ...take, ...patch })),
  deleteRenderPatch: vi.fn((track, renderId) => {
    const renders = track.renders || [];
    if (!renders.some((x) => x.id === renderId)) return null;
    return { renders: renders.filter((x) => x.id !== renderId) };
  }),
}));

const lib = vi.hoisted(() => ({
  store: new Map(),
  // Small while the router builds its uploaders, so a route still capped by it refuses
  // a file the song cap allows; raised to the real value once the router is imported.
  musicCap: 1024,
}));
// The song cap, scaled down so no test has to send hundreds of megabytes.
vi.mock('../lib/uploadLimits.js', async (importOriginal) => ({
  ...await importOriginal(), SOUNDTRACK_UPLOAD_MAX_BYTES: 1024 * 1024,
}));
vi.mock('../services/pipeline/musicLibrary.js', () => ({
  get MUSIC_UPLOAD_MAX_BYTES() { return lib.musicCap; },
  isSupportedMusicUpload: () => true,
  assertSafeMusicFilename: (f) => { if (f.includes('..') || f.includes('/')) throw Object.assign(new Error('bad'), { status: 400, code: 'X' }); },
  listMusicLibrary: vi.fn(async () => [{ filename: 'music-1.mp3', label: 'theme', sizeBytes: 10, updatedAt: '2026-05-15T00:00:00.000Z' }]),
  // The real importUploadedTrack copies tempPath into the library then
  // unlinks it (best-effort) — the route's real (unmocked) multipart parser
  // stages the upload under the OS temp dir before this is called, so the
  // mock must consume it the same way or that staged file leaks (#9032).
  importUploadedTrack: vi.fn(async (tempPath) => {
    const { rm: rmTemp } = await import('node:fs/promises');
    if (tempPath) await rmTemp(tempPath, { force: true }).catch(() => {});
    return { filename: 'music-up.mp3', sizeBytes: 11 };
  }),
  statMusicTrack: vi.fn(async (f) => (lib.store.has(f) ? { filename: f, label: f, sizeBytes: 10 } : null)),
}));

// The other two name sources of the library list; their projections are covered beside their stores.
const names = vi.hoisted(() => ({ soundtracks: vi.fn(async () => []), layers: vi.fn(async () => []) }));
vi.mock('../services/writersRoom/store.js', () => ({ writersRoomStore: () => ({ listSoundtrackAudioNames: names.soundtracks }) }));
vi.mock('../services/musicVideo/projects/projects.js', async (importOriginal) => ({ ...await importOriginal(), listProjectFields: names.layers }));

import * as tracks from '../services/tracks/index.js';
vi.mock('../services/albums/index.js', () => ({
  getAlbum: vi.fn(async () => null),
  updateAlbum: vi.fn(async (id, patch) => ({ id, ...patch })),
}));
// The URL rule is NOT mocked: it lives in `lib/youtubeUrl.js` and the route
// imports it from there, so these cases exercise the real accept/reject regex.
vi.mock('../services/trackYoutubeImport.js', () => ({
  startYoutubeImport: vi.fn(async () => ({ jobId: 'job-1' })),
  attachImportSseClient: vi.fn(() => true),
  cancelYoutubeImport: vi.fn(() => true),
}));
vi.mock('../services/trackSunoImport.js', () => ({
  startSunoImport: vi.fn(async () => ({ jobId: 'suno-job' })),
  attachSunoImportSseClient: vi.fn(() => false),
  cancelSunoImport: vi.fn(() => false),
}));
import * as sunoImport from '../services/trackSunoImport.js';

import * as musicLibrary from '../services/pipeline/musicLibrary.js';
import * as albums from '../services/albums/index.js';
import { TRACK_IDS_MAX } from '../services/albums/logic.js';
import * as ytImport from '../services/trackYoutubeImport.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import * as promptRunner from '../services/promptRunner.js';
import { probeVideoDuration } from '../lib/ffmpeg.js';
import { summarizeTrack } from '../services/tracks/logic.js';
import tracksRoutes from './tracks.js';

lib.musicCap = 50 * 1024 * 1024;

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/tracks', tracksRoutes);
  app.use(errorMiddleware);
  return app;
}

const { beatGrid } = vi.hoisted(() => ({ beatGrid: vi.fn() }));
vi.mock('../lib/beatGrid.js', () => ({ getBeatGrid: beatGrid }));

describe('tracks routes', () => {
  it('rejects a repeated query key with 400 (list, #16428)', async () => {
    const res = await request(app).get('/api/tracks?limit=1&limit=2');
    expect(res.status).toBe(400);
  });

  let app;
  beforeEach(() => { app = makeApp(); vi.clearAllMocks(); lib.store.clear(); });

  it('measures only a library file and distinguishes missing, undecodable and beatless audio', async () => {
    const url = '/api/tracks/library/beats';
    for (const query of ['?filename=../demo.wav', '?filename=x.wav&extra=y', '?filename=a.wav&filename=b.wav']) {
      expect((await request(app).get(url + query)).status).toBe(400);
    }
    const read = () => request(app).get(url + '?filename=demo.wav');
    expect((await read()).status).toBe(404);
    expect(beatGrid).not.toHaveBeenCalled();
    lib.store.set('demo.wav', true);
    beatGrid.mockResolvedValueOnce(null);
    expect((await read()).status).toBe(422);
    const grid = { bpm: null, beats: [], downbeats: [], hits: [0.25] };
    beatGrid.mockResolvedValueOnce(grid);
    expect((await read()).body).toEqual(grid);
    expect(beatGrid).toHaveBeenCalledWith(join(musicDir, 'demo.wav'));
  });

  describe('GET /library/beats host-control authorization', () => {
    const mounts = [['/api/tracks', tracksRoutes]];
    const path = '/api/tracks/library/beats?filename=demo.wav';
    const grid = { bpm: 120, beats: [0, 0.5], downbeats: [0], hits: [] };
    beforeEach(() => { auth.enabled = false; lib.store.set('demo.wav', true); beatGrid.mockResolvedValue(grid); });
    it('refuses synthetic remote password-free GET and HEAD before local analysis', async () => {
      await expectRemoteRefusal(mounts, ['get', path, undefined, beatGrid]);
      await expectRemoteRefusal(mounts, ['get', '/api/tracks/library/beats/?filename=demo.wav', undefined, beatGrid]);
      const head = await callRoute(await hostControlApp(REMOTE_ADDRESS, mounts), ['head', path]);
      expect(head.status).toBe(403);
      expect(beatGrid).not.toHaveBeenCalled();
    });
    it('allows local, delegated agent and signed-in operator sessions', async () => {
      await expectAuthorizedWorkflows({ auth, mounts, workflows: [['get', path, undefined, beatGrid, 200]] });
      const { createSession } = await import('../services/auth.js');
      auth.enabled = true;
      const operator = await createSession();
      const before = beatGrid.mock.calls.length;
      const response = await callRoute(await hostControlApp(REMOTE_ADDRESS, mounts), ['get', path], { Authorization: `Bearer ${operator.token}` });
      expect(response.status).toBe(200);
      expect(response.body).toEqual(grid);
      expect(beatGrid).toHaveBeenCalledTimes(before + 1);
    });
  });

  // Client choosers call this with no paging params; an envelope would render them empty.
  it('GET / without pagination params returns the unbounded bare array', async () => {
    tracks.listTracks.mockResolvedValueOnce(
      Array.from({ length: 120 }, (_, i) => ({ id: `track-${i}`, title: `T${i}` }))
    );
    const r = await request(app).get('/api/tracks?view=full');
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    expect(r.body).toHaveLength(120);
  });

  it('GET /?view=summary serves the picker rows and never reads full records', async () => {
    tracks.listTrackSummaries.mockResolvedValueOnce([{ id: 'track-1', title: 'Intro', artist: '', durationSec: 12, audioFilename: 'a.wav', createdAt: '2026-01-01T00:00:00.000Z' }]);
    const r = await request(app).get('/api/tracks?view=summary');
    expect(r.status).toBe(200);
    expect(r.body).toEqual([{ id: 'track-1', title: 'Intro', artist: '', durationSec: 12, audioFilename: 'a.wav', createdAt: '2026-01-01T00:00:00.000Z' }]);
    expect(tracks.listTracks).not.toHaveBeenCalled();
  });

  it('GET / answers picker rows by default, under 400 KB for a library of long records', async () => {
    const records = Array.from({ length: 100 }, (_, i) => ({
      id: `track-${i}`, title: `Example song ${i}`, artist: 'Example Band', durationSec: 180,
      audioFilename: `music-${i}.mp3`, createdAt: '2026-01-01T00:00:00.000Z', lyrics: 'x'.repeat(11_000),
    }));
    tracks.listTrackSummaries.mockResolvedValueOnce(records.map(summarizeTrack));
    tracks.listTracks.mockResolvedValueOnce(records);
    const rows = await request(app).get('/api/tracks');
    expect(rows.body).toHaveLength(100);
    expect(rows.body[0]).not.toHaveProperty('lyrics');
    expect(Buffer.byteLength(rows.text)).toBeLessThan(400_000);
    const full = await request(app).get('/api/tracks?view=full');
    expect(full.text).toBe(JSON.stringify(records));
  });

  it('GET /?view= rejects an unknown view and pages the summary view', async () => {
    expect((await request(app).get('/api/tracks?view=bogus')).status).toBe(400);
    tracks.listTrackSummaries.mockResolvedValueOnce(Array.from({ length: 4 }, (_, i) => ({ id: `track-${i}`, title: `T${i}` })));
    const r = await request(app).get('/api/tracks?view=summary&limit=2&offset=2');
    expect(r.body.items.map((row) => row.id)).toEqual(['track-2', 'track-3']);
    expect(r.body.total).toBe(4);
  });

  it('searches the entire summary library by title and artist before paging', async () => {
    tracks.listTrackSummaries.mockResolvedValueOnce([
      { id: 'wrong', title: 'River', artist: 'Other' },
      { id: 'head', title: 'River Walk', artist: 'Fictional Band' },
      { id: 'tail', title: 'River Run', artist: 'Fictional Band' },
    ]);
    const r = await request(app).get('/api/tracks?view=summary&q=FICTIONAL%20river&limit=1&offset=1');
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(2);
    expect(r.body.items).toEqual([{ id: 'tail', title: 'River Run', artist: 'Fictional Band' }]);
    expect(tracks.listTracks).not.toHaveBeenCalled();
  });

  it('GET / returns a bounded envelope when pagination is requested', async () => {
    tracks.listTracks.mockResolvedValueOnce(
      Array.from({ length: 5 }, (_, i) => ({ id: `track-${i}`, title: `T${i}` }))
    );
    const r = await request(app).get('/api/tracks?view=full&limit=2&offset=1');
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(2);
    expect(r.body.items[0].id).toBe('track-1');
    expect(r.body.total).toBe(5);
    expect(r.body.limit).toBe(2);
    expect(r.body.offset).toBe(1);
  });

  it('GET /library joins track metadata by audio filename and preserves unlinked labels', async () => {
    const linked = { filename: 'music-1.mp3', label: 'theme', sizeBytes: 10 };
    const unlinked = { filename: 'music-2.mp3', label: 'untitled', sizeBytes: 20 };
    const withoutArtist = { filename: 'music-3.mp3', label: 'song', durationSec: 44 };
    musicLibrary.listMusicLibrary.mockResolvedValueOnce([linked, unlinked, withoutArtist]);
    tracks.listTrackLibraryNames.mockResolvedValueOnce([
      { audioFilename: 'missing.mp3', title: 'Wrong file', renders: [] },
      { audioFilename: linked.filename, title: 'Morning Walk', artist: 'Studio Band', durationSec: 75, renders: [] },
      { audioFilename: linked.filename, title: 'Another record', renders: [] },
      { audioFilename: withoutArtist.filename, title: 'Coda', artist: '', durationSec: 45, renders: [] },
    ]);

    const r = await request(app).get('/api/tracks/library');
    expect(r.status).toBe(200);
    expect(r.body.tracks).toEqual([
      { ...linked, title: 'Morning Walk', artist: 'Studio Band', durationSec: 75 },
      unlinked,
      { ...withoutArtist, title: 'Coda' },
    ]);
    expect(tracks.getTrack).not.toHaveBeenCalled();
    expect(tracks.listTracks).not.toHaveBeenCalled();
  });

  it('GET /library names a file from the first source that knows it', async () => {
    const storedId = 'music-00000000-0000-4000-8000-000000000000';
    const files = ['played', 'take', 'film', 'film-take', 'layer', 'replaced', 'fallthrough', 'unnamed']
      .map((name) => ({ filename: `${name}.wav`, label: name }));
    musicLibrary.listMusicLibrary.mockResolvedValueOnce(files);
    tracks.listTrackLibraryNames.mockResolvedValueOnce([
      // An earlier record holding the file as a take does not beat the track that plays it.
      { audioFilename: 'other.wav', title: 'Old Song', artist: 'Example Band', renders: [
        { audioFilename: 'played.wav', title: 'Demo' },
        { audioFilename: 'take.wav', title: 'Slow version', durationSec: 31 },
      ] },
      { audioFilename: 'played.wav', title: 'Harbor', renders: [] },
    ]);
    names.soundtracks.mockResolvedValueOnce([
      { filename: 'played.wav', label: 'Film copy', takes: [] },
      { filename: 'take.wav', label: 'Film copy', takes: [] },
      { filename: 'fallthrough.wav', label: '  ', takes: [{ filename: 'unnamed.wav', label: storedId }] },
      { filename: 'film.wav', label: 'Narration', durationSec: 12, takes: [{ filename: 'film-take.wav', label: 'Narration, calm', durationSec: 13 }] },
    ]);
    names.layers.mockResolvedValueOnce([{ id: 'mv-1', layers: [
      { filename: 'film.wav', label: 'Layer copy' },
      { filename: 'unnamed.wav', label: 'Audio' },
      { filename: 'fallthrough.wav', label: 'Rain', durationSec: 8 },
      { filename: 'layer.wav', label: 'Door slam', durationSec: 2, originalFilename: 'replaced.wav', originalDurationSec: 3 },
    ] }]);

    const r = await request(app).get('/api/tracks/library');

    expect(r.status).toBe(200);
    expect(r.body.tracks.map(({ title, durationSec }) => [title, durationSec])).toEqual([
      ['Harbor', undefined],
      ['Old Song · Slow version', 31],
      ['Narration', 12],
      ['Narration, calm', 13],
      ['Door slam', 2],
      ['Door slam', 3],
      ['Rain', 8],
      [undefined, undefined],
    ]);
    expect(r.body.tracks[1].artist).toBe('Example Band');
    expect(names.soundtracks).toHaveBeenCalledTimes(1);
    expect(names.layers).toHaveBeenCalledExactlyOnceWith('audioLayerNames');
  });

  it('GET /library takes no generated or echoed file name for a name', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    const hex = 'a'.repeat(32);
    const generated = [`music-${id}`, `music-gen-${id}.wav`, `music-${id}-mix`, `music-${id}-part-2`, `daw-${id}-1.mp3`,
      `${id}-vocals`, `film-read-${hex}`, `film-dialogue-${hex}.wav`, `film-${hex}${hex}-${'b'.repeat(20)}.wav`];
    const files = [...generated.map((_, index) => ({ filename: `file-${index}.wav` })),
      { filename: 'room tone.wav' }, { filename: 'door.wav' }, { filename: 'kept.wav' }];
    musicLibrary.listMusicLibrary.mockResolvedValueOnce(files);
    tracks.listTrackLibraryNames.mockResolvedValueOnce([]);
    names.soundtracks.mockResolvedValueOnce([
      ...generated.map((label, index) => ({ filename: `file-${index}.wav`, label })),
      { filename: 'room tone.wav', label: 'room tone' },
      { filename: 'door.wav', label: 'door.wav' },
      { filename: 'kept.wav', label: 'Film noir theme' },
    ]);
    names.layers.mockResolvedValueOnce([{ id: 'mv-1', layers: [{ filename: 'door.wav', label: 'Door slam' }] }]);

    const r = await request(app).get('/api/tracks/library');

    expect(r.body.tracks.map((row) => row.title ?? null))
      .toEqual([...generated.map(() => null), null, 'Door slam', 'Film noir theme']);
  });

  it('rejects malformed voices and unbounded vocal renders before running the optional engine', async () => {
    const voice = { lyrics: 'Sea glass', melody: '60 57', body: 'male', bpm: 90, vibrato: 5 };
    for (const bad of [{ body: 'invalid' }, { bpm: 0 }, { melody: '60@16 '.repeat(12) }, { melody: '52@-1' }]) {
      const res = await request(app).post('/api/tracks/code/chimera').send({ ...voice, ...bad });
      expect(res.status).toBe(400);
    }
  });

  it('GET /code-songs lists and searches songs saved as code takes (not read as an id)', async () => {
    tracks.listCodeSongRows.mockResolvedValueOnce([
      { trackId: 't1', renderId: 'r1', title: 'Night Drive', language: 'synth', tempoBpm: 100, durationSec: 12, savedAt: '2026-01-02T00:00:00Z' },
    ]);
    const all = await request(app).get('/api/tracks/code-songs');
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ total: 1, items: [{ trackId: 't1', renderId: 'r1', title: 'Night Drive', language: 'synth', tempoBpm: 100, durationSec: 12 }] });
    expect(all.body.items[0].source).toBeUndefined();
    expect(tracks.listTracks).not.toHaveBeenCalled();

    tracks.listCodeSongRows.mockResolvedValueOnce([]);
    const none = await request(app).get('/api/tracks/code-songs?q=rain');
    expect(none.body).toMatchObject({ total: 0, items: [] });
    expect(tracks.listCodeSongRows).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'rain' }));
    expect(tracks.listTracks).not.toHaveBeenCalled();
    expect((await request(app).get('/api/tracks/code-songs?language=NOT%20VALID')).status).toBe(400);
  });

  it('GET /?view=takes uses listRatedTakeRows and never calls listTracks()', async () => {
    tracks.listRatedTakeRows.mockResolvedValueOnce([
      {
        trackId: 't1', renderId: 'r1', trackTitle: 'Night Drive', artist: 'Fictional Band',
        title: 'Keeper', rating: 'up', note: 'crisp', style: 'synthwave', lyrics: 'la',
        source: 'upload', engine: 'acestep', durationSec: 45, audioFilename: 'r1.wav',
        createdAt: '2026-01-05T00:00:00.000Z',
      },
    ]);
    const res = await request(app).get('/api/tracks?view=takes&rating=up&q=night');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ trackId: 't1', renderId: 'r1', rating: 'up' });
    expect(tracks.listRatedTakeRows).toHaveBeenCalledWith({ rating: 'up' });
    expect(tracks.listTracks).not.toHaveBeenCalled();
  });

  it('GET /library paginates library files with the shared envelope', async () => {
    const files = Array.from({ length: 505 }, (_, index) => ({ filename: `music-${index}.mp3` }));
    musicLibrary.listMusicLibrary.mockResolvedValueOnce(files);

    const response = await request(app).get('/api/tracks/library?limit=800&offset=3');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ items: files.slice(3, 503), total: 505, limit: 500, offset: 3 });
    expect(tracks.getTrack).not.toHaveBeenCalled();
  });

  describe('YouTube import (#1945)', () => {
    it('POST /import/youtube starts a job for a valid URL', async () => {
      const r = await request(app).post('/api/tracks/import/youtube').send({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
      expect(r.status).toBe(202);
      expect(r.body).toEqual({ jobId: 'job-1' });
      expect(ytImport.startYoutubeImport).toHaveBeenCalledWith('https://www.youtube.com/watch?v=dQw4w9WgXcQ', { trackId: undefined });
    });

    it('POST /import/youtube accepts a youtu.be short link', async () => {
      const r = await request(app).post('/api/tracks/import/youtube').send({ url: 'https://youtu.be/dQw4w9WgXcQ' });
      expect(r.status).toBe(202);
    });

    it.each([
      'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      'https://www.youtube.com/live/dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ',
    ])('POST /import/youtube accepts %s (#6014 — the drifted regex rejected these)', async (url) => {
      const r = await request(app).post('/api/tracks/import/youtube').send({ url });
      expect(r.status).toBe(202);
      expect(ytImport.startYoutubeImport).toHaveBeenCalledWith(url, { trackId: undefined });
    });

    it('POST /import/youtube rejects a non-YouTube URL (never reaches the service)', async () => {
      const r = await request(app).post('/api/tracks/import/youtube').send({ url: 'https://vimeo.com/12345' });
      expect(r.status).toBe(400);
      expect(ytImport.startYoutubeImport).not.toHaveBeenCalled();
    });

    it('GET /import/:jobId/events 404s when the job is unknown', async () => {
      ytImport.attachImportSseClient.mockReturnValueOnce(false);
      const r = await request(app).get('/api/tracks/import/missing/events');
      expect(r.status).toBe(404);
    });

    it('POST /import/:jobId/cancel proxies to the service', async () => {
      const r = await request(app).post('/api/tracks/import/job-1/cancel');
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true });
      expect(ytImport.cancelYoutubeImport).toHaveBeenCalledWith('job-1');
    });

    it('returns 404 after checking both import services for an unknown job', async () => {
      ytImport.cancelYoutubeImport.mockReturnValueOnce(false);
      sunoImport.cancelSunoImport.mockReturnValueOnce(false);
      const response = await request(app).post('/api/tracks/import/unknown-job/cancel');
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
      expect(sunoImport.cancelSunoImport).toHaveBeenCalledWith('unknown-job');
    });

    it('returns 409 for a terminal job and leaves provider selection unchanged', async () => {
      ytImport.cancelYoutubeImport.mockReturnValueOnce({ ok: false, code: 'ALREADY_TERMINAL' });
      sunoImport.cancelSunoImport.mockClear();
      const response = await request(app).post('/api/tracks/import/finished-job/cancel');
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: 'ALREADY_TERMINAL' });
      expect(sunoImport.cancelSunoImport).not.toHaveBeenCalled();
    });
  });

  describe('Suno import', () => {
    it.each([
      'https://suno.com/song/62cd2904-a9ad-41fc-8097-c85cebe08586',
      'https://suno.com/s/AbCdEf123456',
    ])('POST /import/suno starts a job for %s', async (url) => {
      const r = await request(app).post('/api/tracks/import/suno').send({ url });
      expect(r.status).toBe(202);
      expect(r.body).toEqual({ jobId: 'suno-job' });
      expect(sunoImport.startSunoImport).toHaveBeenCalledWith(url, { trackId: undefined });
    });

    it('POST /import/suno rejects a non-Suno URL (never reaches the service)', async () => {
      const r = await request(app).post('/api/tracks/import/suno').send({ url: 'https://example.com/song/62cd2904-a9ad-41fc-8097-c85cebe08586' });
      expect(r.status).toBe(400);
      expect(sunoImport.startSunoImport).not.toHaveBeenCalled();
    });

    it('a Suno job streams and cancels through the shared import routes', async () => {
      ytImport.attachImportSseClient.mockReturnValueOnce(false);
      sunoImport.attachSunoImportSseClient.mockImplementationOnce((_id, res) => { res.status(200).end(); return true; });
      expect((await request(app).get('/api/tracks/import/suno-job/events')).status).toBe(200);
      ytImport.cancelYoutubeImport.mockReturnValueOnce(false);
      sunoImport.cancelSunoImport.mockReturnValueOnce(true);
      const r = await request(app).post('/api/tracks/import/suno-job/cancel');
      expect(r.body).toEqual({ ok: true });
      expect(sunoImport.cancelSunoImport).toHaveBeenCalledWith('suno-job');
    });
  });

  it('POST / creates a track', async () => {
    const r = await request(app).post('/api/tracks').send({ title: 'Intro', engine: 'acestep', lyrics: '  [verse]\nKeep the spaces \n' });
    expect(r.status).toBe(201);
    expect(tracks.createTrack).toHaveBeenCalledWith(expect.objectContaining({ title: 'Intro', engine: 'acestep', lyrics: '  [verse]\nKeep the spaces \n' }));
    expect(r.body.id).toBe('track-new');
  });

  it('POST / rejects a path-ish audioFilename (same guard as /audio/attach)', async () => {
    const r = await request(app).post('/api/tracks').send({ title: 'Intro', audioFilename: '../escape.mp3' });
    expect(r.status).toBe(400);
    expect(tracks.createTrack).not.toHaveBeenCalled();
  });

  it('POST / accepts an empty audioFilename (clears the pointer)', async () => {
    const r = await request(app).post('/api/tracks').send({ title: 'Intro', audioFilename: '' });
    expect(r.status).toBe(201);
  });

  it('POST / with albumId appends the track to the album tracklist', async () => {
    albums.getAlbum.mockResolvedValueOnce({ id: 'album-1', trackIds: ['track-0'] });
    tracks.createTrack.mockResolvedValueOnce({ id: 'track-new', title: 'Intro', albumId: 'album-1' });
    const r = await request(app).post('/api/tracks').send({ title: 'Intro', albumId: 'album-1' });
    expect(r.status).toBe(201);
    expect(albums.updateAlbum).toHaveBeenCalledWith('album-1', { trackIds: ['track-0', 'track-new'] });
  });

  it('PATCH /:id moving albums drops from the old tracklist and appends to the new', async () => {
    tracks.getTrack.mockResolvedValueOnce({ id: 'track-1', title: 'Intro', albumId: 'album-old' });
    tracks.updateTrack.mockResolvedValueOnce({ id: 'track-1', title: 'Intro', albumId: 'album-new' });
    albums.getAlbum.mockImplementation(async (id) => (
      id === 'album-old' ? { id, trackIds: ['track-1'] } : { id, trackIds: [] }
    ));
    const r = await request(app).patch('/api/tracks/track-1').send({ albumId: 'album-new' });
    expect(r.status).toBe(200);
    expect(albums.updateAlbum).toHaveBeenCalledWith('album-old', { trackIds: [] });
    expect(albums.updateAlbum).toHaveBeenCalledWith('album-new', { trackIds: ['track-1'] });
  });

  // The capacity/existence contract itself is covered at the service boundary
  // (services/trackAlbumMembership.test.js). These two pin the ROUTE wiring:
  // a regression that reinstates the old best-effort reconcile would persist
  // the track and answer 2xx instead of surfacing the refusal.
  it('POST / refuses a create into a full album without persisting the track', async () => {
    albums.getAlbum.mockResolvedValueOnce({ id: 'album-full', trackIds: Array.from({ length: TRACK_IDS_MAX }, (_, i) => `track-${i}`) });
    const r = await request(app).post('/api/tracks').send({ title: 'Intro', albumId: 'album-full' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('ALBUM_FULL');
    expect(tracks.createTrack).not.toHaveBeenCalled();
    expect(albums.updateAlbum).not.toHaveBeenCalled();
  });

  it('PATCH /:id refuses a move into an album that no longer exists', async () => {
    tracks.getTrack.mockResolvedValueOnce({ id: 'track-1', title: 'Intro', albumId: 'album-old' });
    // An earlier case left a mockImplementation on getAlbum; clearAllMocks keeps
    // implementations, so state the missing destination explicitly.
    albums.getAlbum.mockResolvedValueOnce(null);
    const r = await request(app).patch('/api/tracks/track-1').send({ albumId: 'album-missing' });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('ALBUM_NOT_FOUND');
    expect(tracks.updateTrack).not.toHaveBeenCalled();
    expect(albums.updateAlbum).not.toHaveBeenCalled();
  });

  it('POST / rejects a missing title', async () => {
    expect((await request(app).post('/api/tracks').send({ engine: 'x' })).status).toBe(400);
    expect(tracks.createTrack).not.toHaveBeenCalled();
  });

  it('PATCH /:id rejects an empty patch; updates otherwise', async () => {
    tracks.getTrack.mockResolvedValue({ id: 'track-1', title: 'Intro' });
    expect((await request(app).patch('/api/tracks/track-1').send({})).status).toBe(400);
    const r = await request(app).patch('/api/tracks/track-1').send({ prompt: 'warm folk' });
    expect(r.status).toBe(200);
    expect(tracks.updateTrack).toHaveBeenCalledWith('track-1', { prompt: 'warm folk' });
  });

  it('PATCH /:id preserves authored designer text before persistence', async () => {
    tracks.getTrack.mockResolvedValue({ id: 'track-1', title: 'Fictional draft' });
    const patch = { concept: '  Paper moons\n ', prompt: ' \nSoft piano\t ', lyrics: '  [verse]\nPaper moons\n  ' };
    const response = await request(app).patch('/api/tracks/track-1').send(patch);
    expect(response.status).toBe(200);
    expect(tracks.updateTrack).toHaveBeenCalledWith('track-1', patch);
  });

  it('PATCH /:id accepts a saved music-designer concept', async () => {
    tracks.getTrack.mockResolvedValue({ id: 'track-1', title: 'Intro' });
    const r = await request(app).patch('/api/tracks/track-1').send({ concept: 'A dusk-time pulse' });
    expect(r.status).toBe(200);
    expect(tracks.updateTrack).toHaveBeenCalledWith('track-1', { concept: 'A dusk-time pulse' });
  });

  it('DELETE /:id soft-deletes a track', async () => {
    tracks.getTrack.mockResolvedValue({ id: 'track-1', title: 'Intro' });
    const r = await request(app).delete('/api/tracks/track-1');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: 'track-1' });
  });

  it('POST /:id/audio/attach 404s when the track is missing', async () => {
    tracks.getTrack.mockResolvedValueOnce(null);
    const r = await request(app).post('/api/tracks/track-x/audio/attach').send({ filename: 'music-1.mp3' });
    expect(r.status).toBe(404);
  });

  it('POST /:id/audio/attach 404s when the file is not in the library', async () => {
    tracks.getTrack.mockResolvedValue({ id: 'track-1', title: 'Intro' });
    const r = await request(app).post('/api/tracks/track-1/audio/attach').send({ filename: 'missing.mp3' });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('TRACK_AUDIO_NOT_IN_LIBRARY');
  });

  it('POST /:id/audio/attach attaches an existing library track and records it as a render', async () => {
    tracks.getTrack.mockResolvedValue({ id: 'track-1', title: 'Intro' });
    lib.store.set('music-1.mp3', true);
    const r = await request(app).post('/api/tracks/track-1/audio/attach').send({ filename: 'music-1.mp3' });
    expect(r.status).toBe(200);
    expect(tracks.updateTrack).toHaveBeenCalledWith('track-1', expect.objectContaining({
      audioFilename: 'music-1.mp3',
      engine: '',
      renders: expect.arrayContaining([expect.objectContaining({ audioFilename: 'music-1.mp3' })]),
    }));
  });

  it('POST /:id/audio/attach re-selects (no duplicate card) when the file is already in the history', async () => {
    tracks.getTrack.mockResolvedValue({
      id: 'track-1', title: 'Intro', audioFilename: 'other.mp3',
      renders: [{ id: 'render-1', audioFilename: 'music-1.mp3', engine: 'musicgen', modelId: 'm', durationSec: 5 }],
    });
    lib.store.set('music-1.mp3', true);
    const r = await request(app).post('/api/tracks/track-1/audio/attach').send({ filename: 'music-1.mp3' });
    expect(r.status).toBe(200);
    // Re-select path: no `renders` key in the patch (the take already exists).
    expect(tracks.updateTrack).toHaveBeenCalledWith('track-1', { audioFilename: 'music-1.mp3', engine: 'musicgen', modelId: 'm', durationSec: 5 });
  });

  it('POST /:id/audio/attach appends onto the FRESHEST track state (re-reads before write)', async () => {
    // A render added to this track between the route's initial load and the write
    // (e.g. a long generation finishing) must not be dropped — the append must
    // build on the re-read track, not the snapshot from requireTrack.
    const stale = { id: 'track-1', title: 'S', renders: [{ id: 'r-old', audioFilename: 'old.mp3' }] };
    const fresh = { id: 'track-1', title: 'S', renders: [{ id: 'r-old', audioFilename: 'old.mp3' }, { id: 'r-concurrent', audioFilename: 'concurrent.mp3' }] };
    tracks.getTrack.mockResolvedValueOnce(stale).mockResolvedValueOnce(fresh);
    lib.store.set('music-1.mp3', true);
    const r = await request(app).post('/api/tracks/track-1/audio/attach').send({ filename: 'music-1.mp3' });
    expect(r.status).toBe(200);
    expect(tracks.buildRenderAppend).toHaveBeenCalledWith(fresh, expect.objectContaining({ audioFilename: 'music-1.mp3' }));
  });

  it('POST /:id/renders/:renderId/select makes a past render active', async () => {
    tracks.getTrack.mockResolvedValue({
      id: 'track-1', title: 'Intro', audioFilename: 'b.wav',
      renders: [{ id: 'render-a', audioFilename: 'a.wav', engine: 'musicgen', modelId: 'm1', durationSec: 10 }],
    });
    const r = await request(app).post('/api/tracks/track-1/renders/render-a/select');
    expect(r.status).toBe(200);
    expect(tracks.updateTrack).toHaveBeenCalledWith('track-1', { audioFilename: 'a.wav', engine: 'musicgen', modelId: 'm1', durationSec: 10 });
  });

  it('POST /:id/renders/:renderId/select 404s for an unknown render', async () => {
    tracks.getTrack.mockResolvedValue({ id: 'track-1', title: 'Intro', renders: [] });
    const r = await request(app).post('/api/tracks/track-1/renders/missing/select');
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('TRACK_RENDER_NOT_FOUND');
  });

  it('DELETE /:id/renders/:renderId removes a render', async () => {
    tracks.getTrack.mockResolvedValue({
      id: 'track-1', title: 'Intro', audioFilename: 'a.wav',
      renders: [{ id: 'render-a', audioFilename: 'a.wav' }, { id: 'render-b', audioFilename: 'b.wav' }],
    });
    const r = await request(app).delete('/api/tracks/track-1/renders/render-a');
    expect(r.status).toBe(200);
    expect(tracks.updateTrack).toHaveBeenCalledWith('track-1', { renders: [{ id: 'render-b', audioFilename: 'b.wav' }] });
  });

  it('DELETE /:id/renders/:renderId 404s for an unknown render', async () => {
    tracks.getTrack.mockResolvedValue({ id: 'track-1', title: 'Intro', renders: [] });
    const r = await request(app).delete('/api/tracks/track-1/renders/missing');
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('TRACK_RENDER_NOT_FOUND');
  });

  describe('POST /:id/audio/upload (library upload + Suno export import, #8967)', () => {
    const boundary = '----portosupload';
    const upload = (fields = {}, audio = 'ID3fake') => request(app).post('/api/tracks/track-1/audio/upload')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(Buffer.concat([
        ...Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="track"; filename="song.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n${audio}\r\n--${boundary}--\r\n`),
      ]));

    it('accepts a file past the library cap up to the song cap, and refuses a larger one in MB', async () => {
      tracks.getTrack.mockResolvedValue({ id: 'track-1', renders: [] });
      expect((await upload({}, 'a'.repeat(64 * 1024))).status).toBe(200);
      const over = await upload({}, 'a'.repeat(1024 * 1024 + 1));
      expect(over.status).toBe(413);
      expect(over.body.error).toBe('File too large (max 1 MB)');
      expect(musicLibrary.importUploadedTrack).toHaveBeenCalledTimes(1);
    });

    it('lands a Suno export as the active take with its provenance, style prompt, lyrics and duration', async () => {
      tracks.getTrack.mockResolvedValue({ id: 'track-1', renders: [] });
      probeVideoDuration.mockResolvedValueOnce(187.4);
      const r = await upload({ source: 'suno', prompt: 'dreamy synth-pop', lyrics: 'la la la' });
      expect(r.status).toBe(200);
      expect(musicLibrary.importUploadedTrack).toHaveBeenCalledWith(expect.any(String), 'song.mp3');
      expect(tracks.updateTrack).toHaveBeenCalledWith('track-1', expect.objectContaining({
        audioFilename: 'music-up.mp3', engine: '', modelId: '', durationSec: 187.4,
        renders: [expect.objectContaining({
          audioFilename: 'music-up.mp3', source: 'suno', prompt: 'dreamy synth-pop', lyrics: 'la la la', durationSec: 187.4,
        })],
      }));
    });

    it('records a plain upload as source "upload" when no provenance is sent', async () => {
      tracks.getTrack.mockResolvedValue({ id: 'track-1', renders: [] });
      const r = await upload();
      expect(r.status).toBe(200);
      const patch = tracks.updateTrack.mock.calls[0][1];
      expect(patch.renders[0]).toMatchObject({ source: 'upload', prompt: '', lyrics: '' });
      expect(patch.durationSec).toBeNull(); // ffprobe unavailable → unknown, not 0
    });

    it('refuses an unsupported source before importing anything', async () => {
      tracks.getTrack.mockResolvedValue({ id: 'track-1', renders: [] });
      const r = await upload({ source: 'suno-api' });
      expect(r.status).toBe(400);
      expect(musicLibrary.importUploadedTrack).not.toHaveBeenCalled();
      expect(tracks.updateTrack).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/code/render (code-engine take, #8375)', () => {
    afterAll(async () => { await rm(musicDir, { recursive: true, force: true }); });

    // A 2-second 16-bit stereo 8 kHz PCM WAV.
    const wav = (() => {
      const dataBytes = 8000 * 4 * 2;
      const buf = Buffer.alloc(44 + dataBytes);
      buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8);
      buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
      buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(8000 * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
      buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40);
      return buf;
    })();
    const boundary = '----portoscodetake';
    const multipart = (fileBytes, fields = {}) => Buffer.concat([
      ...Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="track"; filename="code-take.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      fileBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const post = (body) => request(app).post('/api/tracks/track-1/code/render')
      .set('content-type', `multipart/form-data; boundary=${boundary}`).send(body);

    it('lands the recorded WAV in the library and appends it as the active code take', async () => {
      tracks.getTrack.mockResolvedValue({ id: 'track-1', prompt: 'saved prompt', renders: [] });
      const r = await post(multipart(wav, { prompt: 'neon synthwave', title: 'Night Drive' }));
      expect(r.status).toBe(200);
      expect(r.body.durationSec).toBe(2);
      expect(r.body.filename).toMatch(/^music-.+\.wav$/);
      expect(await readdir(musicDir)).toContain(r.body.filename);
      expect(tracks.appendActiveTake).toHaveBeenCalledWith('track-1', {
        audioFilename: r.body.filename, prompt: 'neon synthwave', engine: 'code', durationSec: 2,
      }, { title: 'Night Drive' });
      expect(tracks.appendActiveTake.mock.calls[0][1].codeProvenance).toBeUndefined();
    });

    it('stores Synth source and pins the runtime even when FFmpeg lacks libvorbis', async () => {
      vi.mocked(findFfmpeg).mockRejectedValueOnce(Object.assign(new Error('missing libvorbis'), { code: 'FFMPEG_CODEC_MISSING' }));
      tracks.getTrack.mockResolvedValue({ id: 'track-1', prompt: 'saved prompt', renders: [] });
      const source = 'export default song({ bpm: 120, bars: 4 }, { kick });';
      const r = await post(multipart(wav, {
        prompt: 'four on the floor',
        codeLanguage: 'synth',
        codeSource: source,
        runtimeVersion: '9.9.9',
        seed: '3',
        tempoBpm: '120',
      }));
      expect(r.status).toBe(200);
      expect(r.body.durationSec).toBe(2);
      const take = tracks.appendActiveTake.mock.calls.at(-1)[1];
      expect(take.audioFilename).toMatch(/\.wav$/);
      expect(take.engine).toBe('code');
      expect(take.codeProvenance).toMatchObject({
        language: 'synth',
        source,
        runtimeVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
        seed: 3,
        settings: { durationSec: 2, sampleRate: 8000, channels: 2, tempoBpm: 120 },
      });
      expect(take.codeProvenance.sourceHash).toMatch(/^[0-9a-f]{64}$/);
      // The server names the version of a runtime it ships, not the browser.
      expect(take.codeProvenance.runtimeVersion).not.toBe('9.9.9');
      tracks.listCodeSongRows.mockResolvedValueOnce([
        { trackId: 'track-1', renderId: 'render-1', title: '', language: 'synth', tempoBpm: 120, durationSec: 2, savedAt: '' },
      ]);
      const library = await request(app).get('/api/tracks/code-songs?language=synth');
      expect(library.body.items).toMatchObject([{ trackId: 'track-1', renderId: 'render-1', tempoBpm: 120 }]);
      expect(tracks.listTracks).not.toHaveBeenCalled();
    });

    it('publishes a five-minute Synth WAV beyond the normal upload limit with the original source', async () => {
      tracks.getTrack.mockResolvedValue({ id: 'track-1', renders: [] });
      const dataBytes = 48000 * 4 * 300;
      const long = Buffer.alloc(44 + dataBytes);
      wav.copy(long, 0, 0, 44);
      long.writeUInt32LE(36 + dataBytes, 4);
      long.writeUInt32LE(48000, 24);
      long.writeUInt32LE(48000 * 4, 28);
      long.writeUInt32LE(dataBytes, 40);
      const source = 'export default song({ bpm: 120, bars: 150 }, { keys: note("d4") });';
      const result = await post(multipart(long, { codeLanguage: 'synth', codeSource: source }));
      expect(result.status).toBe(200);
      expect(result.body.durationSec).toBe(300);
      expect((await stat(join(musicDir, result.body.filename))).size).toBe(long.length);
      expect(tracks.appendActiveTake.mock.calls.at(-1)[1].codeProvenance).toMatchObject({
        source, settings: { durationSec: 300, sampleRate: 48000, channels: 2 },
      });
    });

    it('rejects an upload that is not a PCM WAV, or no upload at all', async () => {
      tracks.getTrack.mockResolvedValue({ id: 'track-1', renders: [] });
      const notWav = await post(multipart(Buffer.from('OggS not a wav at all')));
      expect(notWav.status).toBe(400);
      expect(notWav.body.code).toBe('MUSIC_CODE_TAKE_NOT_WAV');
      const noFile = await request(app).post('/api/tracks/track-1/code/render')
        .set('content-type', `multipart/form-data; boundary=${boundary}`)
        .send(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nx\r\n--${boundary}--\r\n`));
      expect(noFile.status).toBe(400);
      expect(tracks.appendActiveTake).not.toHaveBeenCalled();
    });

    it('404s for an unknown track', async () => {
      tracks.getTrack.mockResolvedValue(null);
      const r = await post(multipart(wav));
      expect(r.status).toBe(404);
    });
  });

  describe('POST /:id/supercollider/take (#9414)', () => {
    let previewDir;
    afterAll(async () => {
      await rm(musicDir, { recursive: true, force: true });
      if (previewDir) await rm(previewDir, { recursive: true, force: true });
    });
    const preview = {
      jobId: 'job-12345678', language: 'supercollider', source: 'Pbind(\\degree, 0)', sourceHash: 'a'.repeat(64), seed: 7,
      settings: { durationSec: 2, sampleRate: 8000, channels: 2, tempoBpm: 120 }, runtime: { version: '3.14.1-portos.1', policyVersion: 1 },
    };
    const wavBytes = (() => {
      const dataBytes = 8000 * 4 * 2;
      const buf = Buffer.alloc(44 + dataBytes);
      buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8);
      buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
      buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(8000 * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
      buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40);
      return buf;
    })();
    const take = (body) => request(app).post('/api/tracks/track-1/supercollider/take').send(body);

    it('stores the preview audio with its source, hash, seed and runtime as the active take', async () => {
      await mkdir(musicDir, { recursive: true });
      previewDir = await mkdtemp(join(tmpdir(), 'sc-preview-'));
      const wavPath = join(previewDir, 'preview-src.wav');
      await writeFile(wavPath, wavBytes);
      tracks.getTrack.mockResolvedValue({ id: 'track-1', prompt: 'saved prompt', renders: [] });
      readSuperColliderPreview.mockResolvedValue({ wavPath, preview });
      const r = await take({ jobId: 'job-12345678', title: 'Night Drive' });
      expect(r.status).toBe(200);
      expect(await readdir(musicDir)).toContain(r.body.filename);
      expect(tracks.appendActiveTake).toHaveBeenCalledWith('track-1', {
        audioFilename: r.body.filename, prompt: 'saved prompt', engine: 'code', durationSec: 2,
        codeProvenance: {
          language: 'supercollider', source: preview.source, sourceHash: preview.sourceHash, seed: 7,
          runtimeVersion: '3.14.1-portos.1', policyVersion: 1, settings: preview.settings,
        },
      }, { title: 'Night Drive' });
    });

    it('does not publish a multichannel part preview as an ordinary take', async () => {
      readSuperColliderPreview.mockResolvedValue({ wavPath: 'not-read', preview: { ...preview, partCount: 2 } });
      const r = await take({ jobId: 'job-12345678' });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('SUPERCOLLIDER_MIX_PREVIEW');
      expect(tracks.appendActiveTake).not.toHaveBeenCalled();
    });

    it('404s for an expired preview and never touches the track', async () => {
      readSuperColliderPreview.mockResolvedValue(null);
      const r = await take({ jobId: 'job-12345678' });
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('SUPERCOLLIDER_PREVIEW_NOT_FOUND');
      expect(tracks.appendActiveTake).not.toHaveBeenCalled();
    });

    it('rejects a job id that is not a plain id', async () => {
      expect((await take({ jobId: '../etc/passwd' })).status).toBe(400);
    });
  });

  describe('drawn waveform (#8376, painted canvas #8464)', () => {
    // One passage's reply: a single tonal stroke.
    const sketch = { title: 'Glass Tide', strokes: [{ path: [{ t: 0, hz: 440, a: 0.5 }, { t: 1, hz: 440, a: 0.5 }] }] };

    it('POST /:id/waveform/draw persists the painting on the track', async () => {
      tracks.getTrack.mockResolvedValue({ id: 'track-1', renders: [] });
      promptRunner.runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify(sketch) });
      const r = await request(app).post('/api/tracks/track-1/waveform/draw')
        .send({ description: 'glassy tidal ambient', durationSec: 12, revise: true, review: false, providerId: '' });
      expect(r.status).toBe(200);
      expect(r.body.sketch).toMatchObject({ version: 2, title: 'Glass Tide', durationSec: 12 });
      expect(tracks.updateTrack).toHaveBeenCalledWith('track-1', expect.objectContaining({
        waveSketch: expect.objectContaining({ title: 'Glass Tide' }), waveSketchPrompt: 'glassy tidal ambient',
      }));
      expect(r.body.track.waveSketchPrompt).toBe('glassy tidal ambient');
    });

    it('POST /:id/waveform/draw requires a description', async () => {
      const r = await request(app).post('/api/tracks/track-1/waveform/draw').send({});
      expect(r.status).toBe(400);
      expect(promptRunner.runPromptThroughProvider).not.toHaveBeenCalled();
    });

    it('POST /:id/waveform/render renders the stored painting, never a client-supplied one', async () => {
      tracks.getTrack.mockResolvedValue({ id: 'track-1', renders: [], waveSketch: null });
      const r = await request(app).post('/api/tracks/track-1/waveform/render').send({ sketch });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('WAVEFORM_EMPTY');
      expect(tracks.appendActiveTake).not.toHaveBeenCalled();
    });
  });
});
