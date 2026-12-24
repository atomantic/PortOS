/**
 * Fully-autonomous Music Video (one prompt → lyrics → Suno song → video),
 * through the real router and the real file-backed project store. Only the
 * stage providers (LLM, mood board, Suno, track store, analysis, production)
 * are doubles. Pins what no unit test above can: request validation at the
 * door, that the run checkpoint survives the real store's read/write path, the
 * checkpoint → approve round trip over HTTP, and that the run never leaves
 * this install (peer-sync wire and clone).
 *
 * The route answers 202 while the workflow keeps running in the background, so
 * every test settles it (`settle`) instead of polling on a wall clock, and
 * `afterEach` owns whatever a test left running: it cancels the live runs,
 * releases any held stage and settles before the shared doubles are cleared.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots, sweepStrayTempRoots, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-autonomous-route-test-');
// Record hydration reads catalog and mood-board rows lazily; answer them as absent.
vi.mock('../lib/db.js', async (load) => (await import('../lib/mockPathsDataRoot.js')).mockEmptyDatabase(await load()));
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/instances.js', () => mockNoPeers());
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
// Preparing a visual guide may call a provider. Keep that authoring boundary
// inert; persisted review readiness and the HTTP approval transitions are real.
vi.mock('../services/musicVideo/production/productionReviewService.js', async load => ({
  ...await load(), prepareProductionReview: vi.fn(async () => {}),
}));
const direction = vi.hoisted(() => ({ type: 'cli' }));
const activeProvider = vi.hoisted(() => ({ current: { id: 'example-api', type: 'api' } }));
const selectableProviders = vi.hoisted(() => ({ list: [] }));
vi.mock('../services/provider/providers.js', async (load) => ({
  ...await load(),
  listSelectableProviders: async () => selectableProviders.list,
}));
vi.mock('../services/promptRunner.js', async (load) => ({
  ...await load(),
  resolveProviderAndModel: async ({ providerId, model } = {}) => ({
    provider: providerId === 'direction'
      ? { id: 'direction', name: 'Codex CLI', type: direction.type, command: 'codex' }
      : providerId === 'tui-active'
        ? { id: 'tui-active', name: 'Example TUI', type: 'tui', command: 'example-tui' }
        : providerId
          ? { id: providerId, type: 'api' }
          : activeProvider.current,
    selectedModel: model || 'example-default',
  }),
}));
const auth = vi.hoisted(() => ({ authenticated: true }));
vi.mock('../services/auth.js', () => ({
  isAuthEnabled: async () => true,
  verifyRequestSessionIdentity: async req => auth.authenticated ? { kind: 'session', sessionId: 'fixture-session', label: req.headers.authorization ? 'agent' : null } : null,
  verifyPassword: async password => password === 'synthetic-operator-password',
}));

const { PATHS } = await import('../lib/paths.js');
const { pcmToWavBuffer } = await import('../lib/chiptuneRender.js');
const { findFfmpeg, probeVideoDuration } = await import('../lib/ffmpeg.js');
const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const filmActions = await import('../services/musicVideo/projects/projectFilmActions.js');
const service = await import('../services/musicVideo/autonomous/autonomousService.js');
const tracks = await import('../services/tracks/index.js');
const { attachAudioAsRender } = await import('../services/trackAudioAttach.js');
const { analyzeProjectSong } = await import('../services/musicVideo/projects/projectAudio.js');
const { generateLocalSong } = await import('../services/musicVideo/autonomous/autonomousLocalSong.js');
const ffmpeg = await findFfmpeg();
const { assertReviewerEligible } = await import('../services/musicVideo/production/productionService.js');
const { stripMusicVideoLocalRenderPins } = await import('../lib/syncWire.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);

const BRIEF = {
  title: 'Neon Rain', musicalDescription: 'synthwave', sunoStyle: 'synthwave',
  concept: { prompt: 'a courier crosses a rainy city', style: 'neon noir' },
  moodBoard: { name: 'Neon Rain', description: 'wet streets', notes: ['teal'], stylePrompt: 'neon noir', negativePrompt: '' },
};
const startProduction = vi.fn(async (_id, { reviewer }) => {
  await assertReviewerEligible(reviewer);
  return { run: { id: 'mvpr-1' } };
});

const settle = (timeoutMs) => service.__testing.settleBackground(timeoutMs);
// Cutting and analyzing a real 80s master can outlast the stubbed-stage default on
// a loaded host. Stays below the test timeout so a stall still names its stage.
const REAL_FFMPEG_SETTLE_MS = 45_000;
const projectIds = [];
let heldStage = null;
const holdStage = () => {
  heldStage = Promise.withResolvers();
  return heldStage;
};
const begin = async (body) => {
  const res = await request(app).post('/api/music-video/autonomous').send(body);
  if (res.status === 202) projectIds.push(res.body.project.id);
  return res;
};

beforeAll(() => sweepStrayTempRoots('mv-autonomous-route-test-'));
afterAll(() => cleanupTempDataRoots());
afterEach(async () => {
  heldStage?.resolve();
  heldStage = null;
  // A run still live (or a failed assertion's leftovers) is canceled so nothing keeps advancing into the next test.
  await Promise.allSettled(projectIds.splice(0).map((id) => service.cancelAutonomousVideo(id)));
  await settle();
});
const stageDoubles = () => ({
  draftCreativeBrief: async () => ({ brief: BRIEF }),
  writeLyrics: async () => {
    await heldStage?.promise;
    return { lyrics: '[verse]\nrain on glass' };
  },
  createMoodBoard: async () => ({ id: 'board-1' }),
  generateSunoSong: async (_fields, opts) => {
    await opts.onSubmitted(['song-a']);
    return { songId: 'song-a', songIds: ['song-a'], filename: 'music-song-a.mp3' };
  },
  submitSunoSong: async (_fields, opts) => {
    await opts.onSubmitted(['song-a']);
    return ['song-a'];
  },
  createTrack: async () => ({ id: 'track-1' }),
  attachAudio: async () => ({}),
  probeDuration: async () => 120,
  // The real updateProject would validate the track link against the track store.
  updateProject: async (id, patch) => (patch.trackId ? projects.getProject(id) : projects.updateProject(id, patch)),
  analyzeSong: async () => ({}),
  startProduction,
});
beforeEach(() => {
  direction.type = 'cli';
  activeProvider.current = { id: 'example-api', type: 'api' };
  selectableProviders.list = [];
  startProduction.mockClear();
  service.__setAutonomousDepsForTests(stageDoubles());
});

async function writeFixtureAudio(filename, durationSec, gainAt) {
  const sampleRate = 12000;
  const samples = Float32Array.from({ length: Math.round(durationSec * sampleRate) }, (_, index) => {
    const sec = index / sampleRate;
    return gainAt(sec) * Math.sin(2 * Math.PI * 220 * sec);
  });
  await mkdir(PATHS.music, { recursive: true });
  await writeFile(join(PATHS.music, filename), pcmToWavBuffer(samples, { sampleRate }));
}

const realSongStages = () => ({
  ...stageDoubles(),
  createTrack: tracks.createTrack,
  attachAudio: attachAudioAsRender,
  updateProject: projects.updateProject,
  analyzeSong: analyzeProjectSong,
  probeDuration: (filename) => probeVideoDuration(join(PATHS.music, filename)),
  designCoverArt: async () => null,
});

const get = async (id) => (await request(app).get(`/api/music-video/${id}`)).body.autonomousRun;

async function seedSyntheticStoryboard(id) {
  await projects.setProjectAnalysis(id, { durationSec: 20, bpm: 120, beats: [0, 1], downbeats: [0],
    sections: [{ startSec: 0, endSec: 20, label: 'Chorus' }] });
  await projects.updateProject(id, { lyricCues: [{ id: 'line', text: 'Rain on glass', startSec: 1, endSec: 4,
    words: [{ w: 'Rain', conf: 'matched', startSec: 1, endSec: 2 }, { w: 'on', conf: 'matched', startSec: 2, endSec: 3 }, { w: 'glass', conf: 'matched', startSec: 3, endSec: 4 }] }] });
  const { scenes: [scene] } = await projects.addProjectScenes(id, [{ label: 'Chorus', startSec: 0, endSec: 20, prompt: 'Paper figure in the rain' }]);
  const { saveGeneratedDevArtifact } = await import('../services/musicVideo/devArtifactService.js');
  const { artifact } = await saveGeneratedDevArtifact(id, { kind: 'cast-sets', title: 'Synthetic visual guide', html: '<html><body>Paper figure, painted rain</body></html>' });
  const base = `/api/music-video/${id}/production-review`;
  const saved = await request(app).put(base).send({ cast: 'Paper figure', environments: 'Painted street',
    visualLanguage: 'Ink and cream', motionLanguage: 'Slow camera orbit', guideArtifactId: artifact.id,
    lyricsMode: 'vocal', timingStatus: 'verified', timingNotes: 'Synthetic fixture onsets checked.',
    storyboard: [{ sceneId: scene.sceneId, lyricCueIds: ['line'], action: 'Step into rain', staging: 'Wide street', camera: 'Orbit', transition: 'Fade' }],
  });
  expect(saved.status).toBe(200);
}

async function approveReview(id, stage) {
  const base = `/api/music-video/${id}/production-review`;
  const current = await request(app).get(base);
  const approved = await request(app).post(`${base}/approve`).send({ stage,
    basis: current.body.readiness.basis[stage], password: 'synthetic-operator-password' });
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
}


describe('POST /api/music-video/autonomous', () => {
  it('validates at the door: a blank prompt, an unknown tool and an unknown field are 400s', async () => {
    for (const body of [{ prompt: '   ' }, { prompt: 'p', tools: ['image:nope'] }, { prompt: 'p', surprise: true }, {}]) {
      const res = await request(app).post('/api/music-video/autonomous').send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it.each([14, 301, '40', null])('rejects target duration %j outside the numeric 15–300 range', async (targetDurationSec) => {
    expect((await begin({ prompt: 'p', targetDurationSec })).status).toBe(400);
  });

  it('rejects a length when reusing an unchanged existing song', async () => {
    expect((await begin({ prompt: 'p', targetDurationSec: 40, fromProjectId: 'mv-example' })).status).toBe(400);
  });

  it.skipIf(!ffmpeg)('uses the requested local duration for the master and the measured song timeline', async () => {
    const filename = 'synthetic-local-master.wav';
    const queueGeneration = vi.fn(async ({ trackId, durationSec }) => {
      await writeFixtureAudio(filename, durationSec, () => 0.2);
      await attachAudioAsRender(trackId, filename, { durationSec });
      return { jobId: 'synthetic-local-job' };
    });
    const draftCreativeBrief = vi.fn(async () => ({ brief: BRIEF }));
    service.__setAutonomousDepsForTests({
      ...realSongStages(),
      draftCreativeBrief,
      generateLocalSong: (args) => generateLocalSong(args, {
        getTrack: tracks.getTrack,
        listEngines: () => [{ id: 'fixture-engine', minDurationSec: 15, maxDurationSec: 120, autoDuration: true }],
        isEngineHealthy: () => true,
        queueGeneration,
        waitForJob: async () => ({ status: 'completed', result: { filename } }),
      }),
    });
    const res = await begin({ prompt: 'Compact instrumental', songSource: 'local', targetDurationSec: 40, instrumental: true });
    expect(res.status).toBe(202);
    await settle();
    const stored = await projects.getProject(res.body.project.id);
    expect(draftCreativeBrief).toHaveBeenCalledWith(expect.objectContaining({ targetDurationSec: 40 }));
    expect(queueGeneration).toHaveBeenCalledWith(expect.objectContaining({ durationSec: 40, durationMode: 'manual' }));
    expect((await get(stored.id)).brief.targetDurationSec).toBe(40);
    expect(stored.audioAnalysis).toMatchObject({ masterFilename: filename, durationSec: expect.closeTo(40, 1) });
  });

  it.skipIf(!ffmpeg)('preserves the full Suno take and analyzes a target-length master between section changes', async () => {
    const filename = 'synthetic-suno-master.wav';
    const songId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await writeFixtureAudio(filename, 80, (sec) => sec >= 20 && sec < 60 ? 0.5 : 0.05);
    service.__setAutonomousDepsForTests({
      ...realSongStages(),
      generateSunoSong: async (_fields, { onSubmitted }) => {
        await onSubmitted([songId]);
        return { songId, songIds: [songId], filename };
      },
    });
    const res = await begin({ prompt: 'Short excerpt', targetDurationSec: 40, instrumental: true });
    expect(res.status).toBe(202);
    await settle(REAL_FFMPEG_SETTLE_MS);
    const stored = await projects.getProject(res.body.project.id);
    expect((await get(stored.id)).output.sunoCut.window).toEqual({ startSec: expect.closeTo(20, 0), endSec: expect.closeTo(60, 0) });
    const track = await tracks.getTrack(stored.trackId);
    expect(track.renders).toEqual([
      expect.objectContaining({ audioFilename: filename, durationSec: 80 }),
      expect.objectContaining({ audioFilename: track.audioFilename, sunoSongId: songId }),
    ]);
    expect(track.audioFilename).not.toBe(filename);
    expect(stored.audioAnalysis).toMatchObject({ durationSec: expect.closeTo(40, 0), masterFilename: track.audioFilename });
  }, REAL_FFMPEG_SETTLE_MS + 15_000);

  it('names the stage still in flight when settling times out', async () => {
    const entered = Promise.withResolvers();
    const held = holdStage();
    service.__setAutonomousDepsForTests({
      ...stageDoubles(),
      writeLyrics: async () => {
        entered.resolve();
        await held.promise;
        return { lyrics: '[verse]\nrain on glass' };
      },
    });
    expect((await begin({ prompt: 'p' })).status).toBe(202);
    await entered.promise;
    await expect(service.__testing.settleBackground(5)).rejects.toThrow('did not settle within 5ms (in flight: lyrics)');
  });

  it('refuses a tool-capable reviewer before creating the project', async () => {
    const before = await projects.listProjects();
    const res = await begin({ prompt: 'p', providerId: 'direction', model: 'director' });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'PRODUCTION_REVIEWER_UNAVAILABLE', error: expect.stringMatching(/production reviewer.*Codex CLI.*not tool-free/i) });
    expect(await projects.listProjects()).toEqual(before);
  });

  it('auto-selects an eligible tool-free reviewer when the active provider is a TUI and no reviewer is pinned', async () => {
    activeProvider.current = { id: 'tui-active', name: 'Example TUI', type: 'tui', command: 'example-tui' };
    selectableProviders.list = [
      { id: 'tui-active', name: 'Example TUI', type: 'tui', enabled: true },
      { id: 'disabled-api', name: 'Disabled API', type: 'api', enabled: false, defaultModel: 'disabled-model' },
      { id: 'fallback-api', name: 'Fallback API', type: 'api', enabled: true, defaultModel: 'fallback-model' },
    ];
    const res = await begin({ prompt: 'p', tools: ['image:local'] });
    expect(res.status).toBe(202);
    expect(res.body.run.brief.llmStages.review).toEqual({ providerId: 'fallback-api', model: 'fallback-model' });
    await settle();
  });

  it('names the active TUI provider in 422 when no eligible tool-free reviewer exists', async () => {
    activeProvider.current = { id: 'tui-active', name: 'Example TUI', type: 'tui', command: 'example-tui' };
    selectableProviders.list = [
      { id: 'tui-active', name: 'Example TUI', type: 'tui', enabled: true },
    ];
    const before = await projects.listProjects();
    const res = await begin({ prompt: 'p', tools: ['image:local'] });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      code: 'PRODUCTION_REVIEWER_UNAVAILABLE',
      error: expect.stringMatching(/active provider "Example TUI" is not tool-free/i),
    });
    expect(await projects.listProjects()).toEqual(before);
  });

  it('refuses an explicit non-tool-free review pin even when a fallback provider exists', async () => {
    selectableProviders.list = [
      { id: 'fallback-api', name: 'Fallback API', type: 'api', enabled: true, defaultModel: 'fallback-model' },
    ];
    const before = await projects.listProjects();
    const res = await begin({ prompt: 'p', llmStages: { review: { providerId: 'tui-active' } } });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      code: 'PRODUCTION_REVIEWER_UNAVAILABLE',
      error: expect.stringMatching(/production reviewer "Example TUI" is not tool-free/i),
    });
    expect(await projects.listProjects()).toEqual(before);
  });

  it('replaces the reviewer on a run that failed at production without restarting the song', async () => {
    direction.type = 'api';
    const res = await begin({ prompt: 'p', providerId: 'direction', llmStages: { plan: { providerId: 'example-plan' } }, tools: ['image:local'] });
    expect(res.status).toBe(202);
    const { id } = res.body.project;
    const resume = (body) => request(app).post(`/api/music-video/${id}/autonomous/resume`).send(body);
    await settle();
    await seedSyntheticStoryboard(id);
    await approveReview(id, 'art');
    expect((await resume({})).status).toBe(200);
    await settle();
    await approveReview(id, 'storyboard');
    startProduction.mockImplementationOnce(async (_id, { reviewer }) => {
      direction.type = 'cli';
      await assertReviewerEligible(reviewer);
    });
    expect((await resume({})).status).toBe(200);
    await settle();

    const failed = await get(id);
    expect(failed).toMatchObject({ status: 'failed', stage: 'produce', errorCode: 'PRODUCTION_REVIEWER_UNAVAILABLE' });
    expect((await resume({ llmStages: { plan: { providerId: 'example-plan' } } })).status).toBe(400);
    expect((await resume({ llmStages: { review: { providerId: 'direction' } } })).status).toBe(422);
    expect(await get(id)).toEqual(failed);

    const review = { providerId: 'example-api', model: 'example-review-model' };
    expect((await resume({ llmStages: { review } })).status).toBe(200);
    await settle();
    const continued = await get(id);
    expect(continued).toMatchObject({ id: failed.id, status: 'running', stage: 'produce', brief: {
      llm: { providerId: 'direction' }, llmStages: { plan: { providerId: 'example-plan' }, review },
    }, stages: { song: failed.stages.song }, output: { trackId: failed.output.trackId, productionRunId: 'mvpr-1' } });
    expect(startProduction).toHaveBeenLastCalledWith(id, expect.objectContaining({ reviewer: review }));
  });

  it('persists the review pause and only hands off production after current approvals over HTTP', async () => {
    const review = { providerId: 'example-api', model: 'example-review-model' };
    const res = await begin({ prompt: 'a courier crosses a rainy city', tools: ['image:local'],
      providerId: 'direction', model: 'director', llmStages: { review } });
    expect(res.status).toBe(202);
    const id = res.body.project.id;
    expect(res.body.project).toMatchObject({ mode: 'autonomous', automation: { tools: ['image:local'] } });

    await settle();
    const run = await get(id);
    expect(run.output.productionRunId).toBeUndefined();
    expect(startProduction).not.toHaveBeenCalled();
    expect(run).toMatchObject({ status: 'needs-human', stage: 'produce', errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED', interrupted: false });
    expect(Object.values(run.stages).map((s) => s.status)).toEqual(['done', 'done', 'done', 'done', 'done', 'failed']);
    // Resume alone is not approval and cannot hand off production.
    expect((await request(app).post(`/api/music-video/${id}/autonomous/resume`).send({})).status).toBe(200);
    await settle();
    expect((await get(id)).status).toBe('needs-human');
    expect(startProduction).not.toHaveBeenCalled();
    await seedSyntheticStoryboard(id);
    await approveReview(id, 'art');
    expect((await request(app).post(`/api/music-video/${id}/autonomous/resume`).send({})).status).toBe(200);
    await settle();
    expect(await get(id)).toMatchObject({ status: 'needs-human', errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED',
      output: { mediumPlanCompile: { revision: 1, source: 'deterministic', blockers: [] } } });
    expect((await projects.getProject(id)).treatment).toMatchObject({ revision: 1, appliedRevision: 1 });
    expect(startProduction).not.toHaveBeenCalled();
    await approveReview(id, 'storyboard');
    expect((await request(app).post(`/api/music-video/${id}/autonomous/resume`).send({})).status).toBe(200);
    await settle();
    expect((await get(id))).toMatchObject({ status: 'running', stage: 'produce', output: { productionRunId: 'mvpr-1' } });
    expect(startProduction).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ reviewer: review }));
    const stored = await projects.getProject(id);
    expect(stored.autonomousRun.output).toMatchObject({ moodBoardId: 'board-1', trackId: 'track-1' });
    expect(stored.name).toBe('Neon Rain');
  });

  it('parks at a checkpoint and continues over HTTP, applying the director’s lyric edit', async () => {
    const res = await begin({ prompt: 'p', checkpoints: ['lyrics'] });
    const id = res.body.project.id;
    await settle();
    expect((await get(id)).status).toBe('awaiting-approval');
    expect(startProduction).not.toHaveBeenCalled();

    const bad = await request(app).post(`/api/music-video/${id}/autonomous/resume`).send({ lyrics: 5 });
    expect(bad.status).toBe(400);
    const ok = await request(app).post(`/api/music-video/${id}/autonomous/resume`).send({ lyrics: '[verse]\nedited' });
    expect(ok.status).toBe(200);
    await settle();
    expect((await get(id))).toMatchObject({ status: 'needs-human', errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED', output: { lyrics: '[verse]\nedited' } });
    expect(startProduction).not.toHaveBeenCalled();
  });

  it('accepts per-stage LLM pins, stores them on the run and the project brief, and parks on the reviewed lyrics', async () => {
    expect((await request(app).post('/api/music-video/autonomous').send({ prompt: 'p', llmStages: { mastering: { providerId: 'x' } } })).status).toBe(400);
    expect((await request(app).post('/api/music-video/autonomous').send({ prompt: 'p', llmStages: { plan: { model: 'no-provider' } } })).status).toBe(400);

    const reviewLyrics = vi.fn(async () => ({ lyrics: '[verse]\nrain against the glass', notes: 'Sharper verse.' }));
    service.__setAutonomousDepsForTests({ ...stageDoubles(), reviewLyrics });
    const llmStages = { lyricsReview: { providerId: 'example-review', model: 'example-large', effort: 'high' }, plan: { providerId: 'example-plan' } };
    const res = await begin({ prompt: 'p', checkpoints: ['lyrics'], llmStages });
    expect(res.status).toBe(202);
    const id = res.body.project.id;
    expect(res.body.project.automation.llmStages).toEqual({ ...llmStages, plan: { providerId: 'example-plan', model: null, effort: null } });
    await settle();

    const run = await get(id);
    expect(run).toMatchObject({ status: 'awaiting-approval', awaiting: 'lyrics', brief: { llmStages: { lyricsReview: llmStages.lyricsReview }, lyricsReview: false } });
    expect(run.output).toMatchObject({ lyricsDraft: '[verse]\nrain on glass', lyrics: '[verse]\nrain against the glass', lyricsReviewNotes: 'Sharper verse.' });
    expect(reviewLyrics).toHaveBeenCalledOnce();
    // The stored brief still carries the pins after the real store's read/write path.
    expect((await projects.getProject(id)).automation.llmStages.plan).toMatchObject({ providerId: 'example-plan' });
  });

  it('stores the Suno form options, and retakes the song over HTTP only at the song checkpoint', async () => {
    expect((await request(app).post('/api/music-video/autonomous').send({ prompt: 'p', suno: { model: 'latest' } })).status).toBe(400);
    const res = await begin({ prompt: 'p', checkpoints: ['lyrics', 'song'], suno: { excludeStyles: 'metal', vocalGender: 'female' } });
    const id = res.body.project.id;
    await settle();
    expect(await get(id)).toMatchObject({ status: 'awaiting-approval', awaiting: 'lyrics', brief: { suno: { excludeStyles: 'metal', vocalGender: 'female', model: null } } });
    const resume = (body) => request(app).post(`/api/music-video/${id}/autonomous/resume`).send(body);
    const early = await resume({ retakeSong: true });
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('NOT_AT_SONG_CHECKPOINT');
    expect((await get(id)).awaiting).toBe('lyrics');

    expect((await resume({ suno: { vocalGender: 'robot' } })).status).toBe(400);
    expect((await resume({ suno: { model: 'v6' } })).status).toBe(200);
    await settle();
    expect(await get(id)).toMatchObject({ status: 'awaiting-approval', awaiting: 'song', output: { sunoSongIds: ['song-a'] } });

    expect((await resume({ retakeSong: true, suno: { vocalGender: 'male' } })).status).toBe(200);
    await settle();
    expect(await get(id)).toMatchObject({
      // Parked on the fresh renders, before any download.
      status: 'awaiting-approval', awaiting: 'song', stage: 'song', stages: { song: { status: 'pending', step: 'pick-take' } },
      brief: { suno: { excludeStyles: 'metal', vocalGender: 'male', model: 'v6' } },
    });
    // Reject malformed IDs at the route boundary.
    expect((await resume({ sunoSongId: 'not-a-suno-id' })).status).toBe(400);
  });

  it.each(['failed', 'stopped'])('recovers a %s Suno stage with a manual take and waits before downloading', async (status) => {
    const songId = '11111111-1111-4111-8111-111111111111';
    const generateSunoSong = vi.fn()
      .mockImplementationOnce(async (_fields, { signal }) => {
        if (status === 'failed') throw new Error('Styles field timed out');
        await holdStage().promise;
        signal.throwIfAborted();
      })
      .mockResolvedValueOnce({ songId, songIds: [songId], filename: 'music-manual.m4a' });
    service.__setAutonomousDepsForTests({ ...stageDoubles(), generateSunoSong });
    const res = await begin({ prompt: 'p' });
    expect(res.status).toBe(202);
    const id = res.body.project.id;
    if (status === 'stopped') {
      // Brief, lyrics and mood-board stages run on the real project store first; vi.waitFor's
      // 1s default expires before the Suno stage starts on a loaded host.
      await vi.waitFor(() => expect(heldStage).toBeTruthy(), { timeout: 15_000 });
      expect((await request(app).post(`/api/music-video/${id}/autonomous/stop`).send({})).status).toBe(200);
      heldStage.resolve();
    }
    await settle();
    expect(await get(id)).toMatchObject({ status, stage: 'song' });

    const resume = (body) => request(app).post(`/api/music-video/${id}/autonomous/resume`).send(body);
    expect((await resume({ sunoSongId: songId })).status).toBe(200);
    await settle();
    expect(await get(id)).toMatchObject({
      status: 'awaiting-approval', awaiting: 'song', stage: 'song', error: null,
      stages: { song: { status: 'pending', step: 'pick-take' } },
      output: { sunoSongIds: [songId], songTakeApproved: false },
    });
    expect(generateSunoSong).toHaveBeenCalledTimes(1);

    expect((await resume({ sunoSongId: songId })).body.run.status).toBe('awaiting-approval');
    expect(generateSunoSong).toHaveBeenCalledTimes(1);
    expect((await resume({})).status).toBe(200);
    await settle();
    expect(generateSunoSong).toHaveBeenLastCalledWith(expect.any(Object), expect.objectContaining({ songIds: [songId], exportSongId: null }));
    expect(await get(id)).toMatchObject({ output: { trackId: 'track-1', songTakeApproved: true } });
  });

  it('requires a session for approval grants and audits an agent grant without storing legacy passwords', async () => {
    const res = await begin({ prompt: 'p', checkpoints: ['lyrics', 'song'] });
    const id = res.body.project.id;
    await settle();
    auth.authenticated = false;
    const denied = await request(app).post(`/api/music-video/${id}/autonomous/resume`).send({ autoApprove: ['art'], password: 'synthetic-operator-password' });
    expect(denied.status).toBe(401);
    expect((await get(id))).toMatchObject({ status: 'awaiting-approval', brief: { autoApprove: [] } });
    auth.authenticated = true;
    const granted = await request(app).post(`/api/music-video/${id}/autonomous/resume`).set('authorization', 'Bearer synthetic-agent')
      .send({ autoApprove: ['storyboard', 'art', 'art'], password: 'synthetic-operator-password' });
    expect(granted.status).toBe(200);
    await settle();
    const stored = await projects.getProject(id);
    expect(stored.autonomousRun.brief).toMatchObject({ autoApprove: ['art', 'storyboard'], autoApproveAuthorizedAt: expect.any(String),
      autoApproveAuthorizedBy: { kind: 'session', sessionId: 'fixture-session', label: 'agent' } });
    expect(JSON.stringify(stored)).not.toContain('synthetic-operator-password');
    expect(stored.autonomousRun).toMatchObject({ status: 'awaiting-approval', awaiting: 'song' });

    auth.authenticated = false;
    const cleared = await request(app).post(`/api/music-video/${id}/autonomous/resume`).send({ autoApprove: [] });
    auth.authenticated = true;
    expect(cleared.status).toBe(200);
    expect((await get(id)).brief).toMatchObject({ autoApprove: [], autoApproveAuthorizedAt: null, autoApproveAuthorizedBy: null });
  });

  it('cancels a live run, allows resuming it, and refuses to cancel again or resume an absent run', async () => {
    const res = await begin({ prompt: 'p', checkpoints: ['lyrics'] });
    const id = res.body.project.id;
    await settle();
    expect((await get(id)).status).toBe('awaiting-approval');
    expect((await request(app).post(`/api/music-video/${id}/autonomous/cancel`)).body.run.status).toBe('canceled');
    expect((await request(app).post(`/api/music-video/${id}/autonomous/cancel`)).status).toBe(409);
    const resumed = await request(app).post(`/api/music-video/${id}/autonomous/resume`).send({});
    expect(resumed.status).toBe(200);
    expect(resumed.body.run.status).toBe('running');
    await settle();

    const plain = await projects.createProject({ name: 'Hand made' });
    expect((await request(app).post(`/api/music-video/${plain.id}/autonomous/resume`)).status).toBe(404);
  });
});

describe('background workflow ownership', () => {
  it('a delayed stage is settled inside its own test, never into the next one', async () => {
    const held = holdStage();
    const res = await begin({ prompt: 'p' });
    const id = res.body.project.id;
    expect(res.status).toBe(202);

    let settled = false;
    const settling = settle().then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(startProduction).not.toHaveBeenCalled();

    held.resolve();
    await settling;
    expect(startProduction).not.toHaveBeenCalled();
    expect((await get(id))).toMatchObject({ status: 'needs-human', errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED' });
  });

  it('a canceled run releases its held stage before teardown', async () => {
    const held = holdStage();
    const res = await begin({ prompt: 'p' });
    const id = res.body.project.id;
    expect((await request(app).post(`/api/music-video/${id}/autonomous/cancel`)).body.run.status).toBe('canceled');

    held.resolve();
    await settle();
    expect((await get(id)).status).toBe('canceled');
    expect(startProduction).not.toHaveBeenCalled();
  });
});

describe('the run stays on this install', () => {
  it('is stripped from the peer-sync wire and not carried into a clone', async () => {
    const res = await begin({ prompt: 'p', checkpoints: ['lyrics'] });
    const id = res.body.project.id;
    await settle();
    expect((await get(id)).status).toBe('awaiting-approval');
    const stored = await projects.getProject(id);
    expect(stripMusicVideoLocalRenderPins(stored)).not.toHaveProperty('autonomousRun');
    const clone = await filmActions.cloneProject(id, {});
    expect(clone.autonomousRun ?? null).toBeNull();
  });
});
