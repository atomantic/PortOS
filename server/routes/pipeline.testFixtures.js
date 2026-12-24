import { unlink } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { beforeEach, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockNoPeers, mockTestIdentity, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';

const fileStore = new Map();

vi.mock('../lib/fileUtils.js', () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
  tryReadFile: vi.fn().mockResolvedValue(null),
  // Strict twin (#4115) — `services/settings.js#readSettingsStrict` reads through
  // it, and this factory is exhaustive (no `importActual` spread), so an omitted
  // export is a hard "not defined on the mock" throw. `ok: true, value: null` is
  // the absent-file shape, matching `tryReadFile`'s null above.
  tryReadFileStrict: vi.fn().mockResolvedValue({ ok: true, value: null }),
  // Series Autopilot gates on the cos autonomy domain, so the pipeline route
  // graph now transitively imports `services/cos/cosState.js`, which computes
  // `join(PATHS.cos, …)` at module load. The mock must therefore carry the
  // CoS/reports/scripts/root path keys it reads, not just `data`.
  PATHS: { data: '/mock/data', cos: '/mock/cos', reports: '/mock/reports', scripts: '/mock/scripts', root: '/mock/root' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  ensureDirs: vi.fn().mockResolvedValue(undefined),
  safeJSONParse: vi.fn((s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } }),
  atomicWrite: vi.fn(async (path, data) => { fileStore.set(path, data); }),
  readJSONFile: vi.fn(async (path, fallback) => (fileStore.has(path) ? fileStore.get(path) : fallback)),
  // Strict twin of readJSONFile (#4115). Same exhaustive-factory constraint as
  // tryReadFileStrict above: several services in this route graph now read
  // through it, so an omitted export is a hard throw. `ok: true` mirrors the
  // swallowing reader — this fake store never fails a read.
  readJSONFileStrict: vi.fn(async (path, fallback) => ({ ok: true, value: fileStore.has(path) ? fileStore.get(path) : fallback })),
}));

// Both mocks needed: vitest.setup.js's global `instances.js` mock uses importOriginal, which leaves the per-file `peerSync.js` mock unable to suppress the createSeries dynamic-import hoist error alone.
vi.mock('../services/instances.js', () => mockNoPeers());
// Deterministic identity (#6836) — also keeps the real instanceIdentity.js
// module (whose dataPath() call this file's exhaustive fileUtils mock can't
// serve) from ever loading in this suite's route graph.
vi.mock('../services/instanceIdentity.js', () => mockTestIdentity());
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());

const pipelineState = { uuidCounter: 0, lastImportedName: null, stagedMusicUploadPath: undefined };
vi.mock('node:crypto', async () => {
  const actual = await vi.importActual('node:crypto');
  return { ...actual, randomUUID: () => `uuid-${++pipelineState.uuidCounter}` };
});

// Stub the actual text-stage generator: persists ready/output so the route
// returns a realistic { issue, stage, runId }.
vi.mock('../services/pipeline/textStages.js', async () => {
  const issuesSvc = await import('../services/pipeline/issues.js');
  return {
    generateStage: vi.fn(async (issueId, stageId, opts) => {
      const { issue, stage } = await issuesSvc.updateStage(issueId, stageId, {
        status: 'ready',
        output: `mock-output:${stageId}:${opts?.seedInput || ''}`,
        lastRunId: `run-${++pipelineState.uuidCounter}`,
      });
      return { issue, stage, runId: stage.lastRunId };
    }),
  };
});

// Stub the arc-planner LLM calls so route tests don't hit a provider.
const pipelineSpies = {};
vi.mock('../services/pipeline/arcPlanner.js', async () => {
  const actual = await vi.importActual('../services/pipeline/arcPlanner.js');
  return {
    ...actual,
    generateArcOverview: vi.fn((...args) => pipelineSpies.arcGenerateSpy(...args)),
    generateSeasonEpisodes: vi.fn((...args) => pipelineSpies.seasonEpisodesSpy(...args)),
    verifyArc: vi.fn((...args) => pipelineSpies.arcVerifySpy(...args)),
    verifyVolume: vi.fn((...args) => pipelineSpies.volumeVerifySpy(...args)),
    deriveFromManuscript: vi.fn((...args) => pipelineSpies.deriveSpy(...args)),
    commitDerivedManuscript: vi.fn((...args) => pipelineSpies.deriveCommitSpy(...args)),
    analyzeManuscriptCompleteness: vi.fn((...args) => pipelineSpies.completenessSpy(...args)),
  };
});

// Stub the auto-runner so the test doesn't have to wait for real SSE traffic.
vi.mock('../services/pipeline/autoRunner.js', () => ({
  startAutoRunTextStages: vi.fn(async () => ({ runId: 'auto-run-1', alreadyRunning: false })),
  attachClient: vi.fn(() => false),
  cancelAutoRun: vi.fn(() => true),
  isAutoRunActive: vi.fn(() => false),
}));

vi.mock('../services/pipeline/visualStages.js', async () => {
  // The four cover-render entry points persist the in-flight slot themselves
  // now (#2220) — that write moved out of the route factory and into the
  // service. Drive it through the REAL (unmocked) issues/series write tails so
  // the route tests still exercise the persist + serialized-write + script-gate
  // behavior end-to-end. Mirrors renderComicCoverLike / renderVolumeCoverLike.
  const issuesSvc = await import('../services/pipeline/issues.js');
  const seriesSvc = await import('../services/pipeline/series.js');
  const { buildRenderSlot: buildSlot } = await import('../lib/renderSlot.js');
  const { slotKeyForVariant } = await import('../services/pipeline/owners.js');

  const persistComicCover = async (issueId, target, scriptField, body) => {
    const variant = body?.target === 'final' ? 'final' : 'proof';
    const jobId = `${target === 'cover' ? 'cover' : 'backcover'}-job-${++pipelineState.uuidCounter}`;
    const prompt = target === 'cover' ? 'cover art prompt' : 'back cover art prompt';
    const fromProof = variant === 'final' && body?.useProofAsBase === true;
    const slotKey = slotKeyForVariant(variant);
    const slotRecord = buildSlot({ slotKey, jobId, prompt, width: body?.width, height: body?.height, fromProof });
    const { issue, stage } = await issuesSvc.updateStageWithLatest(issueId, 'comicPages', (current) => {
      const currentSlot = current?.[target] || {};
      const nextSlot = { ...currentSlot, [slotKey]: slotRecord };
      if (typeof body?.[scriptField] === 'string') nextSlot.script = body[scriptField];
      return { [target]: nextSlot };
    });
    return {
      jobId, mode: 'local', prompt, variant, fromProof,
      [scriptField]: body?.[scriptField] ?? `default ${target === 'cover' ? 'cover' : 'back cover'} concept`,
      issue, stage,
    };
  };

  // Full-page render+persist. Enqueues then lands the in-flight slot on
  // stages.comicPages.pages[pageIndex] through the real issue write tail (#2241)
  // so the route tests exercise the persist end-to-end (mirrors renderComicPage).
  const persistComicPage = async (issueId, options) => {
    const pageIndex = options.pageIndex;
    const variant = options?.target === 'final' ? 'final' : 'proof';
    const jobId = `page-job-${++pipelineState.uuidCounter}`;
    const prompt = `comic-page prompt for page ${pageIndex + 1}`;
    const fromProof = variant === 'final' && options?.useProofAsBase === true;
    const slotKey = slotKeyForVariant(variant);
    const slotRecord = buildSlot({ slotKey, jobId, prompt, width: options?.width, height: options?.height, fromProof });
    const { issue, stage } = await issuesSvc.updateStageWithLatest(issueId, 'comicPages', (current) => {
      const pages = Array.isArray(current?.pages) ? current.pages : [];
      const next = [...pages];
      next[pageIndex] = { ...pages[pageIndex], [slotKey]: slotRecord };
      return { status: 'edited', pages: next };
    });
    return { jobId, mode: 'local', prompt, pageIndex, variant, fromProof, issue, stage };
  };

  // Comic-page AI refine + i2i re-render (issue #1534) + persist (#2241). Lands
  // the refined render on the matching variant slot via the real write tail.
  const persistComicPageRefine = async (issueId, options) => {
    const pageIndex = options.pageIndex;
    const variant = options?.target === 'final' ? 'final' : 'proof';
    const jobId = `page-refine-job-${++pipelineState.uuidCounter}`;
    const prompt = `refined page prompt for page ${pageIndex + 1}`;
    const slotKey = slotKeyForVariant(variant);
    const slotRecord = buildSlot({ slotKey, jobId, prompt, width: options?.width, height: options?.height });
    const { issue, stage } = await issuesSvc.updateStageWithLatest(issueId, 'comicPages', (current) => {
      const pages = Array.isArray(current?.pages) ? current.pages : [];
      const next = [...pages];
      next[pageIndex] = { ...pages[pageIndex], [slotKey]: slotRecord };
      return { status: 'edited', pages: next };
    });
    return {
      jobId, mode: 'local', prompt, pageIndex, variant,
      changes: ['warmed the lighting'], runId: 'run-mock-page-refine', providerId: 'mock-provider',
      issue, stage,
    };
  };

  const persistVolumeCover = async (seriesId, seasonId, target, scriptField, body) => {
    const variant = body?.target === 'final' ? 'final' : 'proof';
    const jobId = `vol-${target === 'cover' ? 'cover' : 'backcover'}-job-${++pipelineState.uuidCounter}`;
    const prompt = target === 'cover' ? 'volume cover art prompt' : 'volume back cover art prompt';
    const fromProof = variant === 'final' && body?.useProofAsBase === true;
    const slotKey = slotKeyForVariant(variant);
    const slotRecord = buildSlot({ slotKey, jobId, prompt, width: body?.width, height: body?.height, fromProof });
    const series = await seriesSvc.updateSeasonOnSeries(seriesId, seasonId, (current) => {
      const currentSlot = current?.[target] || {};
      const nextSlot = { ...currentSlot, [slotKey]: slotRecord };
      if (typeof body?.[scriptField] === 'string') nextSlot.script = body[scriptField];
      return { [target]: nextSlot };
    });
    const season = (series.seasons || []).find((s) => s.id === seasonId);
    return {
      jobId, mode: 'local', prompt, variant, fromProof,
      [scriptField]: body?.[scriptField] ?? `default volume ${target === 'cover' ? 'cover' : 'back cover'} concept`,
      season, series,
    };
  };

  return {
  enqueueVisualImage: vi.fn(async (_issueId, stageId, opts) => ({
    jobId: `job-${++pipelineState.uuidCounter}`,
    mode: 'local',
    prompt: `style, ${opts.description}`,
  })),
  // Full-page render+persist entry point (#2241) — enqueues AND lands the
  // in-flight slot on stages.comicPages.pages[pageIndex] through the real issue
  // write tail, driven through persistComicPage above.
  renderComicPage: vi.fn((issueId, opts) => persistComicPage(issueId, opts)),
  // Front cover render+persist. Lands the in-flight slot on
  // stages.comicPages.cover through the real issue write tail (#2220).
  renderComicCover: vi.fn((issueId, body) => persistComicCover(issueId, 'cover', 'coverScript', body || {})),
  // Back cover render+persist — symmetric; lands on stages.comicPages.backCover.
  renderComicBackCover: vi.fn((issueId, body) => persistComicCover(issueId, 'backCover', 'backCoverScript', body || {})),
  // Volume (season) front + back cover render+persist. Writes to
  // series.seasons[].cover / .backCover through the real per-series write tail.
  renderVolumeCover: vi.fn((seriesId, seasonId, body) => persistVolumeCover(seriesId, seasonId, 'cover', 'coverScript', body || {})),
  renderVolumeBackCover: vi.fn((seriesId, seasonId, body) => persistVolumeCover(seriesId, seasonId, 'backCover', 'backCoverScript', body || {})),
  // Single-scene video render. Returns the shape the route forwards verbatim
  // to clients: { jobId, prompt, sceneIndex, issue, stage }.
  enqueueStoryboardSceneVideo: vi.fn(async (issueId, sceneIndex) => ({
    jobId: `scene-vid-${++pipelineState.uuidCounter}`,
    prompt: `scene video prompt ${sceneIndex}`,
    sceneIndex,
    issue: { id: issueId, stages: { storyboards: { scenes: [] } } },
    stage: { scenes: [] },
  })),
  enqueueStoryboardShotStartFrame: vi.fn(async (issueId, sceneIndex, shotIndex) => ({
    jobId: `shot-img-${++pipelineState.uuidCounter}`,
    mode: 'local',
    prompt: `shot ${shotIndex} prompt`,
    sceneIndex,
    shotIndex,
    issue: { id: issueId, stages: { storyboards: { scenes: [] } } },
    stage: { scenes: [] },
  })),
  // Pure helper used by the route to construct the in-flight slot record.
  // Kept inline (not vi.fn) so the route's call-site logic is exercised
  // without forcing every test to thread a mock implementation through.
  buildRenderSlot: ({ slotKey, jobId, prompt, width, height, fromProof = false, filename = null }) => ({
    jobId,
    filename,
    prompt: prompt || null,
    width: width ?? null,
    height: height ?? null,
    createdAt: new Date().toISOString(),
    ...(slotKey === 'finalImage' ? { fromProof } : {}),
  }),
  refineComicPanelPrompt: vi.fn(async (issueId, pi, ni) => ({
    panel: { description: 'refined panel body' },
    page: { panels: [] },
    issue: { id: issueId, stages: { comicPages: { pages: [] } } },
    stage: { pages: [] },
    runId: 'run-mock-comic',
    changes: ['mock change'],
    providerId: 'mock-provider',
  })),
  refineStoryboardScenePrompt: vi.fn(async (issueId, idx) => ({
    scene: { description: 'refined scene body' },
    issue: { id: issueId, stages: { storyboards: { scenes: [] } } },
    stage: { scenes: [] },
    runId: 'run-mock-scene',
    changes: ['mock change'],
    providerId: 'mock-provider',
  })),
  // Comic-page AI refine + i2i re-render (issue #1534) + persist (#2241).
  // Enqueues AND lands the refined render on the matching variant slot through
  // the real write tail — variant defaults to 'proof' unless the body forces one.
  refineComicPageRender: vi.fn((issueId, opts) => persistComicPageRefine(issueId, opts)),
  };
});

// The episode-video handoff creates a CD project; stub it so the route test
// doesn't have to spin up the whole CD machinery.
vi.mock('../services/pipeline/episodeVideo.js', () => ({
  ERR_NO_STORYBOARDS: 'PIPELINE_EPISODE_NO_STORYBOARDS',
  ERR_EPISODE_PROMPT_TOO_LONG: 'PIPELINE_EPISODE_PROMPT_TOO_LONG',
  startEpisodeVideoForIssue: vi.fn(async (issueId, opts) => ({
    cdProjectId: `cd-mock-${issueId.slice(0, 6)}`,
    scenes: 2,
    reused: opts?.force ? false : false,
  })),
}));

// Audio service mocks — avoid touching the real TTS pipeline + filesystem
// while still exercising the route's voice-resolution + persist flow.
vi.mock('../services/pipeline/audio.js', async () => ({
  ...await vi.importActual('../services/pipeline/audio.js'),
  listAllVoices: vi.fn(async () => [{ id: 'kokoro:af_heart', engine: 'kokoro', voice: 'af_heart', label: 'Heart' }]),
  synthesizeToFile: vi.fn(async ({ voiceId }) => ({
    filename: `vo-mock-${++pipelineState.uuidCounter}.wav`,
    latencyMs: 5,
    engine: 'kokoro',
    voiceId: voiceId || null,
  })),
  extractDialogueLines: vi.fn((issue) => {
    const scenes = issue?.stages?.storyboards?.scenes || [];
    const out = [];
    let n = 1;
    for (const s of scenes) {
      for (const d of (s.dialogue || [])) {
        if (!d?.line?.trim()) continue;
        out.push({
          id: `line-${String(n).padStart(3, '0')}`,
          characterId: null,
          characterName: d.character || null,
          text: d.line,
          voiceIdOverride: null,
          audioJobId: null,
          audioFilename: null,
        });
        n += 1;
      }
    }
    return { lines: out, preservedCount: 0 };
  }),
  resolveVoiceForLine: vi.fn((line, series, { explicit } = {}) => {
    if (explicit) return explicit;
    if (line?.voiceIdOverride) return line.voiceIdOverride;
    if (line?.characterId && series?.characters) {
      const c = series.characters.find((x) => x?.id === line.characterId);
      if (c?.voiceId) return c.voiceId;
    }
    return null;
  }),
}));
vi.mock('../services/voice/tts.js', () => ({
  synthesize: vi.fn(async () => ({ wav: Buffer.from('w'), latencyMs: 1, engine: 'kokoro' })),
  listVoices: vi.fn(async () => ({ engine: 'kokoro', voices: [] })),
  normalizeVoiceEngine: (engine) => engine === 'qwen3' ? 'qwen3-tts' : engine,
  VALID_ENGINES: new Set(['kokoro', 'piper', 'qwen3-tts']),
}));
const transcribeMock = vi.fn();
vi.mock('../services/voice/stt.js', () => ({ transcribe: (...a) => transcribeMock(...a) }));
vi.mock('../services/voice/profiles.js', () => ({
  clearVoiceProfileRender: vi.fn(),
  recordVoiceProfileRender: vi.fn(),
  resolveCharacterVoice: vi.fn(),
}));

const musicLibraryStore = new Map();
const assertSafe = (name) => {
  if (typeof name !== 'string' || name.includes('..') || name.includes('/')) {
    const e = new Error('Invalid music filename');
    e.status = 400; e.code = 'VALIDATION_ERROR';
    throw e;
  }
};
vi.mock('../services/pipeline/musicLibrary.js', () => ({
  MUSIC_UPLOAD_MAX_BYTES: 50 * 1024 * 1024,
  MUSIC_SOURCE: { UPLOAD: 'upload', LIBRARY: 'library', GEN: 'gen' },
  isSupportedMusicUpload: vi.fn(() => true),
  listMusicLibrary: vi.fn(async () => Array.from(musicLibraryStore.values())),
  importUploadedTrack: vi.fn(async (tmpPath, originalName) => {
    await unlink(tmpPath);
    pipelineState.lastImportedName = originalName;
    const filename = `music-uuid-${++pipelineState.uuidCounter}.mp3`;
    musicLibraryStore.set(filename, { filename, label: originalName.replace(/\.[^.]+$/, ''), sizeBytes: 11, updatedAt: new Date().toISOString() });
    return { filename, sizeBytes: 11 };
  }),
  statMusicTrack: vi.fn(async (filename) => {
    assertSafe(filename);
    return musicLibraryStore.get(filename) || null;
  }),
  deleteMusicTrack: vi.fn(async (filename) => {
    assertSafe(filename);
    const existed = musicLibraryStore.has(filename);
    musicLibraryStore.delete(filename);
    return existed;
  }),
}));

// Stage integration uses the real persistence and hook, with a controlled queue.
const mediaJobEvents = new EventEmitter();
const queuedAudio = [];
const enqueueAudioMock = vi.fn(async () => ({ jobId: `audio-${++pipelineState.uuidCounter}` }));
vi.mock('../services/mediaJobQueue/index.js', async (importOriginal) => ({
  ...await importOriginal(),
  enqueueJob: (...args) => enqueueAudioMock(...args),
  assertMediaQueueRoom: vi.fn(),
  listJobs: () => queuedAudio,
  get mediaJobEvents() { return mediaJobEvents; },
}));

vi.mock('../services/pipeline/musicGen.js', async (importOriginal) => ({
  ...await importOriginal(),
  isEngineHealthy: vi.fn(async () => true),
  isEnginePlatformSupported: vi.fn(() => true),
}));

const audioHook = await import('../services/pipeline/audioMusicHook.js');
audioHook.initPipelineAudioMusicHook();

async function completeAudioJob(jobId, job) {
  const result = {
    filename: `music-gen-mock-${jobId}.wav`,
    durationSec: 18,
    modelId: 'musicgen-medium',
    model: 'MusicGen Medium',
    engine: job.params.engine,
  };
  mediaJobEvents.emit('completed', { ...job, id: jobId, result });
  await audioHook.__testing.settled();
  return result;
}

vi.mock('../lib/cudaCapability.js', async (importOriginal) => ({
  ...await importOriginal(),
  getCudaCapability: vi.fn(async () => ({ status: 'unavailable' })),
}));
vi.mock('../lib/hfCache.js', async (importOriginal) => ({
  ...await importOriginal(),
  inspectModelCache: vi.fn(async () => ({ cached: true })),
}));

// Audio cue derivation (audioCues.js) — stub the LLM-backed derivation but keep
// the real preserveRenderedCues helper so the carry-forward path is exercised.
vi.mock('../services/pipeline/audioCues.js', async () => {
  const actual = await vi.importActual('../services/pipeline/audioCues.js');
  return { ...actual, deriveAudioCues: (...a) => pipelineSpies.deriveAudioCuesSpy(...a) };
});

vi.mock('../lib/multipart.js', async (importOriginal) => {
  const { uploadSingle } = await importOriginal();
  return {
    uploadSingle: (...args) => (req, res, next) => uploadSingle(...args)(req, res, (error) => {
      pipelineState.stagedMusicUploadPath = req.file?.path;
      next(error);
    }),
    optionalUpload: () => (_req, _res, next) => next(),
    uploadFields: () => (_req, _res, next) => next(),
  };
});

// Controllable mergeSeries for series merge route contract tests.
const mergeSeriesMock = vi.fn();
vi.mock('../services/recordMerge.js', async () => {
  const actual = await vi.importActual('../services/recordMerge.js');
  return { ...actual, mergeSeries: (...args) => mergeSeriesMock(...args) };
});

// Controllable mergeFieldsWithAI for series/merge/ai-resolve error contracts.
const mergeFieldsWithAIMock = vi.fn();
vi.mock('../services/recordMergeAI.js', async () => {
  const actual = await vi.importActual('../services/recordMergeAI.js');
  return { ...actual, mergeFieldsWithAI: (...args) => mergeFieldsWithAIMock(...args) };
});

// Editorial analysis — spy the service + batch runner so route tests assert
// dispatch/validation without hitting an LLM provider or the SSE machinery.
const getSeriesEditorialMock = vi.fn(async () => ({ coverage: { analyzed: 0, total: 0 }, roadmap: [], characters: [], protagonist: null, supportingArcs: [] }));
const analyzeIssueMock = vi.fn(async () => ({ status: 'complete', sections: [], characters: [], rollup: {} }));
const getIssueAnalysisMock = vi.fn(async () => null);
vi.mock('../services/pipeline/editorialAnalysis.js', () => ({
  getSeriesEditorial: (...a) => getSeriesEditorialMock(...a),
  analyzeIssue: (...a) => analyzeIssueMock(...a),
  getIssueAnalysis: (...a) => getIssueAnalysisMock(...a),
}));
// Quality judge (#2167) — spy the service so route tests assert dispatch/
// validation without hitting an LLM provider.
const getSeriesJudgeMock = vi.fn(async () => ({ coverage: { judged: 0, total: 0, stale: 0 }, scores: [], weakest: [] }));
const judgeIssueMock = vi.fn(async () => ({ status: 'complete', overall: 6, slopPenalty: 1, qualityScore: 5, dimensions: {} }));
const getIssueJudgeMock = vi.fn(async () => null);
vi.mock('../services/pipeline/pipelineJudge.js', () => ({
  getSeriesJudge: (...a) => getSeriesJudgeMock(...a),
  judgeIssue: (...a) => judgeIssueMock(...a),
  getIssueJudge: (...a) => getIssueJudgeMock(...a),
}));
const startSeriesAnalysisMock = vi.fn(async () => ({ runId: 'ed-run-1', alreadyRunning: false }));
vi.mock('../services/pipeline/editorialAnalysisRunner.js', () => ({
  startSeriesAnalysis: (...a) => startSeriesAnalysisMock(...a),
  attachClient: vi.fn(() => false),
  cancelSeriesAnalysis: vi.fn(() => true),
  isSeriesAnalysisActive: vi.fn(() => false),
}));
const startCompletenessReviewMock = vi.fn(async () => ({ runId: 'cr-run-1', alreadyRunning: false }));
vi.mock('../services/pipeline/manuscriptCompletenessRunner.js', () => ({
  startCompletenessReview: (...a) => startCompletenessReviewMock(...a),
  attachClient: vi.fn(() => false),
  cancelCompletenessReview: vi.fn(() => true),
  isCompletenessReviewActive: vi.fn(() => false),
}));

const pipelineRouter = (await import('./pipeline/index.js')).default;
const universeSvc = await import('../services/universeBuilder.js');

function makeApp() {
  const app = express();
  // Mirror production's `express.json({ limit: '55mb' })` in server/index.js so
  // tests can exercise the route's own size handling (e.g. 200K-char extract
  // corpus truncation) without hitting the default 100KB body cap first.
  app.use(express.json({ limit: '55mb' }));
  app.use('/api/pipeline', pipelineRouter);
  app.use(errorMiddleware);
  return app;
}

beforeEach(() => {
  fileStore.clear();
  pipelineState.uuidCounter = 0;
  vi.clearAllMocks();
  mergeSeriesMock.mockReset();
  mergeFieldsWithAIMock.mockReset();
});

export {
  pipelineSpies,
  mergeSeriesMock,
  mergeFieldsWithAIMock,
  makeApp,
  universeSvc,
  startCompletenessReviewMock,
  pipelineState,
  transcribeMock,
  musicLibraryStore,
  queuedAudio,
  enqueueAudioMock,
  completeAudioJob,
  getSeriesEditorialMock,
  analyzeIssueMock,
  getSeriesJudgeMock,
  judgeIssueMock,
  startSeriesAnalysisMock,
};
