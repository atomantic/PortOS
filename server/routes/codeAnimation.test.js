import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { canonicalStringify } from '../lib/objects.js';
import { codeAnimationPackageSchema, createCodeAnimationPackage, summarizeCodeAnimationPackage, CODE_ANIMATION_PACKAGE_LIMITS } from '../lib/codeAnimation/package.js';
import { JSON_BODY_LIMIT } from '../lib/uploadLimits.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const { codeAnimationRecords, codeAnimationHtml, codeAnimationPosters, productions } = vi.hoisted(() => ({
  productions: new Map(),
  codeAnimationRecords: new Map(),
  codeAnimationHtml: new Map(),
  // id → poster mtime; capture is a jailed-browser render, doubled here.
  codeAnimationPosters: new Map(),
}));

vi.mock('../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-code-animation-') }));
const ratedAnimations = vi.hoisted(() => new Map());
vi.mock('../services/mediaAnnotations.js', () => ({
  listRatedRefs: vi.fn(async (kind, rating) => [...ratedAnimations]
    .filter(([key, entry]) => key.startsWith(`${kind}:`) && entry.own?.rating === rating)
    .map(([key]) => key.slice(kind.length + 1))),
}));
vi.mock('../services/codeAnimation/jobStore.js', () => ({
  getCodeAnimationJobRecord: vi.fn(async (id) => codeAnimationRecords.get(id) ?? null),
  isCodeAnimationJobId: (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id),
  listCodeAnimationJobRecords: vi.fn(async () => [...codeAnimationRecords.values()]),
  listRunningCodeAnimationJobIds: vi.fn(async () => [...codeAnimationRecords.values()].filter((job) => job.status === 'running').map((job) => job.id)),
  listCodeAnimationJobPage: vi.fn(async ({ limit, cursor, ids }) => [...codeAnimationRecords.values()]
    .filter((job) => !ids || ids.includes(job.id))
    .filter((job) => !cursor || job.createdAt < cursor.createdAt || (job.createdAt === cursor.createdAt && job.id < cursor.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    .slice(0, limit + 1).map(({ id, status, title, providerId, model, createdAt }) => ({ id, status, title, providerId, model, createdAt }))),
  countCodeAnimationJobs: vi.fn(async ({ ids } = {}) => {
    const jobs = [...codeAnimationRecords.values()].filter((job) => !ids || ids.includes(job.id));
    return {
      total: jobs.length,
      running: jobs.filter((job) => job.status === 'running').length,
      completed: jobs.filter((job) => job.status === 'completed').length,
    };
  }),
  readCodeAnimationHtml: vi.fn(async (id) => codeAnimationHtml.get(id)),
  saveCodeAnimationHtml: vi.fn(async (id, html) => codeAnimationHtml.set(id, html)),
  saveCodeAnimationJobRecord: vi.fn(async (job) => codeAnimationRecords.set(job.id, job)),
  deleteCodeAnimationJobRecord: vi.fn(async (id) => codeAnimationRecords.delete(id)),
  codeAnimationJobFiles: vi.fn(async (id) => [
    ...(codeAnimationHtml.has(id) ? [`/animations/${id}.html`] : []),
    ...(codeAnimationPosters.has(id) ? [`/animations/${id}.jpg`] : []),
  ]),
  codeAnimationPosterPath: (id) => `${process.env.PORTOS_TEST_POSTER_DIR}/${id}.jpg`,
  codeAnimationPosterVersions: vi.fn(async (ids) => new Map(ids.filter((id) => codeAnimationPosters.has(id)).map((id) => [id, codeAnimationPosters.get(id)]))),
}));
vi.mock('../services/codeAnimation/projectStore.js', () => ({
  getProjectRecord: vi.fn(async (id) => productions.get(id) ?? null),
  deleteProjectRecord: vi.fn(async (id) => productions.delete(id)),
  getRevisionRecord: vi.fn(async () => ({ id: 'revision', files: [], manifest: { renderer: { kind: 'browser' }, audio: { kind: 'silence' } } })),
  startStageRun: vi.fn(async () => {}),
  saveStageRun: vi.fn(async () => {}),
  startImportRecord: vi.fn(),
  failImportRecord: vi.fn(async () => {}),
}));
vi.mock('../lib/nativeTrash.js', () => ({ moveToNativeTrash: vi.fn(async () => {}) }));
vi.mock('../services/codeAnimation/poster.js', () => ({
  captureCodeAnimationPoster: vi.fn(async (id) => {
    writeFileSync(`${process.env.PORTOS_TEST_POSTER_DIR}/${id}.jpg`, 'jpeg-bytes');
    codeAnimationPosters.set(id, 1700000000000);
    return true;
  }),
  settleCodeAnimationPoster: vi.fn(async () => false),
}));
vi.mock('../services/codeAnimation/events.js', () => ({
  // Observe the persisted state at emit time: a notification before a save
  // would make a socket-driven client read stale data with no later retry.
  emitCodeAnimationChanged: vi.fn((id) => ({
    id, status: codeAnimationRecords.get(id)?.status, html: codeAnimationHtml.get(id),
  })),
  emitCodeAnimationFilm: vi.fn(),
}));
vi.mock('../services/universeBuilder/crud.js', () => ({ getUniverse: vi.fn() }));
vi.mock('../services/moodBoard/db.js', () => ({ getBoard: vi.fn() }));
vi.mock('../services/provider/providers.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../services/tracks/index.js', () => ({ getTrack: vi.fn() }));
vi.mock('../services/promptRunner.js', () => ({
  runPromptThroughProvider: vi.fn(),
  resolveProviderAndModel: vi.fn(),
  assertProvider: vi.fn(),
  assertVisionRunUsedImages: vi.fn(),
}));
vi.mock('../services/runner.js', () => ({
  stopRun: vi.fn(async () => true),
}));
vi.mock('../services/mediaJobQueue/index.js', () => ({
  enqueueJob: vi.fn(async () => ({ jobId: 'media-export', position: 1, status: 'queued' })),
  listJobs: vi.fn(() => []),
}));
vi.mock('../lib/beatGrid.js', () => ({ getBeatGrid: vi.fn(async () => null) }));

vi.mock('../services/pipeline/musicGen.js', async (importOriginal) => ({
  ...await importOriginal(),
  isEngineHealthy: vi.fn(async () => true),
}));
vi.mock('../services/musicGeneration.js', () => ({
  queueMusicGeneration: vi.fn(async () => ({ jobId: 'media-audio', position: 1, status: 'queued' })),
}));
vi.mock('../services/trackAlbumMembership.js', () => ({
  createTrackWithAlbum: vi.fn(async (input) => ({ track: { id: 'track-soundtrack', ...input } })),
}));

import { emitCodeAnimationChanged } from '../services/codeAnimation/events.js';
import { moveToNativeTrash } from '../lib/nativeTrash.js';
import { isEngineHealthy } from '../services/pipeline/musicGen.js';
import { queueMusicGeneration } from '../services/musicGeneration.js';
import { createTrackWithAlbum } from '../services/trackAlbumMembership.js';
import { PATHS } from '../lib/paths.js';
import { getUniverse } from '../services/universeBuilder/crud.js';
import { getBoard } from '../services/moodBoard/db.js';
import { getProviderById } from '../services/provider/providers.js';
import { getTrack } from '../services/tracks/index.js';
import { listCodeAnimationJobPage, listCodeAnimationJobRecords, readCodeAnimationHtml, saveCodeAnimationHtml, saveCodeAnimationJobRecord } from '../services/codeAnimation/jobStore.js';
import { assertProvider, resolveProviderAndModel, runPromptThroughProvider } from '../services/promptRunner.js';
import { stopRun } from '../services/runner.js';
import { listActiveRenders } from '../services/renderActivity.js';
import { maintenance } from '../lib/maintenanceAdmission.js';
import { summarizeSystemActivity } from '../lib/systemIdle.js';
import { enqueueJob } from '../services/mediaJobQueue/index.js';
import { captureCodeAnimationPoster, settleCodeAnimationPoster } from '../services/codeAnimation/poster.js';
import { saveStageRun, startImportRecord } from '../services/codeAnimation/projectStore.js';
import { createBlenderJob, updateBlenderJob } from '../services/film/jobs.js';
import routes from './codeAnimation.js';
import { LATEST_BLENDER_VERSION } from '../lib/blenderVersion.js';

const makeApp = () => {
  const app = express();
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.use('/api/code-animation', routes);
  app.use(errorMiddleware);
  return app;
};

// A job's terminal status is readable before its change event fires. Wait for
// the event, or it lands late in this test's assertions or the next test's.
const expectChangeEmitted = (id, status) => expect(emitCodeAnimationChanged.mock.results.map(({ value }) => value))
  .toContainEqual(expect.objectContaining({ id, status }));

describe('ASCII image-loop preset', () => {
  it('uses the composition queue without contacting a model for a valid upload', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#27b4c1' } }).png().toBuffer();
    writeFileSync(join(PATHS.uploads, 'texture.png'), png);
    const response = await request(makeApp()).post('/api/code-animation/presets/ascii-image-loop').send({ filename: 'texture.png' });
    expect(response.status).toBe(202);
    expect(enqueueJob).toHaveBeenCalledWith({
      kind: 'html-composition',
      params: { directory: expect.stringMatching(/^code-animation-exports\/ascii-image-loop\//) },
    });
    expect(resolveProviderAndModel).not.toHaveBeenCalled();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it.each([
    ['https://example.com/image.png', 400],
    ['../image.png', 400],
    ['missing-image.png', 404],
    ['abc12345-theme.mp3', 400],
    ['abc12345-hero.png', 400],
  ])('rejects invalid input %s before queueing', async (filename, status) => {
    const response = await request(makeApp()).post('/api/code-animation/presets/ascii-image-loop').send({ filename });
    expect(response.status).toBe(status);
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });
});

const UNIVERSE = {
  id: 'universe-1',
  name: 'Example Universe',
  influences: { embrace: ['ink wash', 'muted indigo'], avoid: ['photorealism'] },
  styleNotes: 'quiet and melancholic',
  styleReferences: [{ id: 'ref-1', title: 'Night markets', prompt: 'paper lanterns', imageRefs: ['style-ref.png'] }],
  moodBoardId: 'board-1',
  logline: 'A drowned city keeps its lamps lit',
  premise: 'Lamplighters trade memory for oil',
  characters: [{ id: 'chr-1', name: 'Mira', role: 'lamplighter', physicalDescription: 'tall, oil-stained coat' }],
  places: [{ id: 'set-1', name: 'The Lower Market', description: 'flooded arcade of stalls' }],
  objects: [{ id: 'obj-1', name: 'The Brass Wick', significance: 'never gutters' }],
};
const BOARD = {
  id: 'board-1',
  name: 'Dusk',
  description: 'amber evenings',
  items: [
    { id: 'i1', type: 'image', mediaKey: 'image:pin.png', caption: 'harbor glow' },
    { id: 'i2', type: 'text', text: 'long shadows' },
    { id: 'i3', type: 'image', imageUrl: '/data/image-refs/sheet.png', caption: 'canon sheet' },
  ],
};
const brief = { concept: 'A lantern drifts over a sleeping city', universeId: 'universe-1' };

beforeAll(() => {
  process.env.PORTOS_TEST_POSTER_DIR = join(PATHS.data, 'code-animations');
  mkdirSync(process.env.PORTOS_TEST_POSTER_DIR, { recursive: true });
  mkdirSync(PATHS.uploads, { recursive: true });
  mkdirSync(PATHS.imageRefs, { recursive: true });
  mkdirSync(PATHS.images, { recursive: true });
  mkdirSync(PATHS.music, { recursive: true });
  writeFileSync(join(PATHS.uploads, 'abc12345-hero.png'), 'png');
  writeFileSync(join(PATHS.uploads, 'abc12345-theme.mp3'), 'mp3');
  writeFileSync(join(PATHS.imageRefs, 'style-ref.png'), 'png');
  writeFileSync(join(PATHS.images, 'pin.png'), 'png');
  writeFileSync(join(PATHS.imageRefs, 'sheet.png'), 'png');
  writeFileSync(join(PATHS.music, 'track-active.mp3'), 'mp3');
  writeFileSync(join(PATHS.music, 'wavesketch-active.wav'), 'wav');
});
afterAll(cleanupTempDataRoots);

beforeEach(() => {
  vi.clearAllMocks();
  codeAnimationRecords.clear();
  codeAnimationHtml.clear();
  codeAnimationPosters.clear();
  productions.clear();
  getUniverse.mockResolvedValue(UNIVERSE);
  getBoard.mockResolvedValue(BOARD);
  resolveProviderAndModel.mockResolvedValue({ provider: { id: 'api-1', type: 'api', servicePlan: 'local' }, selectedModel: 'example-model' });
});

describe('Code Animation fast-export audio notes', () => {
  it('includes uploaded audio and distinguishes omitted procedural audio from intentional silence without generating sound', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const job = { id, status: 'completed', frame: { width: 1920, height: 1080, fps: 24, durationSeconds: 15 } };
    codeAnimationHtml.set(id, '<!doctype html><html><head></head><body><canvas></canvas></body></html>');
    const app = makeApp();
    for (const [fields, note, audio = {}] of [
      [{ input: { soundtrack: 'procedural' } }, /Procedural Web Audio.*export is silent/],
      [{ audioUrl: '/api/uploads/abc12345-theme.mp3' }, null, { audioUpload: 'abc12345-theme.mp3' }],
      [{ input: { soundtrack: 'none' } }, /No soundtrack was requested.*intentionally silent/],
      [{}, null], // Unknown legacy intent is not declared intentional silence.
    ]) {
      codeAnimationRecords.set(id, { ...job, ...fields });
      const response = await request(app).post(`/api/code-animation/${id}/export`);
      expect(response.status).toBe(202);
      expect(response.body).toMatchObject({ jobId: 'media-export', status: 'queued' });
      expect(response.body.notes).toEqual(note ? [expect.stringMatching(note)] : []);
      expect(enqueueJob).toHaveBeenLastCalledWith({ kind: 'html-composition', params: {
        directory: expect.stringMatching(new RegExp(`^code-animation-exports/${id}/[0-9a-f-]{36}$`)),
        ...audio,
      } });
    }
    expect(enqueueJob.mock.calls).toHaveLength(4);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('rejects a missing uploaded soundtrack without queueing a silent export', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    codeAnimationRecords.set(id, { id, status: 'completed', audioUrl: '/api/uploads/missing.wav', frame: { width: 1920, height: 1080 } });
    codeAnimationHtml.set(id, '<html><head></head><body><canvas></canvas></body></html>');
    const response = await request(makeApp()).post(`/api/code-animation/${id}/export`);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('AUDIO_NOT_FOUND');
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/code-animation/jobs/:id', () => {
  const id = '00000000-0000-4000-8000-000000000004';
  const finished = { id, status: 'completed', title: 'Station boot', input: {}, frame: { durationSeconds: 20 } };

  it('moves the files to the Trash before removing the gallery item', async () => {
    codeAnimationRecords.set(id, finished);
    codeAnimationHtml.set(id, '<!doctype html>');
    const app = makeApp();
    const res = await request(app).delete(`/api/code-animation/jobs/${id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id, deleted: true });
    expect(moveToNativeTrash).toHaveBeenCalledWith([`/animations/${id}.html`]);
    expect(codeAnimationRecords.has(id)).toBe(false);
    expect(emitCodeAnimationChanged).toHaveBeenCalledWith(id, 'deleted');
    expect((await request(app).delete(`/api/code-animation/jobs/${id}`)).status).toBe(404);
  });

  it('waits for a poster still being drawn, so it goes to the Trash too', async () => {
    codeAnimationRecords.set(id, finished);
    codeAnimationHtml.set(id, '<!doctype html>');
    let drawn;
    settleCodeAnimationPoster.mockReturnValueOnce(new Promise((resolve) => { drawn = resolve; }));
    const deleting = request(makeApp()).delete(`/api/code-animation/jobs/${id}`).then((res) => res);
    await vi.waitFor(() => expect(settleCodeAnimationPoster).toHaveBeenCalledWith(id));
    codeAnimationPosters.set(id, 1700000000000);
    drawn(true);
    expect((await deleting).status).toBe(200);
    expect(moveToNativeTrash).toHaveBeenCalledWith([`/animations/${id}.html`, `/animations/${id}.jpg`]);
  });

  it('keeps the item when the Trash refuses its files', async () => {
    codeAnimationRecords.set(id, finished);
    codeAnimationHtml.set(id, '<!doctype html>');
    moveToNativeTrash.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'TRASH_REFUSED' }));
    const res = await request(makeApp()).delete(`/api/code-animation/jobs/${id}`);
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('CODE_ANIMATION_TRASH_FAILED');
    expect(codeAnimationRecords.has(id)).toBe(true);
  });
});

describe('DELETE /api/code-animation/projects/:id', () => {
  const id = '00000000-0000-4000-8000-000000000005';
  const remove = () => request(makeApp()).delete(`/api/code-animation/projects/${id}`);
  // Each kind's own folder, and a way to start a job that runs until the returned function ends it.
  const kinds = [
    ['film', 'a render', ['code-animation', 'films', id], async () => {
      const job = createBlenderJob({ kind: 'code-animation', id, emit: () => {} }, { kind: 'cut', quality: 'preview' });
      return () => updateBlenderJob(job, { status: 'canceled' });
    }],
    ['package', 'a stage run', ['code-animations', 'projects', id], async () => {
      let end;
      saveStageRun.mockReturnValue(new Promise((resolve) => { end = resolve; }));
      expect((await request(makeApp()).post(`/api/code-animation/projects/${id}/stage-runs`).send({})).status).toBe(202);
      return () => end();
    }],
    ['package', 'an import', ['code-animations', 'projects', id], async () => {
      let end;
      startImportRecord.mockReturnValue(new Promise((resolve) => { end = () => resolve(false); }));
      const { body } = await request(makeApp()).get('/api/code-animation/packages/starter/blender');
      const importing = request(makeApp()).post(`/api/code-animation/projects/${id}/import`).send(body).then((res) => res);
      await vi.waitFor(() => expect(startImportRecord).toHaveBeenCalled(), { timeout: 20_000 });
      return async () => { end(); await importing; };
    }],
  ];

  it.each(kinds)('moves a %s to the Trash with its files, and refuses during %s', async (kind, _job, path, startJob) => {
    productions.set(id, { id, kind, title: 'Example', candidateRevisionId: 'revision', budgets: {}, localSettings: {} });
    const directory = join(PATHS.data, ...path);
    mkdirSync(directory, { recursive: true });
    const endJob = await startJob();
    const busy = await remove();
    expect([busy.status, busy.body.code]).toEqual([409, 'CODE_ANIMATION_PRODUCTION_BUSY']);
    expect(moveToNativeTrash).not.toHaveBeenCalled();
    await endJob();

    moveToNativeTrash.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'TRASH_REFUSED' }));
    await vi.waitFor(async () => expect((await remove()).body.code).toBe('CODE_ANIMATION_TRASH_FAILED'), { timeout: 20_000 });
    expect(productions.has(id)).toBe(true);
    expect(emitCodeAnimationChanged).not.toHaveBeenCalledWith(id, 'deleted');

    const done = await remove();
    expect([done.status, done.body]).toEqual([200, { id, deleted: true }]);
    expect(moveToNativeTrash).toHaveBeenLastCalledWith([directory]);
    expect(productions.has(id)).toBe(false);
    expect(emitCodeAnimationChanged).toHaveBeenLastCalledWith(id, 'deleted');
    expect((await remove()).status).toBe(404);
  });

  it('deletes a production that has no files yet', async () => {
    productions.set('00000000-0000-4000-8000-000000000006', { id: '00000000-0000-4000-8000-000000000006', kind: 'film', title: 'Example' });
    expect((await request(makeApp()).delete('/api/code-animation/projects/00000000-0000-4000-8000-000000000006')).status).toBe(200);
    expect(moveToNativeTrash).not.toHaveBeenCalled();
    expect(productions.size).toBe(0);
  });
});

describe('POST /api/code-animation/:id/soundtrack', () => {
  const id = '00000000-0000-4000-8000-000000000002';
  const finished = { id, status: 'completed', title: 'Lantern', input: { soundtrack: 'none' },
    frame: { width: 1920, height: 1080, fps: 24, durationSeconds: 120 }, audioUrl: null };
  const body = { prompt: 'Warm analog synths', engine: 'acestep15' };

  it('renders a film-length track for a finished animation, which then becomes its audio', async () => {
    codeAnimationRecords.set(id, finished);
    codeAnimationHtml.set(id, '<!doctype html><html><head></head><body></body></html>');
    const app = makeApp();
    const started = await request(app).post(`/api/code-animation/${id}/soundtrack`).send(body);
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({ trackId: 'track-soundtrack', mediaJobId: 'media-audio', engine: 'acestep15', durationSec: 120, instrumentalOnly: true });
    expect(createTrackWithAlbum).toHaveBeenCalledWith({ title: 'Lantern soundtrack' }, { preserveUnassigned: true });
    expect(queueMusicGeneration).toHaveBeenCalledWith({ trackId: 'track-soundtrack', prompt: 'Warm analog synths', instrumentalOnly: true, engine: 'acestep15', durationSec: 120, creativeProviderPolicy: 'local-free' });
    expect(codeAnimationRecords.get(id).soundtrack).toMatchObject({ trackId: 'track-soundtrack', mediaJobId: 'media-audio' });
    expect(emitCodeAnimationChanged).toHaveBeenCalledWith(id);

    // Until the render lands the original (silent) audio stands.
    getTrack.mockResolvedValue({ id: 'track-soundtrack', title: 'Lantern soundtrack' });
    expect((await request(app).get(`/api/code-animation/generate/${id}`)).body.audioUrl).toBeNull();
    getTrack.mockResolvedValue({ id: 'track-soundtrack', title: 'Lantern soundtrack', audioFilename: 'take 1.wav', durationSec: 120 });
    const read = await request(app).get(`/api/code-animation/generate/${id}`);
    expect(read.body.audioUrl).toBe('/data/music/take%201.wav');
    expect(read.body.input.audio).toMatchObject({ source: 'track', trackId: 'track-soundtrack' });

    // Regenerating renders a new take on the same track.
    expect((await request(app).post(`/api/code-animation/${id}/soundtrack`).send({ ...body, prompt: 'Softer' })).status).toBe(202);
    expect(createTrackWithAlbum).toHaveBeenCalledTimes(1);
    expect(queueMusicGeneration).toHaveBeenLastCalledWith(expect.objectContaining({ trackId: 'track-soundtrack', prompt: 'Softer' }));
  });

  it('refuses a model that cannot render the whole film, an uninstalled one, and an unfinished animation', async () => {
    codeAnimationRecords.set(id, finished);
    const app = makeApp();
    const short = await request(app).post(`/api/code-animation/${id}/soundtrack`).send({ ...body, engine: 'musicgen' });
    expect(short.status).toBe(400);
    expect(short.body.code).toBe('CODE_ANIMATION_SOUNDTRACK_TOO_LONG');
    expect(short.body.error).toMatch(/120s.*at most 30s/);
    isEngineHealthy.mockResolvedValueOnce(false);
    expect((await request(app).post(`/api/code-animation/${id}/soundtrack`).send(body)).body.code).toBe('CODE_ANIMATION_SOUNDTRACK_ENGINE_NOT_READY');
    codeAnimationRecords.set(id, { ...finished, status: 'running' });
    expect((await request(app).post(`/api/code-animation/${id}/soundtrack`).send(body)).status).toBe(409);
    expect(queueMusicGeneration).not.toHaveBeenCalled();
  });

  it('gives a coded score one soundtrack track, created on first use and reused after', async () => {
    codeAnimationRecords.set(id, finished);
    const app = makeApp();
    const first = await request(app).post(`/api/code-animation/${id}/soundtrack/track`);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ trackId: 'track-soundtrack' });
    expect(codeAnimationRecords.get(id).soundtrack).toMatchObject({ trackId: 'track-soundtrack', mediaJobId: null });
    getTrack.mockResolvedValue({ id: 'track-soundtrack', title: 'Lantern soundtrack' });
    expect((await request(app).post(`/api/code-animation/${id}/soundtrack/track`)).body).toEqual({ trackId: 'track-soundtrack' });
    expect(createTrackWithAlbum).toHaveBeenCalledTimes(1);
    expect(queueMusicGeneration).not.toHaveBeenCalled();
  });
});

describe('Code Animation portable packages', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const html = '<!doctype html><html><body><script>window.renderFrame = t => t;</script></body></html>\n';
  const savedJob = () => ({
    id, status: 'completed', title: 'Example animation', providerId: 'local-provider',
    model: 'example-model', runId: 'local-run',
    frame: { width: 1920, height: 1080, fps: 24, durationSeconds: 15 },
    input: { concept: 'A brass toy takes flight', cast: 'A mechanical beetle', onScreenText: 'Takeoff',
      styleNotes: 'Painted surfaces', renderer: 'webgl', soundtrack: 'none', universeId: 'local-universe' },
    prompt: 'Example local path: <local-path>', attachments: [{ url: '/api/uploads/example.png' }],
  });
  const pkg = () => createCodeAnimationPackage({
    title: 'Example short', brief: { concept: 'A toy takes flight', cast: '', onScreenText: '' },
    styleGuide: '', renderer: { kind: 'blender', version: 'example-runtime-v1', engine: 'EEVEE' },
    format: { width: 1920, height: 1080, fps: 24, durationSeconds: 15 }, seed: 42,
    entrypoints: [{ role: 'scene', path: 'src/scene.py' }], assets: ['assets/sound.wav'],
    shots: [{ label: 'Reveal', startSeconds: 0, endSeconds: 15 }],
    events: [{ label: 'Impact', atSeconds: 3 }], audio: { kind: 'file', path: 'assets/sound.wav' },
    execution: { requested: null, effective: null },
  }, [{ path: 'src/scene.py', content: 'raise RuntimeError("must never execute")\n' },
    { path: 'assets/sound.wav', content: Buffer.from([0, 255, 128]).toString('base64'), encoding: 'base64' }]);
  // Simulate an external harness minting hashes, including for invalid paths or
  // sizes, so rejection proves the declared boundary rather than a stale hash.
  const rehash = (value) => {
    const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
    value.files.forEach((file) => { file.sha256 = sha(Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8')); });
    value.revisionHash = sha(canonicalStringify({ schemaVersion: value.schemaVersion, manifest: value.manifest,
      files: value.files.map(({ path, sha256 }) => ({ path, sha256 })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) }));
    return value;
  };

  it('serves the original Blender starter as an unchanged data-only package', async () => {
    const response = await request(makeApp()).get('/api/code-animation/packages/starter/blender');
    expect(response.status).toBe(200);
    expect(response.body.manifest).toMatchObject({ renderer: { kind: 'blender', version: LATEST_BLENDER_VERSION, engine: 'CYCLES' }, format: { width: 1920, height: 1080, fps: 24, durationSeconds: 10 } });
    expect(codeAnimationPackageSchema.safeParse(response.body).success).toBe(true);
    expect(response.body.files[0].content).toContain('def build_scene(config):');
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
    const foreignAuthority = structuredClone(response.body);
    foreignAuthority.manifest.renderer.executionMode = 'trusted-local';
    expect(codeAnimationPackageSchema.safeParse(rehash(foreignAuthority)).success).toBe(false);
  });

  it('serves the vendored three.js modules the sandboxed preview inlines (#10464)', async () => {
    const response = await request(makeApp()).get('/api/code-animation/vendor/three');
    expect(response.status).toBe(200);
    const byPath = new Map(response.body.files.map((file) => [file.path, file]));
    expect(response.body.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(byPath.get('three.module.js').text).toContain("from './three.core.js'");
    expect(byPath.get('addons/postprocessing/UnrealBloomPass.js').sha256).toMatch(/^[0-9a-f]{64}$/);
    // Only allowlisted addons leave the server; nothing else under three/examples does.
    expect(byPath.has('addons/loaders/GLTFLoader.js')).toBe(false);
  });

  it('downloads exact legacy HTML with portable fields, validates it, and still reopens the job', async () => {
    codeAnimationRecords.set(id, savedJob());
    codeAnimationHtml.set(id, html);
    const app = makeApp();
    const response = await request(app).get(`/api/code-animation/${id}/package`);
    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toContain(`code-animation-${id}.json`);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.body.files).toEqual([{ path: 'index.html', encoding: 'utf8', content: html,
      sha256: createHash('sha256').update(html).digest('hex') }]);
    expect(response.body.manifest).toMatchObject({ title: 'Example animation', styleGuide: 'Painted surfaces',
      brief: { concept: 'A brass toy takes flight', cast: 'A mechanical beetle', onScreenText: 'Takeoff' },
      format: savedJob().frame, execution: { requested: null, effective: null }, seed: null });
    expect(JSON.stringify(response.body)).not.toMatch(/local-provider|local-run|local-universe|local-path|api\/uploads/);
    const checked = codeAnimationPackageSchema.parse(response.body);
    expect(summarizeCodeAnimationPackage(checked)).toMatchObject({ revisionHash: response.body.revisionHash, fileCount: 1, executed: false });
    expect((await request(app).get(`/api/code-animation/generate/${id}`)).body.html).toBe(html);
  });

  it('validates Blender/binary packages without reading, writing, generating, or executing work', () => {
    const value = pkg();
    const checked = summarizeCodeAnimationPackage(codeAnimationPackageSchema.parse(value));
    expect(checked).toEqual({ schemaVersion: 1, revisionHash: value.revisionHash,
      renderer: value.manifest.renderer, fileCount: 2, totalBytes: Buffer.byteLength(value.files[0].content) + 3, executed: false });
    expect(readCodeAnimationHtml).not.toHaveBeenCalled();
    expect(saveCodeAnimationHtml).not.toHaveBeenCalled();
    expect(saveCodeAnimationJobRecord).not.toHaveBeenCalled();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    // Object key/file ordering and equivalent transport encoding are incidental.
    value.manifest.renderer = { engine: 'EEVEE', version: 'example-runtime-v1', kind: 'blender' };
    value.files.reverse();
    value.files[1].content = Buffer.from(value.files[1].content).toString('base64');
    value.files[1].encoding = 'base64';
    expect(codeAnimationPackageSchema.parse(value).revisionHash).toBe(checked.revisionHash);
    value.files[1].content = Buffer.from('changed source').toString('base64');
    expect(codeAnimationPackageSchema.safeParse(value).success).toBe(false);
    rehash(value);
    expect(codeAnimationPackageSchema.parse(value).revisionHash).not.toBe(checked.revisionHash);
  });

  it.each(['../scene.py', '/scene.py', 'C:/scene.py', 'src\\scene.py', 'src//scene.py',
    'src/./scene.py', 'src/%2e%2e/scene.py', 'src/scene.py.', 'src/CON.py', '.git/config'])
  ('rejects portable path escape/ambiguity: %s', (path) => {
    const value = pkg();
    value.files[0].path = path;
    value.manifest.entrypoints[0].path = path;
    const result = codeAnimationPackageSchema.safeParse(rehash(value));
    expect(result.success).toBe(false);
    expect(result.error.issues.some(({ message }) => message.includes('portable relative package path'))).toBe(true);
  });

  it.each([
    ['unknown version', (v) => { v.schemaVersion = 3; }],
    ['installation command', (v) => { v.manifest.renderer.command = 'example executable'; }],
    ['case collision', (v) => { v.files.push({ ...v.files[0], path: 'SRC/scene.py' }); }],
    ['duplicate path', (v) => { v.files.push({ ...v.files[0] }); }],
    ['file as parent', (v) => { v.files.push({ ...v.files[0], path: 'src/scene.py/child.py' }); }],
    ['missing entrypoint', (v) => { v.manifest.entrypoints[0].path = 'missing.py'; }],
    ['missing asset', (v) => { v.manifest.assets = ['missing.png']; }],
    ['missing audio', (v) => { v.manifest.audio.path = 'missing.wav'; }],
    ['backwards shot', (v) => { v.manifest.shots[0].startSeconds = 16; }],
    ['late event', (v) => { v.manifest.events[0].atSeconds = 16; }],
    ['noncanonical base64', (v) => { v.files[1].content += '!'; }],
    ['invalid UTF-8 text', (v) => { v.files[0].content = '\ud800'; }],
  ])('rejects malformed packages: %s', (_name, mutate) => {
    const value = pkg();
    mutate(value);
    expect(codeAnimationPackageSchema.safeParse(rehash(value)).success).toBe(false);
  });

  it('rejects a stale revision digest even when every file digest is correct', () => {
    const value = pkg();
    value.manifest.seed = 43;
    const result = codeAnimationPackageSchema.safeParse(value);
    expect(result.success).toBe(false);
    expect(result.error.issues).toContainEqual(expect.objectContaining({ path: ['revisionHash'], message: 'Revision digest does not match the package' }));
  });

  it('enforces decoded per-file, aggregate, and file-count bounds with correct hashes', () => {
    const value = pkg();
    value.files[0].content = 'é'.repeat(CODE_ANIMATION_PACKAGE_LIMITS.fileBytes / 2 + 1);
    const oversized = codeAnimationPackageSchema.safeParse(rehash(value));
    expect(oversized.success).toBe(false);
    expect(oversized.error.issues).toContainEqual(expect.objectContaining({ path: ['files', 0, 'content'], message: 'File exceeds the decoded byte limit' }));
    value.files = Array.from({ length: 5 }, (_, i) => ({ ...pkg().files[0], path: `file${i}.py`,
      content: 'a'.repeat(CODE_ANIMATION_PACKAGE_LIMITS.fileBytes) }));
    value.manifest.entrypoints[0].path = 'file0.py';
    value.manifest.assets = [];
    value.manifest.audio = { kind: 'silence' };
    const aggregate = codeAnimationPackageSchema.safeParse(rehash(value));
    expect(aggregate.success).toBe(false);
    expect(aggregate.error.issues).toContainEqual(expect.objectContaining({ path: ['files'], message: 'Package exceeds the decoded byte limit' }));
    value.files = Array.from({ length: 65 }, (_, i) => ({ ...pkg().files[0], path: `file${i}.py` }));
    expect(codeAnimationPackageSchema.safeParse(rehash(value)).success).toBe(false);
  });

  it('reports unavailable jobs and declares external/procedural audio without fetching it', async () => {
    const app = makeApp();
    expect((await request(app).get(`/api/code-animation/${id}/package`)).status).toBe(404);
    expect((await request(app).get('/api/code-animation/not-an-id/package')).status).toBe(400);
    codeAnimationRecords.set(id, { ...savedJob(), status: 'failed' });
    expect((await request(app).get(`/api/code-animation/${id}/package`)).status).toBe(409);
    expect(readCodeAnimationHtml).not.toHaveBeenCalled();
    codeAnimationHtml.set(id, html);
    codeAnimationRecords.set(id, { ...savedJob(), audioUrl: '/api/uploads/example.wav' });
    expect((await request(app).get(`/api/code-animation/${id}/package`)).body.manifest.audio.kind).toBe('external');
    codeAnimationRecords.set(id, { ...savedJob(), input: { ...savedJob().input, soundtrack: 'procedural' } });
    expect((await request(app).get(`/api/code-animation/${id}/package`)).body.manifest.audio.kind).toBe('procedural');
    expect(getTrack).not.toHaveBeenCalled();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    codeAnimationHtml.set(id, 'a'.repeat(CODE_ANIMATION_PACKAGE_LIMITS.fileBytes + 1));
    const tooLarge = await request(app).get(`/api/code-animation/${id}/package`);
    expect(tooLarge.status).toBe(422);
    expect(tooLarge.body.code).toBe('CODE_ANIMATION_PACKAGE_TOO_LARGE');
  });
});

describe('GET /api/code-animation/jobs', () => {
  it('reconciles only stale running records before paging and counting', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    codeAnimationRecords.set(id, { id, status: 'running', title: 'Interrupted', concept: 'Private brief',
      createdAt: '2026-01-01T00:00:00.000Z' });
    const response = await request(makeApp()).get('/api/code-animation/jobs?limit=50');
    expect(response.status).toBe(200);
    expect(response.body.items).toMatchObject([{ id, status: 'failed' }]);
    expect(response.body.counts).toEqual({ running: 0, completed: 0 });
    expect(emitCodeAnimationChanged.mock.results.map(({ value }) => value)).toEqual([
      { id, status: 'failed', html: undefined },
    ]);
    expect(listCodeAnimationJobRecords).not.toHaveBeenCalled();
    expect((await request(makeApp()).get(`/api/code-animation/generate/${id}`)).body.error)
      .toMatch(/interrupted by a server restart/);
  });

  it('keeps the legacy array and pages a compact thousand-job archive with stable equal-time cursors', async () => {
    const createdAt = '2026-01-01T00:00:00.000Z';
    for (let n = 0; n < 1000; n += 1) {
      const id = `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
      codeAnimationRecords.set(id, { id, status: 'completed', title: `Animation ${n}`, concept: 'x'.repeat(2000), createdAt });
    }
    const app = makeApp();
    const legacy = await request(app).get('/api/code-animation/jobs');
    expect(legacy.status).toBe(200);
    expect(legacy.body).toHaveLength(1000);
    expect(legacy.body[0].concept).toHaveLength(2000);

    const first = await request(app).get('/api/code-animation/jobs?limit=50');
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(50);
    expect(first.body.items[0]).not.toHaveProperty('concept');
    expect(first.body.counts).toEqual({ running: 0, completed: 1000 });
    expect(first.body.total).toBe(1000);
    expect(JSON.stringify(first.body).length).toBeLessThan(JSON.stringify(legacy.body).length / 10);
    expect(first.body.nextCursor).toBeTruthy();
    expect(JSON.parse(Buffer.from(first.body.nextCursor, 'base64url').toString('utf8'))).toEqual([createdAt, first.body.items.at(-1).id]);
    const second = await request(app).get(`/api/code-animation/jobs?limit=50&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    expect(second.body.items).toHaveLength(50);
    expect(new Set([...first.body.items, ...second.body.items].map(({ id }) => id)).size).toBe(100);
    const capped = await request(app).get('/api/code-animation/jobs?limit=1000');
    expect(capped.body.items).toHaveLength(100);
    expect(listCodeAnimationJobPage).toHaveBeenLastCalledWith({ limit: 100, cursor: null });
    expect((await request(app).get('/api/code-animation/jobs?cursor=garbage')).status).toBe(400);
  });
});

describe('GET /api/code-animation/jobs?rating', () => {
  it('pages and counts only the generations rated good or bad', async () => {
    const jobs = ['a', 'b', 'c'].map((n, i) => ({ id: `00000000-0000-4000-8000-00000000000${i + 1}`, status: 'completed', title: n,
      concept: 'x', createdAt: `2026-01-0${i + 1}T00:00:00.000Z` }));
    for (const job of jobs) codeAnimationRecords.set(job.id, job);
    const rate = (job, rating) => ratedAnimations.set(`code-animation:${job.id}`, { own: { rating }, others: [] });
    rate(jobs[0], 'good');
    rate(jobs[2], 'good');
    rate(jobs[1], 'bad');
    // Another machine's rating is theirs, not this user's view here.
    ratedAnimations.set('code-animation:00000000-0000-4000-8000-000000000009', { own: null, others: [{ rating: 'good' }] });
    const app = makeApp();
    const good = await request(app).get('/api/code-animation/jobs?limit=1&rating=good');
    expect(good.status).toBe(200);
    expect(good.body.items.map(({ title }) => title)).toEqual(['c']);
    expect(good.body.total).toBe(2);
    expect(good.body.counts).toEqual({ running: 0, completed: 2 });
    const next = await request(app).get(`/api/code-animation/jobs?limit=1&rating=good&cursor=${encodeURIComponent(good.body.nextCursor)}`);
    expect(next.body.items.map(({ title }) => title)).toEqual(['a']);
    expect(next.body.nextCursor).toBeNull();
    expect((await request(app).get('/api/code-animation/jobs?limit=5&rating=bad')).body.items.map(({ title }) => title)).toEqual(['b']);
    ratedAnimations.delete(`code-animation:${jobs[1].id}`);
    const none = await request(app).get('/api/code-animation/jobs?limit=5&rating=bad');
    expect(none.body).toMatchObject({ items: [], total: 0, nextCursor: null });
    expect((await request(app).get('/api/code-animation/jobs?rating=meh')).status).toBe(400);
  });
});

describe('Code Animation gallery posters', () => {
  const id = '00000000-0000-4000-8000-0000000000aa';
  const completed = { id, status: 'completed', title: 'Lantern', concept: 'x', createdAt: '2026-01-01T00:00:00.000Z' };

  it('draws a missing poster on request, lists its version, and serves it cacheably', async () => {
    codeAnimationRecords.set(id, completed);
    const app = makeApp();
    const before = await request(app).get('/api/code-animation/jobs?limit=50');
    expect(before.body.items[0]).not.toHaveProperty('posterVersion');
    const missing = await request(app).get(`/api/code-animation/jobs/${id}/poster?v=1`);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({
      error: 'Poster not found',
      code: 'NOT_FOUND',
      timestamp: expect.any(Number),
    });
    expect(missing.headers['cache-control'] || '').not.toMatch(/immutable/);

    const drawn = await request(app).post(`/api/code-animation/jobs/${id}/poster`);
    expect(drawn.status).toBe(200);
    expect(drawn.body).toEqual({ posterVersion: 1700000000000 });
    expect((await request(app).get('/api/code-animation/jobs?limit=50')).body.items[0].posterVersion).toBe(1700000000000);
    const served = await request(app).get(`/api/code-animation/jobs/${id}/poster?v=1700000000000`);
    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toMatch(/image\/jpeg/);
    expect(served.headers['cache-control']).toMatch(/immutable/);
  });

  it('refuses a poster for a job that has not completed, an unknown job, and a non-uuid id', async () => {
    codeAnimationRecords.set(id, { ...completed, status: 'running' });
    const app = makeApp();
    expect((await request(app).post(`/api/code-animation/jobs/${id}/poster`)).status).toBe(409);
    expect((await request(app).post('/api/code-animation/jobs/00000000-0000-4000-8000-0000000000bb/poster')).status).toBe(404);
    expect((await request(app).get('/api/code-animation/jobs/..%2F..%2Fsecrets/poster')).status).toBe(400);
    expect(captureCodeAnimationPoster).not.toHaveBeenCalled();
  });
});

describe('POST /api/code-animation/brief', () => {
  const briefResponse = (body) => ({ runId: 'run-b', text: `\`\`\`json\n${JSON.stringify(body)}\n\`\`\`` });

  it('writes the brief from the universe bible and canon cast', async () => {
    runPromptThroughProvider.mockResolvedValue(briefResponse({
      title: 'The Brass Wick',
      concept: 'Mira climbs the flooded arcade as the lamps go out one by one.',
      cast: 'Mira — tall, oil-stained coat; lantern pole that dips when she is afraid.',
      onScreenText: '0:02 "One light remains"',
      styleNotes: 'colder blues at the climax',
    }));
    const res = await request(makeApp()).post('/api/code-animation/brief').send({
      universeId: 'universe-1',
      seedIdea: 'a chase that ends in silence',
    });
    expect(res.status).toBe(200);
    expect(res.body.brief).toEqual({
      title: 'The Brass Wick',
      concept: 'Mira climbs the flooded arcade as the lamps go out one by one.',
      cast: 'Mira — tall, oil-stained coat; lantern pole that dips when she is afraid.',
      onScreenText: '0:02 "One light remains"',
      styleNotes: 'colder blues at the climax',
    });
    const call = runPromptThroughProvider.mock.calls[0][0];
    expect(call.source).toBe('code-animation-brief');
    expect(call.cwd).toBe(PATHS.data);
    expect(call.prompt).toContain('a chase that ends in silence');
    expect(call.prompt).toContain('  - Mira [lamplighter]: tall, oil-stained coat');
    expect(call.prompt).toContain('Mood board: "Dusk"');
    // The brief is text — no reference images are attached or named.
    expect(call.screenshots).toBeUndefined();
    expect(call.prompt).not.toContain('Reference images');
  });

  it('gives the brief writer the chosen grammar\'s native moves', async () => {
    runPromptThroughProvider.mockResolvedValue(briefResponse({ title: 't', concept: 'c', cast: '', onScreenText: '', styleNotes: '' }));
    const res = await request(makeApp()).post('/api/code-animation/brief').send({ universeId: 'universe-1', styleGrammarId: 'blueprint-draft' });
    expect(res.status).toBe(200);
    expect(runPromptThroughProvider.mock.calls[0][0].prompt).toContain('Exploded assembly');
    expect((await request(makeApp()).post('/api/code-animation/brief').send({ universeId: 'universe-1', styleGrammarId: 'no-such-style' })).status).toBe(400);
  });

  it('502s a response that holds no brief', async () => {
    runPromptThroughProvider.mockResolvedValue({ text: 'I would rather not.' });
    const res = await request(makeApp()).post('/api/code-animation/brief').send({ universeId: 'universe-1' });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('LLM_INVALID_JSON');
  });

  it('refuses a request with no universe and nothing written', async () => {
    const res = await request(makeApp()).post('/api/code-animation/brief').send({ seedIdea: '' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BRIEF_INPUT_REQUIRED');
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('surfaces a missing provider as a 400 instead of running', async () => {
    resolveProviderAndModel.mockResolvedValue({ provider: null, selectedModel: null });
    assertProvider.mockImplementation(() => { throw new ServerError('No AI provider available to write the brief', { status: 400, code: 'PROVIDER_UNAVAILABLE' }); });
    const res = await request(makeApp()).post('/api/code-animation/brief').send({ seedIdea: 'a lantern' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PROVIDER_UNAVAILABLE');
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });
});

describe('POST /api/code-animation/prompt', () => {
  it('builds the art direction from the universe and its linked mood board', async () => {
    const res = await request(makeApp()).post('/api/code-animation/prompt').send({
      ...brief,
      referenceImages: [{ filename: 'abc12345-hero.png', label: 'hero.png', note: 'the silhouette' }],
      audio: { filename: 'abc12345-theme.mp3', label: 'theme.mp3', durationSeconds: 30, notes: '120 BPM' },
    });
    expect(res.status).toBe(200);
    expect(getBoard).toHaveBeenCalledWith('board-1');
    expect(res.body.moodBoardId).toBe('board-1');
    expect(res.body.prompt).toContain('The art style comes from the universe "Example Universe"');
    expect(res.body.prompt).toContain('ink wash, muted indigo');
    expect(res.body.prompt).toContain('note: long shadows');
    expect(res.body.prompt).toContain('"theme.mp3" (30.0s long)');
    expect(res.body.frame).toEqual({ width: 1920, height: 1080, fps: 30, durationSeconds: 20 });
    // Uploads first, then the universe's style image, then the board's pin —
    // and only served URLs reach the client.
    expect(res.body.attachments).toEqual([
      { label: 'hero.png', origin: 'upload', url: '/api/uploads/abc12345-hero.png' },
      { label: 'Night markets', origin: 'universe', url: '/data/image-refs/style-ref.png' },
      { label: 'harbor glow', origin: 'mood-board', url: '/data/images/pin.png' },
      { label: 'canon sheet', origin: 'mood-board', url: '/data/image-refs/sheet.png' },
    ]);
    expect(res.body.audioUrl).toBe('/api/uploads/abc12345-theme.mp3');
    // The coding prompt is art direction — the universe's bible and cast are
    // the brief writer's material and stay out of it.
    expect(res.body.prompt).not.toContain('Mira');
    expect(res.body.prompt).not.toContain('A drowned city keeps its lamps lit');
    expect(JSON.stringify(res.body)).not.toContain(PATHS.data);
  });

  it('rigs the brief\'s character bible into the coding prompt', async () => {
    const res = await request(makeApp()).post('/api/code-animation/prompt').send({
      ...brief,
      cast: 'Wick — a palm-sized paper lantern whose wire handle droops when sad.',
    });
    expect(res.status).toBe(200);
    expect(res.body.prompt).toContain('CHARACTERS — the design bible');
    expect(res.body.prompt).toContain('Wick — a palm-sized paper lantern whose wire handle droops when sad.');
  });

  it('skips the board when the user explicitly picks none', async () => {
    const res = await request(makeApp()).post('/api/code-animation/prompt').send({ ...brief, moodBoardId: '' });
    expect(res.status).toBe(200);
    expect(getBoard).not.toHaveBeenCalled();
    expect(res.body.moodBoardId).toBeNull();
    expect(res.body.prompt).not.toContain('Mood board:');
  });

  it('renders a chosen film style grammar, persists it on the job input, and rejects an unknown id', async () => {
    const app = makeApp();
    const plain = await request(app).post('/api/code-animation/prompt').send(brief);
    expect(plain.body.prompt).not.toContain('STYLE GRAMMAR');
    const res = await request(app).post('/api/code-animation/prompt').send({ ...brief, styleGrammarId: 'blueprint-draft' });
    expect(res.status).toBe(200);
    expect(res.body.prompt.match(/STYLE GRAMMAR:/g)).toHaveLength(1);
    // '' / null mean "None", identical to omitting it.
    expect((await request(app).post('/api/code-animation/prompt').send({ ...brief, styleGrammarId: '' })).body.prompt).toBe(plain.body.prompt);
    const unknown = await request(app).post('/api/code-animation/prompt').send({ ...brief, styleGrammarId: 'no-such-style' });
    expect(unknown.status).toBe(400);
    expect((await request(app).post('/api/code-animation/prompt').send({ ...brief, styleGrammarId: 'Not Kebab' })).status).toBe(400);

    getProviderById.mockResolvedValue({ id: 'api-1', type: 'api', enabled: true, servicePlan: 'local' });
    runPromptThroughProvider.mockResolvedValue({ text: '```html\n<!DOCTYPE html><html></html>\n```', provider: { id: 'api-1' } });
    const started = await request(app).post('/api/code-animation/generate').send({ ...brief, styleGrammarId: 'blueprint-draft', providerId: 'api-1' });
    expect(started.status).toBe(202);
    expect(started.body.input.styleGrammarId).toBe('blueprint-draft');
    expect(codeAnimationRecords.get(started.body.id).input.styleGrammarId).toBe('blueprint-draft');
    expect(runPromptThroughProvider.mock.calls[0][0].prompt).toContain('Film style grammar: Blueprint draft');
    await vi.waitFor(() => expectChangeEmitted(started.body.id, 'completed'));
  });

  it('rejects a missing brief, a stray upload, and an unknown universe', async () => {
    const app = makeApp();
    expect((await request(app).post('/api/code-animation/prompt').send({ concept: '' })).status).toBe(400);
    const stray = await request(app).post('/api/code-animation/prompt').send({ ...brief, referenceImages: [{ filename: 'missing.png' }] });
    expect(stray.status).toBe(400);
    expect(stray.body.code).toBe('REFERENCE_NOT_FOUND');
    const traversal = await request(app).post('/api/code-animation/prompt').send({ ...brief, audio: { filename: '../secret.mp3' } });
    expect(traversal.status).toBe(400);
    getUniverse.mockRejectedValueOnce(Object.assign(new Error('Universe not found'), { code: 'NOT_FOUND' }));
    expect((await request(app).post('/api/code-animation/prompt').send(brief)).status).toBe(404);
  });

  it('creates an animation with a music-library track and gets the resolved music URL and duration', async () => {
    getTrack.mockResolvedValueOnce({
      id: 'track-1',
      title: 'Neon Drift',
      audioFilename: 'track-active.mp3',
      durationSec: 45,
      waveSketch: null,
    });
    const res = await request(makeApp()).post('/api/code-animation/prompt').send({
      ...brief,
      audio: { source: 'track', trackId: 'track-1' },
    });
    expect(res.status).toBe(200);
    expect(res.body.audioUrl).toBe('/data/music/track-active.mp3');
    expect(res.body.prompt).toContain('"Neon Drift" (45.0s long)');
    expect(res.body.prompt).not.toContain('Drawn waveform timing cues');
  });

  it('appends timing cues when the track has a waveSketch, but not for a plain diffusion track', async () => {
    const sketch = {
      version: 1,
      title: 'Glass Tide',
      durationSec: 2,
      shapes: { glass: [0, 0.8, 1, 0.3, 0, -0.5, -1, -0.2] },
      voices: [{ name: 'lead', shape: 'glass', notes: [{ t: 0, d: 1, pitch: 'A4' }, { t: 1, d: 1, pitch: 'E5' }] }],
      contour: [0.1, 0.8, 0.4],
    };
    getTrack.mockResolvedValueOnce({
      id: 'track-wave',
      title: 'Glass Tide',
      audioFilename: 'wavesketch-active.wav',
      durationSec: 2,
      waveSketch: sketch,
    });
    const res = await request(makeApp()).post('/api/code-animation/prompt').send({
      ...brief,
      audio: { source: 'track', trackId: 'track-wave' },
    });
    expect(res.status).toBe(200);
    expect(res.body.audioUrl).toBe('/data/music/wavesketch-active.wav');
    expect(res.body.prompt).toContain('Drawn waveform timing cues:');
    expect(res.body.prompt).toContain('- Section/onset times:');
    expect(res.body.prompt).toContain('- Strongest onsets:');
    expect(res.body.prompt).toContain('- Loudness contour:');
  });

  it('returns 400 AUDIO_NOT_FOUND for unknown, deleted, or missing audio file track', async () => {
    const app = makeApp();
    getTrack.mockResolvedValueOnce(null);
    const unknown = await request(app).post('/api/code-animation/prompt').send({
      ...brief,
      audio: { source: 'track', trackId: 'track-missing' },
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('AUDIO_NOT_FOUND');

    getTrack.mockResolvedValueOnce({ id: 'track-deleted', deletedAt: '2026-01-01T00:00:00Z', audioFilename: 'track-active.mp3' });
    const deleted = await request(app).post('/api/code-animation/prompt').send({
      ...brief,
      audio: { source: 'track', trackId: 'track-deleted' },
    });
    expect(deleted.status).toBe(400);
    expect(deleted.body.code).toBe('AUDIO_NOT_FOUND');

    getTrack.mockResolvedValueOnce({ id: 'track-no-file', audioFilename: 'ghost-file.mp3' });
    const missingFile = await request(app).post('/api/code-animation/prompt').send({
      ...brief,
      audio: { source: 'track', trackId: 'track-no-file' },
    });
    expect(missingFile.status).toBe(400);
    expect(missingFile.body.code).toBe('AUDIO_NOT_FOUND');
  });
});

describe('POST /api/code-animation/generate', () => {
  const pollUntilSettled = async (app, id) => {
    let job;
    await vi.waitFor(async () => {
      job = (await request(app).get(`/api/code-animation/generate/${id}`)).body;
      expect(job.status).not.toBe('running');
      expectChangeEmitted(id, job.status);
    });
    return job;
  };

  it('runs the prompt on an API provider with the references attached and returns the HTML', async () => {
    getProviderById.mockResolvedValue({ id: 'api-1', type: 'api', enabled: true, servicePlan: 'local' });
    runPromptThroughProvider.mockResolvedValue({
      runId: 'run-1',
      text: 'Here:\n```html\n<!DOCTYPE html><html><body><canvas></canvas></body></html>\n```',
      provider: { id: 'api-1' },
      model: 'example-model',
    });
    const app = makeApp();
    const res = await request(app).post('/api/code-animation/generate').send({ ...brief, providerId: 'api-1' });
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('running');
    const job = await pollUntilSettled(app, res.body.id);
    expect(job).toMatchObject({ status: 'completed', providerId: 'api-1', model: 'example-model', runId: 'run-1' });
    expect(job.html).toBe('<!DOCTYPE html><html><body><canvas></canvas></body></html>');
    expect(emitCodeAnimationChanged.mock.results.map(({ value }) => value)).toEqual([
      { id: job.id, status: 'running', html: undefined },
      { id: job.id, status: 'completed', html: job.html },
    ]);
    const call = runPromptThroughProvider.mock.calls[0][0];
    expect(call.source).toBe('code-animation-generation');
    expect(call.cwd).toBe(PATHS.data);
    expect(call.screenshots).toEqual([join(PATHS.imageRefs, 'style-ref.png'), join(PATHS.images, 'pin.png'), join(PATHS.imageRefs, 'sheet.png')]);
    expect(call.prompt).toContain('attached to this request');
    await vi.waitFor(() => expect(captureCodeAnimationPoster).toHaveBeenCalledWith(job.id));
  });

  it('forks a finished animation: its HTML rides the prompt and the new job records what it extends', async () => {
    const baseId = '00000000-0000-4000-8000-000000000004';
    const baseHtml = '<!DOCTYPE html><html><body><script>const DURATION = 20;</script></body></html>';
    codeAnimationRecords.set(baseId, { id: baseId, status: 'completed', title: 'Lantern', frame: { durationSeconds: 20 } });
    codeAnimationHtml.set(baseId, baseHtml);
    getProviderById.mockResolvedValue({ id: 'api-1', type: 'api', enabled: true, servicePlan: 'local' });
    runPromptThroughProvider.mockResolvedValue({ text: '```html\n<!DOCTYPE html><html></html>\n```', provider: { id: 'api-1' } });
    const app = makeApp();
    const extend = { ...brief, providerId: 'api-1', baseJobId: baseId, format: { durationSeconds: 120 } };
    const res = await request(app).post('/api/code-animation/generate').send(extend);
    expect(res.status).toBe(202);
    expect(res.body.base).toEqual({ jobId: baseId, title: 'Lantern', durationSeconds: 20 });
    expect(res.body.prompt).toContain('BASE ANIMATION');
    expect(res.body.prompt).toContain(baseHtml);
    expect(res.body.prompt).toMatch(/finished 20s cut[\s\S]*120s version/);
    await pollUntilSettled(app, res.body.id);
    expect(runPromptThroughProvider.mock.calls[0][0].prompt).toContain(baseHtml);
    expect(codeAnimationRecords.get(res.body.id).input.baseJobId).toBe(baseId);

    // Unfinished, unknown, and oversized bases are refused before any run.
    runPromptThroughProvider.mockClear();
    const { providerId: _provider, ...forPrompt } = extend;
    codeAnimationRecords.set(baseId, { ...codeAnimationRecords.get(baseId), status: 'running' });
    expect((await request(app).post('/api/code-animation/prompt').send(forPrompt)).body.code).toBe('CODE_ANIMATION_BASE_NOT_COMPLETED');
    codeAnimationRecords.set(baseId, { ...codeAnimationRecords.get(baseId), status: 'completed' });
    codeAnimationHtml.set(baseId, 'x'.repeat(400_001));
    const large = await request(app).post('/api/code-animation/prompt').send(forPrompt);
    expect(large.body.code).toBe('CODE_ANIMATION_BASE_TOO_LARGE');
    expect(large.body.error).toMatch(/400,001 characters.*up to 400,000/);
    expect((await request(app).post('/api/code-animation/prompt').send({ ...forPrompt, baseJobId: '00000000-0000-4000-8000-000000000099' })).body.code).toBe('CODE_ANIMATION_BASE_NOT_FOUND');
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('attaches the references for a vision-capable CLI provider instead of only naming their paths', async () => {
    getProviderById.mockResolvedValue({ id: 'cli-claude', type: 'cli', command: 'claude', enabled: true });
    runPromptThroughProvider.mockResolvedValue({ text: '```html\n<!DOCTYPE html><html></html>\n```', provider: { id: 'cli-claude', type: 'cli', command: 'claude' } });
    const app = makeApp();
    const res = await request(app).post('/api/code-animation/generate').send({ ...brief, providerId: 'cli-claude' });
    expect(res.status).toBe(202);
    await pollUntilSettled(app, res.body.id);
    const call = runPromptThroughProvider.mock.calls[0][0];
    expect(call.screenshots).toEqual([join(PATHS.imageRefs, 'style-ref.png'), join(PATHS.images, 'pin.png'), join(PATHS.imageRefs, 'sheet.png')]);
    expect(call.prompt).toContain(join(PATHS.images, 'pin.png'));
  });

  it('fails the job when the response holds no HTML document', async () => {
    getProviderById.mockResolvedValue({ id: 'cli-1', type: 'cli', enabled: true });
    runPromptThroughProvider.mockResolvedValue({ text: 'I wrote the file to disk.', provider: { id: 'cli-1' } });
    const app = makeApp();
    const res = await request(app).post('/api/code-animation/generate').send({ ...brief, providerId: 'cli-1' });
    const call = runPromptThroughProvider.mock.calls[0][0];
    expect(call.screenshots).toEqual([]);
    // The agent reads references from disk; the client gets the copy form.
    expect(call.prompt).toContain(join(PATHS.images, 'pin.png'));
    expect(res.body.prompt).not.toContain(PATHS.data);
    const job = await pollUntilSettled(app, res.body.id);
    expect(job.status).toBe('failed');
    expect(job.error).toMatch(/did not contain an HTML document/);
    expect(emitCodeAnimationChanged.mock.results.map(({ value }) => value)).toEqual([
      { id: job.id, status: 'running', html: undefined },
      { id: job.id, status: 'failed', html: undefined },
    ]);
  });

  it('refuses a disabled provider before starting a job', async () => {
    getProviderById.mockResolvedValue({ id: 'api-1', type: 'api', enabled: false });
    const res = await request(makeApp()).post('/api/code-animation/generate').send({ ...brief, providerId: 'api-1' });
    expect(res.status).toBe(400);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('404s an unknown job', async () => {
    expect((await request(makeApp()).get('/api/code-animation/generate/nope')).status).toBe(404);
  });

  it('tracks active runs in renderActivity + maintenance admission and releases permits on completion and failure', async () => {
    getProviderById.mockResolvedValue({ id: 'api-1', type: 'api', enabled: true, servicePlan: 'local' });
    let finishRun;
    runPromptThroughProvider.mockImplementationOnce(() => new Promise((resolve) => { finishRun = resolve; }));
    const app = makeApp();
    const started = await request(app).post('/api/code-animation/generate').send({ ...brief, providerId: 'api-1' });
    const id = started.body.id;

    expect(listActiveRenders()).toContainEqual(expect.objectContaining({
      kind: 'code-animation-fast',
      noun: 'Code Animation generation',
      to: `/code-animation/${id}`,
    }));
    expect(summarizeSystemActivity({ renders: listActiveRenders() }).idle).toBe(false);
    const update = maintenance.deferredUpdate.request();
    expect(maintenance.deferredUpdate.acquire(update.id)).toBe(false);
    const blockedDelete = await request(app).delete(`/api/code-animation/jobs/${id}`);
    expect(blockedDelete.status).toBe(409);
    expect(blockedDelete.body.code).toBe('CODE_ANIMATION_RUNNING');

    finishRun({ text: '```html\n<!DOCTYPE html><html></html>\n```', provider: { id: 'api-1' } });
    await pollUntilSettled(app, id);
    expect(listActiveRenders().filter((render) => render.kind === 'code-animation-fast')).toEqual([]);
    expect(summarizeSystemActivity({ renders: listActiveRenders() }).idle).toBe(true);
    const acquired = maintenance.deferredUpdate.acquire(update.id);
    expect(acquired, `still admitted: ${maintenance.operations().map((op) => op.kind)}`).toBe(true);
    const heldStart = await request(app).post('/api/code-animation/generate').send({ ...brief, providerId: 'api-1' });
    expect(heldStart.status).toBe(503);
    expect(heldStart.body.code).toBe('MAINTENANCE_HELD');
    maintenance.deferredUpdate.finish(update.id, false);

    // Failed run also releases its renderActivity slot.
    let failRun;
    runPromptThroughProvider.mockImplementationOnce(() => new Promise((_, reject) => { failRun = reject; }));
    const startedFail = await request(app).post('/api/code-animation/generate').send({ ...brief, providerId: 'api-1' });
    expect(listActiveRenders()).toContainEqual(expect.objectContaining({ kind: 'code-animation-fast', to: `/code-animation/${startedFail.body.id}` }));
    failRun(new Error('provider crashed'));
    const failedJob = await pollUntilSettled(app, startedFail.body.id);
    expect(failedJob.status).toBe('failed');
    expect(listActiveRenders().filter((render) => render.kind === 'code-animation-fast')).toEqual([]);
  });

  it.each([
    ['completes', (run) => run.resolve({ text: '```html\n<!DOCTYPE html><html></html>\n```', provider: { id: 'api-1' } })],
    ['fails', (run) => run.reject(new Error('provider crashed'))],
  ])('announces a run that %s only after its maintenance permit is released', async (_outcome, settle) => {
    getProviderById.mockResolvedValue({ id: 'api-1', type: 'api', enabled: true, servicePlan: 'local' });
    const run = Promise.withResolvers();
    runPromptThroughProvider.mockImplementationOnce(() => run.promise);
    // Stall the permit's journal write, as a loaded disk does.
    const finishing = Promise.withResolvers();
    const unstall = Promise.withResolvers();
    const admit = maintenance.admit;
    const spy = vi.spyOn(maintenance, 'admit').mockImplementationOnce((...args) => {
      const permit = admit(...args);
      return { ...permit, finish: async () => { finishing.resolve(); await unstall.promise; return permit.finish(); } };
    });
    const app = makeApp();
    const { body: { id } } = await request(app).post('/api/code-animation/generate').send({ ...brief, providerId: 'api-1' });
    spy.mockRestore();

    settle(run);
    await finishing.promise;
    // Only the start has been announced; the outcome waits for the release.
    expect(emitCodeAnimationChanged).toHaveBeenCalledTimes(1);
    unstall.resolve();
    await pollUntilSettled(app, id);
    expect(maintenance.operations()).not.toContainEqual(expect.objectContaining({ resource: id }));
  });

  it('cancels before run creation, enforces beforeExecute abort, and stops any late-created runId', async () => {
    getProviderById.mockResolvedValue({ id: 'api-1', type: 'api', enabled: true, servicePlan: 'local' });
    let capturedHooks;
    runPromptThroughProvider.mockImplementationOnce((options) => {
      capturedHooks = options;
      return new Promise(() => {});
    });
    const app = makeApp();
    const started = await request(app).post('/api/code-animation/generate').send({ ...brief, providerId: 'api-1' });
    const id = started.body.id;

    const canceled = await request(app).post(`/api/code-animation/generate/${id}/cancel`);
    expect(canceled.status).toBe(200);
    expect(canceled.body).toMatchObject({ id, status: 'canceled', error: null });
    expect(stopRun).not.toHaveBeenCalled();
    expect(listActiveRenders().filter((render) => render.kind === 'code-animation-fast')).toEqual([]);
    expect(emitCodeAnimationChanged.mock.results.map(({ value }) => value)).toEqual([
      { id, status: 'running', html: undefined },
      { id, status: 'canceled', html: undefined },
    ]);

    // If promptRunner crosses into execution or creates a runId late, both hooks enforce cancellation.
    expect(() => capturedHooks.beforeExecute()).toThrow(/Generation canceled/);
    capturedHooks.onRunCreated('late-run-1');
    expect(stopRun).toHaveBeenCalledWith('late-run-1');
    expect(saveCodeAnimationHtml).not.toHaveBeenCalled();

    const deleted = await request(app).delete(`/api/code-animation/jobs/${id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ id, deleted: true });
  });

  it('cancels mid-run via stopRun, ignores already-settled runs, discards late completion, and supports idempotent cancel', async () => {
    getProviderById.mockResolvedValue({ id: 'api-1', type: 'api', enabled: true, servicePlan: 'local' });
    let resolveLate;
    runPromptThroughProvider.mockImplementationOnce((options) => {
      options.onRunCreated('run-settled');
      options.onRunSettled('run-settled');
      options.onRunCreated('run-active');
      return new Promise((resolve) => { resolveLate = resolve; });
    });
    const app = makeApp();
    const started = await request(app).post('/api/code-animation/generate').send({ ...brief, providerId: 'api-1' });
    const id = started.body.id;

    const canceled = await request(app).post(`/api/code-animation/generate/${id}/cancel`);
    expect(canceled.status).toBe(200);
    expect(canceled.body).toMatchObject({ id, status: 'canceled', error: null });
    expect(stopRun).toHaveBeenCalledTimes(1);
    expect(stopRun).toHaveBeenCalledWith('run-active');
    expect(listActiveRenders().filter((render) => render.kind === 'code-animation-fast')).toEqual([]);

    // Late provider resolution after cancel must never overwrite the canceled job or write HTML.
    resolveLate({
      runId: 'run-active',
      text: '```html\n<!DOCTYPE html><html><body>late</body></html>\n```',
      provider: { id: 'api-1' },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(saveCodeAnimationHtml).not.toHaveBeenCalled();
    expect(captureCodeAnimationPoster).not.toHaveBeenCalled();
    expect(codeAnimationHtml.has(id)).toBe(false);
    expect((await request(app).get(`/api/code-animation/generate/${id}`)).body.status).toBe('canceled');

    // Idempotent repeat cancel returns 200; deleting the canceled job succeeds.
    expect((await request(app).post(`/api/code-animation/generate/${id}/cancel`)).status).toBe(200);
    expect((await request(app).delete(`/api/code-animation/jobs/${id}`)).status).toBe(200);
  });

  it('rejects cancel for invalid ids, missing jobs, finished jobs, and in-flight commits', async () => {
    const app = makeApp();
    expect((await request(app).post('/api/code-animation/generate/not-a-uuid/cancel')).status).toBe(400);
    expect((await request(app).post('/api/code-animation/generate/00000000-0000-4000-8000-000000000099/cancel')).status).toBe(404);

    const finishedId = '00000000-0000-4000-8000-000000000088';
    codeAnimationRecords.set(finishedId, { id: finishedId, status: 'completed' });
    const finishedCancel = await request(app).post(`/api/code-animation/generate/${finishedId}/cancel`);
    expect(finishedCancel.status).toBe(409);
    expect(finishedCancel.body.code).toBe('CODE_ANIMATION_NOT_RUNNING');

    getProviderById.mockResolvedValue({ id: 'api-1', type: 'api', enabled: true, servicePlan: 'local' });
    runPromptThroughProvider.mockResolvedValue({ text: '```html\n<!DOCTYPE html><html></html>\n```', provider: { id: 'api-1' } });
    let finishHtmlWrite;
    saveCodeAnimationHtml.mockImplementationOnce(() => new Promise((resolve) => { finishHtmlWrite = resolve; }));
    const started = await request(app).post('/api/code-animation/generate').send({ ...brief, providerId: 'api-1' });
    await vi.waitFor(() => expect(finishHtmlWrite).toBeTypeOf('function'));
    const committing = await request(app).post(`/api/code-animation/generate/${started.body.id}/cancel`);
    expect(committing.status).toBe(409);
    expect(committing.body.code).toBe('CODE_ANIMATION_COMMITTING');
    finishHtmlWrite();
    await pollUntilSettled(app, started.body.id);
  });
});

// A real (tiny) Media History video through real ffmpeg: a red second then a
// blue second, so the measured rhythm has exactly one cut at 1s.
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
describe.skipIf(!hasFfmpeg)('reference video', () => {
  beforeAll(() => {
    mkdirSync(PATHS.videos, { recursive: true });
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=320x180:d=1:r=24', '-f', 'lavfi', '-i', 'color=blue:s=320x180:d=1:r=24',
      '-filter_complex', '[0][1]concat=n=2:v=1', '-pix_fmt', 'yuv420p', join(PATHS.videos, 'reference-take.mp4')]);
  });

  it('samples a Media History video into stills and a measured cut rhythm for the prompt', async () => {
    const app = makeApp();
    const res = await request(app).post('/api/code-animation/prompt')
      .send({ ...brief, referenceVideo: { filename: 'reference-take.mp4', label: 'Kakigori short', note: 'the finish' } });
    expect(res.status).toBe(200);
    expect(res.body.prompt).toContain('REFERENCE VIDEO — "Kakigori short"');
    expect(res.body.prompt).toContain('2 shots in 2.0s');
    expect(res.body.prompt).toContain('cuts at 1.0s');
    expect(res.body.prompt).toContain('What to take from it: the finish');
    const fromVideo = res.body.attachments.filter((item) => item.origin === 'reference-video');
    expect(fromVideo).toHaveLength(3);
    for (const item of fromVideo) expect(existsSync(join(PATHS.videoThumbnails, decodeURIComponent(item.url.split('/').pop())))).toBe(true);
    // The stills take the first reference slots; the brief still fits 8 in all.
    expect(res.body.attachments[0].origin).toBe('reference-video');
    expect(res.body.attachments.length).toBeLessThanOrEqual(8);
  });

  it('refuses an unknown video and a brief whose images leave no room for its stills', async () => {
    const app = makeApp();
    const missing = await request(app).post('/api/code-animation/prompt').send({ ...brief, referenceVideo: { filename: 'nope.mp4' } });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('REFERENCE_NOT_FOUND');
    const crowded = await request(app).post('/api/code-animation/prompt').send({ ...brief,
      referenceImages: Array.from({ length: 6 }, () => ({ filename: 'abc12345-hero.png' })),
      referenceVideo: { filename: 'reference-take.mp4' } });
    expect(crowded.status).toBe(400);
    expect(crowded.body.code).toBe('REFERENCE_LIMIT');
  });
});
