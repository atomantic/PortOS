/** HTTP workflows through the real film engine; only storage and native processes are doubled. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { expectHostDetailsHidden } from '../test/helpers/hostControlTestHarness.js';
import { createFakeBlender, exampleManifest } from '../services/musicVideo/blender/__blenderFixture.js';

function ROOT() { return lazyTempDataRoot('code-film-route-'); }
const state = vi.hoisted(() => ({ projects: new Map(), history: [], blender: null, ffmpeg: [], beforeFfmpeg: null }));
vi.mock('../lib/paths.js', async load => makePathsProxy(await load(), { dataRoot: ROOT }));
vi.mock('../services/codeAnimation/projectStore.js', () => ({
  listFilmProjectIds: vi.fn(async () => [...state.projects.values()].filter(({ kind }) => kind === 'film').map((film) => film.id)),
  getProjectRecord: vi.fn(async id => structuredClone(state.projects.get(id) || null)),
  createProjectRecord: vi.fn(async (id, data) => { const project = { id, ...data }; state.projects.set(id, project); return structuredClone(project); }),
  mutateFilmProject: vi.fn(async (id, change) => {
    const current = state.projects.get(id);
    if (!current || current.kind !== 'film') throw Object.assign(new Error('Film not found'), { status: 404 });
    const project = { ...current, ...await change(structuredClone(current)) };
    state.projects.set(id, project); return structuredClone(project);
  }),
}));
vi.mock('../services/codeAnimation/events.js', () => ({
  emitCodeAnimationChanged: vi.fn(),
  emitCodeAnimationFilm: vi.fn(),
}));
vi.mock('../services/musicVideo/catalogLinks.js', () => ({ queueProjectCatalogLinkSync: vi.fn() }));
vi.mock('../services/sharing/recordEvents.js', () => ({ emitRecordUpdated: vi.fn(), emitRecordDeleted: vi.fn(), autoSubscribeRecordToAllPeers: vi.fn(async () => {}) }));
vi.mock('../services/videoGen/history.js', () => ({
  mutateVideoHistory: vi.fn(async change => { state.history = change(state.history); }), readHistorySnapshot: vi.fn(async () => state.history),
}));
vi.mock('../services/catalogDB/facets.js', () => ({ exportSliceForRef: vi.fn(async () => ({ ingredients: [] })) }));
vi.mock('../services/codeAnimation/execution.js', () => ({
  getCodeAnimationExecution: (...args) => state.blender.getCodeAnimationExecution(...args),
  resolveBlenderTool: (...args) => state.blender.resolveBlenderTool(...args),
}));
vi.mock('../lib/ffmpeg.js', async load => ({
  ...await load(), findFfmpeg: vi.fn(async () => '/opt/example/ffmpeg'), bt709TagFilter: vi.fn(async () => null),
  runFfmpegProcess: vi.fn(async ({ args }) => { state.ffmpeg.push(args); await state.beforeFfmpeg?.(); writeFileSync(args.at(-1), 'video'); return { ok: true }; }),
  generateThumbnail: vi.fn(async (_path, id) => `${id}.jpg`),
}));
vi.mock('../lib/audioAnalysis.js', () => ({ analyzeAudioFile: vi.fn(async () => ({
  durationSec: 6.01, bpm: 120, beats: [0, 0.5, 1], downbeats: [0], sections: [],
  features: { envelopes: { fps: 10, rms: [0.1, 0.8], low: [0.2], mid: [0.3], high: [0.4] } },
})) }));
vi.mock('../services/tracks/index.js', () => ({ getTrack: vi.fn(async () => ({ id: 'track', audioFilename: 'example.wav' })) }));
vi.mock('../services/promptRunner.js', () => ({ runPromptThroughProvider: vi.fn(() => { throw new Error('No provider is allowed'); }) }));
vi.mock('../services/auth.js', async load => ({ ...await load(), isAuthEnabled: vi.fn(async () => false), verifyRequestSession: vi.fn(async () => false) }));

import routes from './codeAnimationFilms.js';
import musicVideoBlenderRoutes from './musicVideoBlender.js';
import { getTrack } from '../services/tracks/index.js';
import { getProjectRecord, mutateFilmProject } from '../services/codeAnimation/projectStore.js';
import { authGate, hostControlRouteGate } from '../services/authGate.js';
import { listBlenderJobs, __resetBlenderJobsForTests } from '../services/film/jobs.js';
import { runPromptThroughProvider } from '../services/promptRunner.js';
import { analyzeAudioFile } from '../lib/audioAnalysis.js';
import { generateThumbnail } from '../lib/ffmpeg.js';
import { BLENDER_NEEDS_TRUSTED_LOCAL } from '../services/film/state.js';
import { resumeInterruptedFilmBatches } from '../services/film/bootResume.js';

const appFor = (address = '127.0.0.1') => {
  const app = express();
  app.use((req, _res, next) => { Object.defineProperty(req.socket, 'remoteAddress', { value: address }); next(); });
  app.use(authGate, hostControlRouteGate, express.json());
  app.use('/api/code-animation/films', routes);
  app.use('/api/music-video', musicVideoBlenderRoutes); app.use(errorMiddleware);
  return app;
};
const app = appFor();
let id;
const base = () => `/api/code-animation/films/${id}`;
const api = suffix => `${base()}/blender${suffix || ''}`;
const post = (path, body = {}) => request(app).post(path).send(body);
const owner = () => ({ kind: 'code-animation', id });
const settled = jobs => vi.waitFor(() => {
  const ended = listBlenderJobs(owner()).filter(job => jobs.some(expected => expected.id === job.id));
  expect(ended.map(job => [job.status, job.error ?? null])).toEqual(jobs.map(() => ['done', null]));
}, { timeout: 20000, interval: 20 });

beforeEach(() => {
  __resetBlenderJobsForTests(); vi.clearAllMocks();
  // The real Music Video file store captures its root at import time. Keep that
  // root stable across cases so later writes cannot recreate a removed old root.
  for (const entry of readdirSync(ROOT())) rmSync(join(ROOT(), entry), { recursive: true, force: true });
  state.projects.clear(); state.history = []; state.ffmpeg = []; state.beforeFfmpeg = null;
  state.blender = createFakeBlender(); state.blender.control.manifest = exampleManifest();
});
afterAll(() => { __resetBlenderJobsForTests(); cleanupTempDataRoots(); });
async function create() {
  const result = await post('/api/code-animation/films', { title: 'Silent film', timeline: { durationSec: 6, fps: 24 } });
  expect(result.status).toBe(201); id = result.body.id;
  return result.body;
}
async function scaffoldAndSync() {
  expect((await post(api('/workspace'), { template: 'starter' })).status).toBe(201);
  for (const shot of state.blender.control.manifest.shots) {
    expect((await request(app).put(api('/file')).send({ path: `shots/${shot.id}.py`, content: '# authored shot' })).status).toBe(200);
  }
  const response = await post(api('/sync'));
  expect(response.status).toBe(202); await settled([response.body.job]);
}

it('resumes the batches a restart interrupted, past a film that cannot be read, and clears what cannot be resumed', async () => {
  await create();
  const unreadable = id;
  await create();
  await scaffoldAndSync();
  // As a restart leaves it: no jobs in memory, the batches on disk. A later sync removed shot s099 from the film.
  __resetBlenderJobsForTests();
  const pending = join(ROOT(), 'code-animation', 'films', id, 'renders', 'pending.json');
  mkdirSync(join(pending, '..'), { recursive: true });
  writeFileSync(pending, JSON.stringify([
    { quality: 'preview', shotIds: ['s010', 's099', 's020'], attempt: 1 }, { quality: 'final', shotIds: ['s010'], attempt: 2 },
  ]));
  const read = getProjectRecord.getMockImplementation();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  getProjectRecord.mockImplementation(async (projectId) => {
    if (projectId === unreadable) throw new Error('Fixture row unreadable');
    return read(projectId);
  });
  try {
    await resumeInterruptedFilmBatches();
    expect(errors.mock.calls).toEqual([[expect.stringContaining(`${unreadable} was skipped: Fixture row unreadable`)]]);
    const jobs = (await request(app).get(api())).body.jobs;
    expect(jobs.map((job) => [job.shotId, job.quality])).toEqual([['s010', 'preview'], ['s020', 'preview']]);
    await settled(jobs);
    await vi.waitFor(() => expect(existsSync(pending)).toBe(false));
  } finally {
    getProjectRecord.mockImplementation(read);
    errors.mockRestore();
  }
});

it('keeps imported source inert through edits, promotion and Music Video cloning', async () => {
  await create();
  expect((await post(api('/workspace'), { template: 'starter' })).status).toBe(201);
  const sourceFile = join(ROOT(), 'code-animation', 'films', id, 'src', 'film.py');
  writeFileSync(sourceFile, "raise RuntimeError('imported source must stay inert')\n");
  await mutateFilmProject(id, current => ({ film: { ...current.film, importedCodeInert: true } }));
  state.blender.getCodeAnimationExecution = vi.fn(state.blender.getCodeAnimationExecution);
  expect((await request(app).get(api())).body.importedCodeInert).toBe(true);
  expect((await post(api('/sync'))).body.code).toBe('FILM_IMPORTED_SOURCE_INERT');
  expect((await post(api('/render'), { quality: 'still' })).body.code).toBe('FILM_IMPORTED_SOURCE_INERT');
  expect((await post(api('/shots/s010/open'))).body.code).toBe('FILM_IMPORTED_SOURCE_INERT');
  expect((await post(api('/cut'), { quality: 'preview' })).body.code).toBe('FILM_IMPORTED_SOURCE_INERT');
  expect((await post(api('/shots/s010/motion-references/mr-a/strip'))).body.code).toBe('FILM_IMPORTED_SOURCE_INERT');
  expect(state.blender.getCodeAnimationExecution).not.toHaveBeenCalled();
  expect(state.ffmpeg).toEqual([]);
  expect((await request(app).put(api('/settings')).send({ previewSamples: 12 })).status).toBe(200);
  expect((await request(app).get(api())).body.importedCodeInert).toBe(true);
  expect(state.blender.control.jobs).toEqual([]);

  mkdirSync(join(ROOT(), 'music'), { recursive: true });
  writeFileSync(join(ROOT(), 'music', 'example.wav'), 'fictional audio');
  const promoted = await post(`${base()}/promote`, { trackId: 'track' });
  expect(promoted.status, JSON.stringify(promoted.body)).toBe(201);
  expect(promoted.body.project.blender.importedCodeInert).toBe(true);
  const musicApi = `/api/music-video/${promoted.body.project.id}/blender`;
  expect((await request(app).get(musicApi)).body.importedCodeInert).toBe(true);
  expect((await post(`${musicApi}/sync`)).body.code).toBe('FILM_IMPORTED_SOURCE_INERT');
  expect((await post(`${musicApi}/cut`, { quality: 'preview' })).body.code).toBe('FILM_IMPORTED_SOURCE_INERT');
  expect(state.ffmpeg).toEqual([]);
  const { cloneProject } = await import('../services/musicVideo/projects/projectFilmActions.js');
  const clone = await cloneProject(promoted.body.project.id);
  expect(clone.blender.importedCodeInert).toBe(true);
  expect((await post(`/api/music-video/${clone.id}/blender/render`, { quality: 'still' })).body.code).toBe('FILM_IMPORTED_SOURCE_INERT');
  expect((await post(`${musicApi}/shots/s010/motion-references/mr-a/strip`)).body.code).toBe('FILM_IMPORTED_SOURCE_INERT');
  expect(state.blender.getCodeAnimationExecution).not.toHaveBeenCalled();
  const trustRoute = `/api/music-video/${clone.id}/blender/trust-imported-source`;
  expect((await post(trustRoute, {})).status).toBe(400);
  expect((await request(appFor('192.0.2.10')).post(trustRoute).send({ acknowledgeLocalExecution: true })).status).toBe(403);
  const trust = await post(trustRoute, { acknowledgeLocalExecution: true });
  expect(trust.status).toBe(200); expect(trust.body.importedCodeInert).toBeUndefined();
  expect((await request(app).get(musicApi)).body.importedCodeInert).toBe(true);
  expect(state.ffmpeg).toEqual([]);
  expect(state.blender.control.jobs).toEqual([]);
});

it('creates without work, syncs a silent film, renders stills and cuts, and accepts complete finals in Media History', async () => {
  expect(await create()).toMatchObject({ kind: 'film', film: { timeline: { durationSec: 6 }, audio: { filename: null } } });
  expect(listBlenderJobs(owner())).toEqual([]); expect(state.blender.control.jobs).toEqual([]);
  expect(analyzeAudioFile).not.toHaveBeenCalled();
  expect((await request(app).get(api())).body.workspace.exists).toBe(false);
  await scaffoldAndSync();
  const song = JSON.parse(readFileSync(join(ROOT(), 'code-animation', 'films', id, 'song.json')));
  expect(song).toMatchObject({ durationSec: 6, audio: { master: null }, analysis: { beats: [] } });
  const still = await post(api('/render'), { quality: 'still', shotIds: ['s010'] }); await settled(still.body.jobs);
  const previews = await post(api('/render'), { quality: 'preview' }); await settled(previews.body.jobs);
  const cut = await post(api('/cut'), { quality: 'preview' }); await settled([cut.body.job]);
  expect(state.ffmpeg.at(-1)).toContain('-an');
  expect((await post(api('/cut'), { quality: 'final' })).status).toBe(409);
  const finals = await post(api('/render'), { quality: 'final' }); await settled(finals.body.jobs);
  const final = await post(api('/cut'), { quality: 'final' }); expect(final.status, JSON.stringify(final.body)).toBe(202); await settled([final.body.job]);
  const accepted = (await request(app).get(api())).body.acceptedOutput;
  expect(accepted).toMatchObject({ kind: 'film', format: { durationSeconds: 6, fps: 24 } });
  expect(state.history).toEqual([expect.objectContaining({ id: accepted.videoId, filename: accepted.filename })]);
  expect(existsSync(join(ROOT(), 'videos', accepted.filename))).toBe(true);
  expect(runPromptThroughProvider).not.toHaveBeenCalled();
});

describe('one shot in Media History', () => {
  const publish = shotId => post(`${base()}/shots/${shotId}/publish`);
  const renderShot = async (quality, shotId) => settled((await post(api('/render'), { quality, shotIds: [shotId] })).body.jobs);
  const savedVideos = () => (existsSync(join(ROOT(), 'videos')) ? readdirSync(join(ROOT(), 'videos')) : []);

  it('saves the current final of one shot while the other shots have none, once for each render', async () => {
    await create(); await scaffoldAndSync(); await renderShot('final', 's020');
    const [first, again] = await Promise.all([publish('s020'), publish('s020')]);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ filename: `${first.body.id}.mp4`, thumbnail: `${first.body.id}.jpg`, prompt: 'Silent film · Verse',
      fps: 24, numFrames: 48, durationSec: 2, codeAnimation: { projectId: id, kind: 'shot', shotId: 's020', finishedAt: expect.any(String) } });
    expect(again.body).toEqual(first.body);
    expect((await publish('s020')).body.id).toBe(first.body.id);
    expect(state.history).toEqual([first.body]);
    expect(savedVideos()).toEqual([first.body.filename]);

    expect((await request(app).put(api('/file')).send({ path: 'shots/s020.py', content: '# another take' })).status).toBe(200);
    await settled([(await post(api('/sync'))).body.job]); await renderShot('final', 's020');
    const rendered = await publish('s020');
    expect(rendered.body.codeAnimation.finishedAt).not.toBe(first.body.codeAnimation.finishedAt);
    expect(state.history.map(row => row.id)).toEqual([rendered.body.id, first.body.id]);
    expect(savedVideos()).toHaveLength(2);
    // A shot is not a version of the film.
    expect((await request(app).get(`${base()}/video-history`)).body).toEqual([]);
  });

  it('refuses a shot without a current final and says why', async () => {
    await create(); await scaffoldAndSync(); await renderShot('preview', 's010'); await renderShot('final', 's020');
    expect((await request(app).put(api('/file')).send({ path: 'shots/s020.py', content: '# changed' })).status).toBe(200);
    for (const [shotId, reason] of [['s010', 'Shot s010 has no final render.'], ['s020', 'Shot s020 changed since its final render.'], ['s030', 'Shot s030 has no final render.']]) {
      const refused = await publish(shotId);
      expect([refused.status, refused.body.code]).toEqual([409, 'FILM_SHOT_FINAL_NEEDED']);
      expect(refused.body.error).toContain(reason);
    }
    expect((await publish('s099')).status).toBe(404);
    expect(state.history).toEqual([]);
    expect(savedVideos()).toEqual([]);
  });

  it('leaves no file and no row when the thumbnail fails or the shot changes during the copy', async () => {
    await create(); await scaffoldAndSync(); await renderShot('final', 's020');
    generateThumbnail.mockResolvedValueOnce(null);
    expect((await publish('s020')).status).toBe(500);
    generateThumbnail.mockImplementationOnce(async (_path, videoId) => {
      expect((await request(app).put(api('/file')).send({ path: 'shots/s020.py', content: '# changed' })).status).toBe(200);
      return `${videoId}.jpg`;
    });
    expect((await publish('s020')).body.code).toBe('FILM_SHOT_FINAL_NEEDED');
    expect(state.history).toEqual([]);
    expect(savedVideos()).toEqual([]);
  });
});

it('deletes the selected film source and keeps other authored files', async () => {
  await create();
  const file = api('/file');
  const selected = 'shots/remove.py';
  const kept = 'shots/keep.py';
  const fileAt = path => `${file}?${new URLSearchParams({ path })}`;
  expect((await request(app).put(file).send({ path: selected, content: '# remove' })).status).toBe(200);
  expect((await request(app).put(file).send({ path: kept, content: '# keep' })).status).toBe(200);

  expect((await request(app).delete(fileAt(selected))).status).toBe(200);
  expect((await request(app).get(fileAt(selected))).status).toBe(404);
  const remaining = await request(app).get(fileAt(kept));
  expect(remaining.status).toBe(200);
  expect(remaining.body).toEqual({ path: kept, content: '# keep' });
  expect((await request(app).delete(fileAt(selected))).status).toBe(404);
});

it('explicitly analyzes attached library audio, requires its last frame, and joins a cut with sound', async () => {
  await create(); mkdirSync(join(ROOT(), 'music'), { recursive: true }); writeFileSync(join(ROOT(), 'music', 'example.wav'), 'audio');
  expect((await post(`${base()}/audio`, { source: 'track', trackId: 'track' })).status).toBe(200);
  expect(analyzeAudioFile).toHaveBeenCalledTimes(1);
  const song = JSON.parse(readFileSync(join(ROOT(), 'code-animation', 'films', id, 'song.json')));
  expect(song.analysis).toMatchObject({ beats: [0, 0.5, 1], features: { envelopes: { rms: [0.1, 0.8] } } });
  state.blender.control.manifest.shots.at(-1).end = 145 / 24;
  await scaffoldAndSync();
  expect((await request(app).get(api())).body.manifest.problems).toEqual([]);
  const cut = await post(api('/cut'), { quality: 'preview' }); await settled([cut.body.job]);
  expect(state.ffmpeg.at(-1)).toContain(join(ROOT(), 'music', 'example.wav'));
  expect(state.ffmpeg.at(-1)).not.toContain('-an');
  state.blender.control.manifest.shots.at(-1).end = 5;
  const sync = await post(api('/sync')); await settled([sync.body.job]);
  expect((await request(app).get(api())).body.manifest.problems.length).toBeGreaterThan(0);
  expect((await post(api('/cut'), { quality: 'final' })).status).toBe(409);
  expect(runPromptThroughProvider).not.toHaveBeenCalled();
});

it.each([['a 2-second lead-in', 2], ['no lead-in', 0]])('starts the soundtrack on song time 0 of a preview cut and a final with %s', async (_name, leadSec) => {
  await create(); mkdirSync(join(ROOT(), 'music'), { recursive: true }); writeFileSync(join(ROOT(), 'music', 'example.wav'), 'audio');
  expect((await post(`${base()}/audio`, { source: 'track', trackId: 'track' })).status).toBe(200);
  const { shots } = state.blender.control.manifest;
  shots.at(-1).end = 145 / 24;
  if (leadSec) shots.unshift({ ...shots[0], id: 's005', label: 'Lead-in', start: -leadSec, end: 0, deps: ['film.py', 'shots/s005.py'] });
  await scaffoldAndSync();
  for (const quality of ['preview', 'final']) {
    const renders = await post(api('/render'), { quality }); await settled(renders.body.jobs);
    const cut = await post(api('/cut'), { quality });
    expect(cut.status, JSON.stringify(cut.body)).toBe(202); await settled([cut.body.job]);
    const sound = state.ffmpeg.at(-1)[state.ffmpeg.at(-1).indexOf('-filter_complex') + 1];
    // The whole song from its start, behind the silent lead-in when there is one.
    expect(sound).toMatch(/atrim=start=0:end=6\.04/);
    expect(sound.match(/adelay=(\d+)/)?.[1]).toBe(leadSec ? '2000' : undefined);
  }
});

it('keeps the workspace path on this machine from another device', async () => {
  await create();
  const { device, operator } = await expectHostDetailsHidden(['/api/code-animation/films', routes], `/${id}/blender`, new RegExp(basename(ROOT())));
  expect(device.workspace.dir).toBe(`data/code-animation/films/${id}`);
  expect(operator.workspace.path).toBe(join(ROOT(), 'code-animation', 'films', id));
});

it('preserves host-control refusal and the same contained-Blender explanation', async () => {
  await create();
  for (const [suffix, body] of [['/workspace', {}], ['/sync', {}], ['/render', { quality: 'still' }], ['/cut', { quality: 'preview' }]]) {
    const remote = await request(appFor('192.0.2.10')).post(api(suffix)).send(body);
    expect([remote.status, remote.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
  }
  expect(state.blender.control.jobs).toEqual([]);
  const remoteTrust = await request(appFor('192.0.2.10')).post(`${base()}/trust-imported-source`).send({ acknowledgeLocalExecution: true });
  expect([remoteTrust.status, remoteTrust.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
  const remoteShot = await request(appFor('192.0.2.10')).post(`${base()}/shots/s010/publish`).send({});
  expect([remoteShot.status, remoteShot.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
  const remoteBundle = await request(appFor('192.0.2.10')).get(`${base()}/bundle-stream`);
  expect([remoteBundle.status, remoteBundle.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
  state.blender.control.executionMode = 'contained';
  for (const [suffix, body] of [['/sync', {}], ['/render', { quality: 'still' }]]) {
    const response = await post(api(suffix), body);
    expect(response.status).toBe(409); expect(response.body.error).toContain(BLENDER_NEEDS_TRUSTED_LOCAL);
  }
});


it('keeps the saved soundtrack unchanged when song context cannot be written', async () => {
  await create(); await scaffoldAndSync();
  const songPath = join(ROOT(), 'code-animation', 'films', id, 'song.json');
  const original = structuredClone(state.projects.get(id));
  unlinkSync(songPath); symlinkSync(join(ROOT(), 'elsewhere.json'), songPath);
  mkdirSync(join(ROOT(), 'music'), { recursive: true }); writeFileSync(join(ROOT(), 'music', 'example.wav'), 'audio');
  const response = await post(`${base()}/audio`, { source: 'track', trackId: 'track' });
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(state.projects.get(id)).toEqual(original);
  expect(existsSync(join(ROOT(), 'elsewhere.json'))).toBe(false);
});

it('accepts a final whose film was renamed during assembly', async () => {
  await create(); await scaffoldAndSync();
  const finals = await post(api('/render'), { quality: 'final' }); await settled(finals.body.jobs);
  mkdirSync(join(ROOT(), 'music'), { recursive: true }); writeFileSync(join(ROOT(), 'music', 'example.wav'), 'audio');
  expect((await post(`${base()}/audio`, { source: 'track', trackId: 'track' })).status).toBe(200);
  state.blender.control.manifest.shots.at(-1).end = 145 / 24;
  const sync = await post(api('/sync')); await settled([sync.body.job]);
  const again = await post(api('/render'), { quality: 'final' }); await settled(again.body.jobs);
  state.beforeFfmpeg = async () => {
    state.beforeFfmpeg = null;
    expect((await request(app).patch(base()).send({ title: 'Renamed film' })).status).toBe(200);
  };
  const cut = await post(api('/cut'), { quality: 'final' }); await settled([cut.body.job]);
  expect(state.projects.get(id)).toMatchObject({ title: 'Renamed film', acceptedOutput: { kind: 'film' } });
  expect(state.history).toHaveLength(1);
});

it('refuses to accept a final whose soundtrack changed during assembly', async () => {
  await create(); await scaffoldAndSync();
  const finals = await post(api('/render'), { quality: 'final' }); await settled(finals.body.jobs);
  const first = await post(api('/cut'), { quality: 'final' }); await settled([first.body.job]);
  const accepted = structuredClone(state.projects.get(id).acceptedOutput);
  mkdirSync(join(ROOT(), 'music'), { recursive: true }); writeFileSync(join(ROOT(), 'music', 'example.wav'), 'audio');
  state.beforeFfmpeg = async () => {
    state.beforeFfmpeg = null;
    expect((await post(`${base()}/audio`, { source: 'track', trackId: 'track' })).status).toBe(200);
  };
  const final = await post(api('/cut'), { quality: 'final' });
  expect(final.status).toBe(202);
  await vi.waitFor(() => expect(listBlenderJobs(owner()).find(job => job.id === final.body.job.id)?.status).toBe('error'));
  expect(state.projects.get(id).acceptedOutput).toEqual(accepted);
  expect(state.history).toHaveLength(1);
});


it('refreshes silent song context with timeline edits and refuses an unwritable context without saving', async () => {
  await create(); await scaffoldAndSync();
  const songPath = join(ROOT(), 'code-animation', 'films', id, 'song.json');
  const changed = await request(app).patch(base()).send({ timeline: { durationSec: 12, fps: 30 } });
  expect(changed.status).toBe(200);
  expect(JSON.parse(readFileSync(songPath))).toMatchObject({ durationSec: 12, fps: 30, audio: { master: null } });
  const original = structuredClone(state.projects.get(id));
  unlinkSync(songPath); symlinkSync(join(ROOT(), 'elsewhere.json'), songPath);
  const refused = await request(app).patch(base()).send({ timeline: { durationSec: 15, fps: 24 } });
  expect(refused.status).toBe(400);
  expect(state.projects.get(id)).toEqual(original);
});

it('preserves the original DB commit error when song.json rollback fails', async () => {
  await create(); await scaffoldAndSync();
  const original = structuredClone(state.projects.get(id));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    mutateFilmProject.mockImplementationOnce(async (filmId, change) => {
      await change(structuredClone(state.projects.get(filmId)));
      getProjectRecord.mockRejectedValueOnce(new Error('DB unreachable during rollback'));
      throw Object.assign(new Error('DB commit failed'), { status: 503 });
    });
    const response = await request(app).patch(base()).send({ timeline: { durationSec: 15, fps: 24 } });
    expect(response.status).toBe(503);
    expect(response.body.error).toBe('DB commit failed');
    expect(state.projects.get(id)).toEqual(original);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('song.json rollback failed: DB unreachable during rollback'));
  } finally {
    errorSpy.mockRestore();
  }
});

// Catches cross-store promotion reusing source timing/output or sharing mutable source files.
it('promotes twice with independent sources/options, unsynced song timing and no new work, while the source still renders', async () => {
  await create(); await scaffoldAndSync();
  mkdirSync(join(ROOT(), 'music'), { recursive: true }); writeFileSync(join(ROOT(), 'music', 'example.wav'), 'audio');
  getTrack.mockResolvedValue({ id: 'track', audioFilename: 'example.wav', durationSec: 9 });
  const sourceDir = join(ROOT(), 'code-animation', 'films', id);
  mkdirSync(join(sourceDir, 'renders', 'cuts'), { recursive: true });
  writeFileSync(join(sourceDir, 'renders', 'cuts', 'preview-source.mp4'), 'source output');
  const manifestPath = join(sourceDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath));
  manifest.options = [{ key: 'color', type: 'text', default: 'blue', label: 'Color' }];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  expect((await request(app).put(api('/settings')).send({ options: { color: 'red' } })).status).toBe(200);
  expect((await request(app).put(api('/shots/s010/note')).send({ text: 'Source note' })).status).toBe(200);
  const original = structuredClone(state.projects.get(id));
  const songBefore = readFileSync(join(sourceDir, 'song.json'), 'utf8');
  const jobsBefore = [...state.blender.control.jobs];
  const first = await post(`${base()}/promote`, { trackId: 'track', name: 'Song version' });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  expect(first.body).toMatchObject({ needsAnalysis: true, needsSync: true, coverageDurationSec: 9,
    project: { name: 'Song version', trackId: 'track', composition: { mode: 'blender' }, audioAnalysis: null, scenes: [],
      sourceFilm: { kind: 'code-animation', projectId: id }, blender: { syncedAt: null, notes: {}, sceneMap: {}, settings: { options: { color: 'red' } } } } });
  expect(first.body.coverageProblems.join(' ')).toContain('after 6 s');
  const second = await post(`${base()}/promote`, { uploadedAudioFilename: 'example.wav' });
  expect(second.status, JSON.stringify(second.body)).toBe(201);
  expect(second.body.project.id).not.toBe(first.body.project.id);
  expect(second.body.project).toMatchObject({ name: original.title, uploadedAudioFilename: 'example.wav', audioAnalysis: null });
  expect(second.body.coverageProblems.join(' ')).toContain('Analyze the song');
  const targetDir = join(ROOT(), 'music-video', first.body.project.id, 'blender');
  const secondDir = join(ROOT(), 'music-video', second.body.project.id, 'blender');
  expect(existsSync(join(targetDir, 'renders'))).toBe(false);
  expect(readFileSync(join(targetDir, 'src', 'film.py'), 'utf8')).toBe(readFileSync(join(sourceDir, 'src', 'film.py'), 'utf8'));
  expect(JSON.parse(readFileSync(join(targetDir, 'manifest.json')))).toEqual({ ...manifest, syncedAt: null });
  expect(JSON.parse(readFileSync(join(targetDir, 'song.json')))).toMatchObject({ projectId: first.body.project.id, durationSec: 0 });
  const targetApi = `/api/music-video/${first.body.project.id}/blender`;
  const targetState = (await request(app).get(targetApi)).body;
  expect(targetState).toMatchObject({ manifest: { syncedAt: null }, jobs: [], cuts: [], renders: {}, notes: {} });
  expect(targetState.manifest.problems.join(' ')).toContain('has not been synced');
  expect((await post(`${targetApi}/render`, { quality: 'still' })).body.code).toBe('MUSIC_VIDEO_BLENDER_NOT_SYNCED');
  expect(state.blender.control.jobs).toEqual(jobsBefore);
  expect(analyzeAudioFile).not.toHaveBeenCalled(); expect(runPromptThroughProvider).not.toHaveBeenCalled();
  writeFileSync(join(targetDir, 'src', 'film.py'), 'import bpy\n# target edit\n');
  expect(readFileSync(join(secondDir, 'src', 'film.py'), 'utf8')).not.toBe('import bpy\n# target edit\n');
  expect(state.projects.get(id)).toEqual({ ...original, promotedTo: second.body.project.id });
  expect(readFileSync(join(sourceDir, 'song.json'), 'utf8')).toBe(songBefore);
  expect(JSON.parse(readFileSync(manifestPath))).toEqual(manifest);
  // After analysis the normal sync replaces the copied inventory and maps the new Board.
  const { setProjectAnalysis } = await import('../services/musicVideo/projects/projects.js');
  await setProjectAnalysis(first.body.project.id, { durationSec: 6, bpm: 120, beats: [], downbeats: [], sections: [] });
  const synced = await post(`${targetApi}/sync`);
  expect(synced.status).toBe(202);
  await vi.waitFor(() => expect(listBlenderJobs({ kind: 'music-video', id: first.body.project.id }).find(job => job.id === synced.body.job.id)?.status).toBe('done'));
  const current = (await request(app).get(targetApi)).body;
  expect(current.manifest.syncedAt).toBeTruthy();
  expect(current.manifest.shots.every(shot => shot.sceneId)).toBe(true);
  const rendered = await post(api('/render'), { quality: 'still', shotIds: ['s010'] });
  expect(rendered.status).toBe(202); await settled(rendered.body.jobs);
});

it('removes an incomplete promotion when source lineage cannot be saved', async () => {
  await create(); await scaffoldAndSync();
  mkdirSync(join(ROOT(), 'music'), { recursive: true }); writeFileSync(join(ROOT(), 'music', 'example.wav'), 'audio');
  const original = structuredClone(state.projects.get(id));
  mutateFilmProject.mockRejectedValueOnce(new Error('Synthetic lineage write failure'));
  const response = await post(`${base()}/promote`, { uploadedAudioFilename: 'example.wav' });
  expect(response.status).toBe(500);
  const { listProjects } = await import('../services/musicVideo/projects/projects.js');
  expect(await listProjects()).toEqual([]);
  const targets = readdirSync(join(ROOT(), 'music-video'));
  expect(targets.every(target => !existsSync(join(ROOT(), 'music-video', target, 'blender')))).toBe(true);
  expect(state.projects.get(id)).toEqual(original);
});

it('refuses invalid, missing-audio and unauthorized promotions without changing the source', async () => {
  await create(); await scaffoldAndSync();
  const original = structuredClone(state.projects.get(id));
  for (const input of [{}, { trackId: 'track', uploadedAudioFilename: 'example.wav' }, { uploadedAudioFilename: '../example.wav' }]) {
    expect((await post(`${base()}/promote`, input)).status).toBe(400);
  }
  expect((await post(`${base()}/promote`, { trackId: 'track' })).body.code).toBe('AUDIO_MISSING');
  getTrack.mockResolvedValueOnce(null);
  expect((await post(`${base()}/promote`, { trackId: 'missing' })).status).toBe(404);
  const remote = await request(appFor('192.0.2.10')).post(`${base()}/promote`).send({ trackId: 'track' });
  expect([remote.status, remote.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
  expect(state.projects.get(id)).toEqual(original);
});

it('names every missing video of a project bundle with the shot that refers to it', async () => {
  await create();
  const reference = (file) => ({ id: `mr-${file}`, filename: `${file}.mp4`, inSec: 0, outSec: 1, speed: 1, note: '' });
  await mutateFilmProject(id, ({ film }) => ({ film: { ...film, motionReferences: { s010: [reference('walk')], s020: [reference('run'), reference('walk')] } } }));
  const response = await request(app).get(`${base()}/bundle-stream`);
  expect(response.status).toBe(500);
  expect(response.body.error).toContain(
    '2 media files of this project are missing: walk.mp4 (motion reference of shot s010, motion reference of shot s020); run.mp4 (motion reference of shot s020).');
});
