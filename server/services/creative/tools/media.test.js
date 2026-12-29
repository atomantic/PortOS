import { registerLateBoundService } from '../../../lib/lateBoundServices.js';
registerLateBoundService('commissionProduction', () => import('../../creativeCommissions/production.js'));
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock only what the media tools reach for. The queue is the observable
// boundary — every assertion here is about the params that land on it, because
// `job.params.mode` is the ONLY thing mediaJobQueue routes the backend on.
vi.mock('../../mediaJobQueue/index.js', () => ({ enqueueJob: vi.fn(() => ({ jobId: 'mj-test' })) }));
const getSettings = vi.fn(async () => ({}));
vi.mock('../../settings.js', () => ({
  getSettings: (...args) => getSettings(...args),
  // getSettings() hands back {} for a corrupt settings.json rather than
  // rejecting, so the router reads through this failure-aware wrapper instead.
  // Deriving it from the same mock keeps every existing setup working and makes
  // a mockRejectedValue model a corrupt read, which is what those tests mean.
  getSettingsWithStatus: async (...args) => {
    try {
      return { corrupt: false, settings: await getSettings(...args) };
    } catch {
      return { corrupt: true, settings: null };
    }
  },
}));
vi.mock('../../creativeDirector/local.js', () => ({ getProject: vi.fn(async () => null) }));
const getCommissionMusicContextForProject = vi.fn(async () => null);
vi.mock('../../creativeCommissions/store.js', () => ({
  getCommissionMusicContextForProject: (...args) => getCommissionMusicContextForProject(...args),
}));
const musicEngine = (id, maxDurationSec, more) => ({
  id, maxDurationSec, platformSupported: true, runtimeReady: true, defaultModelId: `${id}-model`, models: [{ id: `${id}-model`, repo: `example/${id}` }], ...more,
});
const musicgen = musicEngine('musicgen', 30);
const acestep = musicEngine('acestep', 240);
let musicEngines = [musicgen, acestep];
vi.mock('../../musicEngineCapabilities.js', () => ({ listMusicEngineCapabilities: async () => ({ defaultEngine: 'musicgen', engines: musicEngines }) }));
// Every host can run these, except the one that says it cannot.
const imageModels = [
  { id: 'saved-model' }, { id: 'planner-model' }, { id: 'target-model' },
  { id: 'edit-model', editOnly: true },
  { id: 'absent-model', hardwareCompatibility: { state: 'unavailable' } },
  { id: 'no-reference-model' }, { id: 'one-reference-model', maxReferenceImages: 1 },
];
// The real catalog differs per platform. One model lists its frame counts, one has a frame grid, one takes any length.
vi.mock('../../../lib/mediaModels.js', () => ({
  getDefaultVideoModelId: () => 'example-open',
  getImageModels: () => imageModels,
  isEditOnly: (model) => model?.editOnly === true,
  getVideoModels: () => [
    { id: 'example-listed', frameOptions: [124, 243, 362], fpsOptions: [24] },
    { id: 'example-grid', frameStride: 4, fpsOptions: [16, 24] },
    { id: 'example-open' },
  ],
}));
const prepareRemoteMediaJob = vi.fn();
vi.mock('../../federatedMedia/remoteSubmission.js', () => ({
  prepareRemoteMediaJob: (...args) => prepareRemoteMediaJob(...args),
}));

import { enqueueJob } from '../../mediaJobQueue/index.js';
import { getProject } from '../../creativeDirector/local.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { MEDIA_TOOLS, reconcileVideoParamsWithModel } from './media.js';

const tool = (name) => MEDIA_TOOLS.find((t) => t.name === name);
const run = (name, params, ctx = {}) => tool(name).execute({ params }, ctx);
const enqueued = () => enqueueJob.mock.calls.at(-1)[0];

// A project with no locked geometry preset, so enforceVideoRenderPreset is a
// no-op and each test isolates the render-backend pin.
const projectWithPin = (renderBackend) => ({ id: 'cd-1', renderBackend });

beforeEach(() => {
  vi.clearAllMocks();
  getSettings.mockResolvedValue({});
  getProject.mockResolvedValue(null);
  getCommissionMusicContextForProject.mockResolvedValue(null);
});

afterEach(() => vi.unstubAllEnvs());

// A real image library. A hosted video pin re-anchors a planner's start frame against the
// approved image roots, so the frame has to be a file the gallery holds; `hostFile` exists
// and is readable but sits outside every root, the way a planner-named host path would.
let library;
let libraryFrame;
let hostFile;
const savedLibraryPaths = {};
beforeAll(() => {
  library = mkdtempSync(join(tmpdir(), 'cd-media-library-'));
  for (const key of ['images', 'imageRefs']) {
    savedLibraryPaths[key] = PATHS[key];
    PATHS[key] = join(library, key);
    mkdirSync(PATHS[key]);
  }
  libraryFrame = join(PATHS.images, 'example-frame.png');
  hostFile = join(library, 'private-notes.png');
  for (const path of [libraryFrame, hostFile]) writeFileSync(path, 'x');
});
afterAll(() => {
  Object.assign(PATHS, savedLibraryPaths);
  rmSync(library, { recursive: true, force: true });
});

describe('model-aware autonomous video controls', () => {
  it('uses the same H3 options as Video Gen and drops controls its UI disables', () => {
    const params = reconcileVideoParamsWithModel({
      prompt: 'an example shot',
      negativePrompt: 'blur',
      disableAudio: true,
      tiling: 'spatial',
    }, {
      aspectRatio: '16:9', quality: 'standard', targetDurationSeconds: 10,
      modelId: 'minimax-h3-example',
    }, [{
      id: 'minimax-h3-example',
      resolutionOptions: [{ w: 1344, h: 768 }, { w: 768, h: 1344 }],
      fpsOptions: [24],
      frameOptions: [226, 243],
      samplerLocked: true,
      supportsNegativePrompt: false,
      supportsDisableAudio: false,
      supportsTiling: false,
    }]);

    expect(params).toMatchObject({
      prompt: 'an example shot', modelId: 'minimax-h3-example',
      width: 1344, height: 768, fps: 24, numFrames: 243,
    });
    expect(params).not.toHaveProperty('negativePrompt');
    expect(params).not.toHaveProperty('disableAudio');
    expect(params).not.toHaveProperty('tiling');
    expect(params).not.toHaveProperty('steps');
    expect(params).not.toHaveProperty('guidanceScale');
  });
});

describe('the length of a commission', () => {
  const commission = (generation, over = {}) => ({
    id: 'cd-1', aspectRatio: '16:9', quality: 'standard', modelId: 'example-open', targetDurationSeconds: 10,
    directive: { constraints: { targetAbility: 'music-video', generation } }, ...over,
  });
  const auto = (over) => commission({ durationMode: 'auto', targetDurationSeconds: 10 }, over);
  const manual = (seconds, over) => commission({ durationMode: 'manual', targetDurationSeconds: seconds }, { targetDurationSeconds: seconds, ...over });
  const videoFor = async (project, params) => {
    getProject.mockResolvedValue(project);
    await run('media_enqueueVideoJob', { prompt: 'p', ...params }, { projectId: 'cd-1', targetAbility: 'music-video' });
    return enqueued().params;
  };
  const seconds = ({ numFrames, fps }) => numFrames / fps;

  it.each([
    ['any length up to the longest clip', 'example-open', 30, 30],
    ['any length up to the longest clip', 'example-open', 400, 42.4],
    ['the closest listed length', 'example-listed', 12, 10.1],
    ['the longest listed length', 'example-listed', 45, 15.1],
    ['its frame grid', 'example-grid', 20, 20],
    ['at least five seconds', 'example-open', 2, 5],
  ])('lets the Creative Director choose %s on %s: %s s becomes %s s', async (_rule, modelId, asked, made) => {
    expect(seconds(await videoFor(auto({ modelId }), { durationSeconds: asked }))).toBeCloseTo(made, 0);
  });

  it('renders ten seconds when the planner names no length, and the set length whatever it names', async () => {
    expect(seconds(await videoFor(auto(), {}))).toBe(10);
    expect(seconds(await videoFor(manual(30), { durationSeconds: 5 }))).toBe(30);
  });

  it('says on the job how long the clip will be, not how long it was asked to be', async () => {
    const params = await videoFor(manual(60, { modelId: 'example-listed' }), {});
    expect(params).toMatchObject({ numFrames: 362, fps: 24, durationSeconds: 362 / 24 });
  });

  it('renders a grid model on a frame count it accepts, at the frame rate it has', async () => {
    const { numFrames, fps } = await videoFor(manual(10, { modelId: 'example-grid', quality: 'high' }), {});
    expect({ numFrames, fps }).toEqual({ numFrames: 161, fps: 16 });
  });

  it.each([
    [45, 'grok', null, { duration: 10 }],
    [5, 'grok', null, { duration: 6 }],
    [45, 'reactor', null, { seconds: 10 }],
    [400, 'fal', 'minimax/h3-max/image-to-video', { duration: 10 }],
    [7, 'fal', 'minimax/h3-max/image-to-video', { duration: 7 }],
  ])('buys one clip of at most ten seconds when the planner asks for %s s from %s', async (asked, mode, modelId, sent) => {
    getSettings.mockResolvedValue({
      imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } },
      videoGen: { reactor: { apiKey: 'example-test-key' }, fal: { apiKey: 'example-test-key' } },
    });
    const over = { renderBackend: { video: { mode, modelId } } };
    const params = await videoFor(auto(over), { durationSeconds: asked, duration: 60, seconds: 60, chainDurations: [15, 15] });
    expect(params).toMatchObject(sent);
    expect(params).not.toHaveProperty('chainDurations');
  });

  it('buys the longer clip the user set', async () => {
    getSettings.mockResolvedValue({ imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } } });
    expect(await videoFor(manual(15, { renderBackend: { video: { mode: 'grok' } } }), { durationSeconds: 6 })).toMatchObject({ duration: 15 });
  });

  it('gives the music bed the chosen length, ten seconds without one, or the set length', async () => {
    const bed = async (project, params) => {
      getProject.mockResolvedValue(project);
      await run('media_enqueueAudioJob', { prompt: 'p', ...params }, { projectId: 'cd-1', targetAbility: 'music-video' });
      return enqueued().params.durationSec;
    };
    expect(await bed(auto(), { durationSec: 45 })).toBe(45);
    expect(await bed(auto(), {})).toBe(10);
    expect(await bed(manual(30), { durationSec: 5 })).toBe(30);
  });
});

describe('render-backend pin — the auto/unpinned path is a strict no-op (#3135)', () => {
  // Note (#3231): the image lane now reads settings even without a project pin
  // — the install-wide creative-agent renderDefaults pin is a second pin
  // source — so the old "no settings read at all" assertion is gone. The
  // load-bearing contract is unchanged: with NO pin from either source, the
  // enqueued params are byte-identical to the caller's.
  it('leaves image params untouched with no owning project and no renderDefaults pin', async () => {
    await run('media_enqueueImageJob', { prompt: 'a lighthouse' });
    expect(enqueued().params).toEqual({ prompt: 'a lighthouse' });
  });

  it('leaves image params untouched when the project has no pin', async () => {
    getProject.mockResolvedValue(projectWithPin(null));
    await run('media_enqueueImageJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({ prompt: 'p' });
  });

  it('keeps what the planner wrote on a configured install when nothing is pinned', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'codex', codex: { enabled: true }, cleanC2PA: true, local: { pythonPath: '/py', modelId: 'saved-model' } } });
    getProject.mockResolvedValue(projectWithPin(null));
    const params = { prompt: 'p', mode: 'local', modelId: 'planner-model' };
    await run('media_enqueueImageJob', params, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual(params);
  });

  it('applies the creative-agent renderDefaults pin when the project has none (#3231)', async () => {
    getSettings.mockResolvedValue({
      imageGen: { codex: { enabled: true, codexPath: '/bin/codex', model: 'example-model', effort: 'low' } },
      renderDefaults: { 'creative-agent': { imageMode: 'codex' } },
    });
    await run('media_enqueueImageJob', { prompt: 'p' });
    expect(enqueued().params).toEqual(expect.objectContaining({ mode: 'codex', model: 'example-model' }));
  });

  it('a disabled creative-agent renderDefaults pin still leaves params flowing (degrades, never fails)', async () => {
    getSettings.mockResolvedValue({
      renderDefaults: { 'creative-agent': { imageMode: 'codex' } },
    });
    await run('media_enqueueImageJob', { prompt: 'p' });
    // Codex pin present but disabled → the usability ladder degrades to local.
    expect(enqueued().params).toEqual(expect.objectContaining({ mode: 'local', prompt: 'p' }));
  });

  it('leaves video params untouched when the project has no pin', async () => {
    getProject.mockResolvedValue(projectWithPin(null));
    await run('media_enqueueVideoJob', { prompt: 'p', mode: 'image' }, { projectId: 'cd-1' });
    // The local lane's `mode` is the t2v/i2v SEMANTIC — it must survive untouched.
    expect(enqueued().params).toEqual({ prompt: 'p', mode: 'image' });
  });

  it('applies the creative-agent renderDefaults VIDEO pin when the project has none (#3231 Phase 4)', async () => {
    getSettings.mockResolvedValue({
      imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } },
      renderDefaults: { 'creative-agent': { videoMode: 'grok' } },
    });
    await run('media_enqueueVideoJob', { prompt: 'p' });
    expect(enqueued().params).toEqual(expect.objectContaining({ mode: 'grok', videoMode: 'text', grokPath: '/bin/grok' }));
  });

  it('applies the install-wide settings.videoGen.mode pin when nothing else pins (#3231 Phase 4)', async () => {
    getSettings.mockResolvedValue({
      imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } },
      videoGen: { mode: 'grok' },
    });
    await run('media_enqueueVideoJob', { prompt: 'p' });
    expect(enqueued().params).toEqual(expect.objectContaining({ mode: 'grok' }));
  });

  it('the project video pin outranks the target video pin', async () => {
    getSettings.mockResolvedValue({
      imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } },
      renderDefaults: { 'creative-agent': { videoMode: 'grok' } },
    });
    getProject.mockResolvedValue(projectWithPin({ video: { mode: 'local' } }));
    await run('media_enqueueVideoJob', { prompt: 'p', mode: 'image' }, { projectId: 'cd-1' });
    expect(enqueued().params.mode).toBe('image'); // local pin → semantic survives, no grok discriminator
  });

  it('a disabled grok video pin degrades to local (never fails the commission)', async () => {
    getSettings.mockResolvedValue({
      renderDefaults: { 'creative-agent': { videoMode: 'grok' } },
    });
    await run('media_enqueueVideoJob', { prompt: 'p', mode: 'image' });
    expect(enqueued().params).toEqual(expect.objectContaining({ mode: 'image', prompt: 'p' }));
  });

  it('the target videoModel rides a local resolution when the project pins no model', async () => {
    getSettings.mockResolvedValue({
      renderDefaults: { 'creative-agent': { videoMode: 'local', videoModel: 'target-video-model' } },
    });
    await run('media_enqueueVideoJob', { prompt: 'p', mode: 'image' });
    expect(enqueued().params.modelId).toBe('target-video-model');
  });

  it('reads the owning project exactly once per enqueue', async () => {
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'local' } }));
    await run('media_enqueueVideoJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(getProject).toHaveBeenCalledTimes(1);
  });
});

describe('render-backend pin — image (#3135)', () => {
  it('locks an image commission to the form aspect and quality presets', async () => {
    getProject.mockResolvedValue({
      id: 'cd-1', aspectRatio: '9:16', quality: 'high',
      directive: { constraints: { targetAbility: 'image' } },
    });
    await run('media_enqueueImageJob', {
      prompt: 'p', width: 1024, height: 1024, steps: 4, cfgScale: 12,
    }, { projectId: 'cd-1' });
    expect(enqueued().params).toMatchObject({
      prompt: 'p', width: 432, height: 768, steps: 30, guidance: 3.5, cfgScale: 3.5,
    });
  });

  it('forces a codex pin onto the job params, overriding the planner LLM', async () => {
    getSettings.mockResolvedValue({ imageGen: { codex: { enabled: true, codexPath: '/bin/codex', model: 'example-model', effort: 'low' } } });
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'codex' } }));
    // The planner authored `mode: 'local'`; the pin must win.
    await run('media_enqueueImageJob', { prompt: 'p', mode: 'local' }, { projectId: 'cd-1' });
    expect(enqueued().params.mode).toBe('codex');
    expect(enqueued().params.codexPath).toBe('/bin/codex');
    // Creative params the planner owns are preserved.
    expect(enqueued().params.prompt).toBe('p');
  });

  it('forces a grok pin with the provider knob bundle the queue needs', async () => {
    getSettings.mockResolvedValue({ imageGen: { grok: { enabled: true, grokPath: '/bin/grok', aspectRatio: '16:9' } } });
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'grok' } }));
    await run('media_enqueueImageJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params.mode).toBe('grok');
    expect(enqueued().params.grokPath).toBe('/bin/grok');
  });

  it('degrades a pin whose backend the user has since DISABLED', async () => {
    // Grok pinned but the toggle is off — a nightly commission must still render
    // something rather than failing every fire because a setting moved.
    getSettings.mockResolvedValue({ imageGen: { grok: { enabled: false }, local: { pythonPath: '/py' } } });
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'grok' } }));
    await run('media_enqueueImageJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params.mode).toBe('local');
    expect(enqueued().params.pythonPath).toBe('/py');
  });

  it('the pinned local model beats a planner-authored one', async () => {
    getSettings.mockResolvedValue({ imageGen: { local: { pythonPath: '/py' } } });
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'local', modelId: 'pinned-model' } }));

    await run('media_enqueueImageJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params.modelId).toBe('pinned-model');

    // The asymmetry IS the pin: a user who named a model must get that model,
    // not whatever the planner guessed.
    await run('media_enqueueImageJob', { prompt: 'p', modelId: 'planner-model' }, { projectId: 'cd-1' });
    expect(enqueued().params.modelId).toBe('pinned-model');
  });

  it('leaves the planner model alone when the pin names none', async () => {
    getSettings.mockResolvedValue({ imageGen: { local: { pythonPath: '/py' } } });
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'local' } }));
    await run('media_enqueueImageJob', { prompt: 'p', modelId: 'planner-model' }, { projectId: 'cd-1' });
    expect(enqueued().params.modelId).toBe('planner-model');
  });

  it('never sends the pinned local model, or the planner\'s own backend settings, to a cloud backend', async () => {
    getSettings.mockResolvedValue({ imageGen: { codex: { enabled: true, codexPath: '/bin/codex', model: 'saved-model', effort: 'low' } } });
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'codex', modelId: 'pinned-local-model' } }));
    await run('media_enqueueImageJob', { prompt: 'p', mode: 'grok', model: 'planner-model', codexPath: '/planner/codex' }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({
      prompt: 'p', mode: 'codex', model: 'saved-model', codexPath: '/bin/codex', effort: 'low', modelIsShippedDefault: false,
      cleanC2PA: true, denoise: false,
    });
  });

  it('queues a pinned local render without a local runtime', async () => {
    getSettings.mockResolvedValue({ imageGen: {} });
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'local', modelId: 'pinned-model' } }));
    await run('media_enqueueImageJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({ prompt: 'p', mode: 'local', pythonPath: null, modelId: 'pinned-model', cleanC2PA: false, denoise: false });
  });

  describe('saved Clean C2PA and Denoise settings', () => {
    const image = async (imageGen, { params = {}, project = null } = {}) => {
      getSettings.mockResolvedValue({ imageGen });
      getProject.mockResolvedValue(project);
      await run('media_enqueueImageJob', { prompt: 'p', ...params }, { projectId: 'cd-1' });
      return enqueued().params;
    };
    const backends = (saved) => ({ codex: { enabled: true, ...saved }, local: { pythonPath: '/py', ...saved } });
    // How a render gets its backend: a pin, the saved default, the plan step, or none at all.
    const routes = [
      ['a pinned codex', 'codex', {}, { project: projectWithPin({ image: { mode: 'codex' } }) }],
      ['the saved codex default', 'codex', { mode: 'codex' }, {}],
      ['codex named by the plan step', 'codex', {}, { params: { mode: 'codex' } }],
      ['a pinned local model', 'local', {}, { project: projectWithPin({ image: { mode: 'local' } }) }],
      ['the saved local default', 'local', { mode: 'local' }, {}],
      ['local named by the plan step', 'local', {}, { params: { mode: 'local' } }],
      ['no backend at all', 'local', {}, {}],
    ];

    it.each(routes)('reach an image step on %s', async (_case, mode, imageGen, request) => {
      expect(await image({ ...imageGen, ...backends({ denoise: true }) }, request)).toMatchObject({ denoise: true });
      const unsaved = await image({ ...imageGen, ...backends({}) }, request);
      expect([Boolean(unsaved.cleanC2PA), Boolean(unsaved.denoise)]).toEqual([mode === 'codex', false]);
      const off = await image({ ...imageGen, ...backends({ cleanC2PA: false }) }, request);
      expect(Boolean(off.cleanC2PA)).toBe(false);
    });
  });

  // The backend PIN still falls through untouched on an unreadable read — but
  // since #4348 the enqueue itself now fails instead of completing. An
  // unreadable settings file cannot tell us whether a federated route is
  // configured, and treating that as "no route" would silently render on local
  // GPU work the user deliberately sent to another machine. Failing loudly is
  // the project's sentinel rule (never collapse failed-to-fetch into
  // legitimately-empty) applied to a spend-bearing decision.
  it('fails the enqueue rather than guessing at routing when settings are unreadable', async () => {
    getSettings.mockRejectedValue(new Error('settings unavailable'));
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'grok' } }));
    await expect(run('media_enqueueImageJob', { prompt: 'p' }, { projectId: 'cd-1' }))
      .rejects.toMatchObject({ code: 'MEDIA_ROUTING_UNREADABLE' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

// #26735: a commission left on Auto follows the saved Media Gen defaults.
describe('saved image defaults when nothing is pinned', () => {
  const codex = { enabled: true, codexPath: '/bin/codex', model: 'example-model', effort: 'low' };
  const local = (modelId) => ({ pythonPath: '/py', modelId });
  const image = async (imageGen, params = {}, project = null, extra = {}) => {
    getSettings.mockResolvedValue({ imageGen, ...extra });
    getProject.mockResolvedValue(project);
    await run('media_enqueueImageJob', { prompt: 'p', ...params }, { projectId: 'cd-1' });
    return enqueued().params;
  };

  it('runs on the saved default backend with its saved settings', async () => {
    expect(await image({ mode: 'codex', codex })).toMatchObject({ mode: 'codex', codexPath: '/bin/codex', model: 'example-model', effort: 'low' });
  });

  it('falls back the usual way when the saved backend is switched off', async () => {
    expect(await image({ mode: 'codex', local: local('saved-model') })).toMatchObject({ mode: 'local', modelId: 'saved-model' });
  });

  it('keeps the backend a plan step names', async () => {
    expect(await image({ mode: 'codex', codex }, { mode: 'local' })).toEqual({ prompt: 'p', mode: 'local' });
  });

  it('renders on the saved local backend and model, when saved as the default or not', async () => {
    expect(await image({ mode: 'local', local: local('saved-model') })).toMatchObject({ prompt: 'p', mode: 'local', pythonPath: '/py', modelId: 'saved-model' });
    expect(await image({ local: local('saved-model') })).toEqual({ prompt: 'p', modelId: 'saved-model' });
  });

  it('adds nothing when no default is saved, even with a hosted backend switched on', async () => {
    expect(await image({ codex })).toEqual({ prompt: 'p' });
  });

  it('sends a text-only render to a saved External backend, and never one with style references', async () => {
    const imageGen = { mode: 'external', external: { sdapiUrl: 'http://sd.example.test:7860' } };
    expect(await image(imageGen)).toMatchObject({ mode: 'external' });
    const styled = { id: 'cd-1', styleReferenceImages: [{ kind: 'image', filename: 'gone.png' }] };
    expect((await image(imageGen, {}, styled)).mode).toBe('local');
  });

  it.each([
    ['a model the plan step names', 'planner-model', 'planner-model'],
    ['the saved model for an unknown one', 'invented-model', 'saved-model'],
    ['the saved model for one this machine cannot run', 'absent-model', 'saved-model'],
    ['the saved model for an edit model with no source image', 'edit-model', 'saved-model'],
  ])('renders %s', async (_case, modelId, rendered) => {
    for (const mode of [undefined, 'local']) {
      expect((await image({ mode, local: local('saved-model') }, { modelId })).modelId).toBe(rendered);
    }
  });

  it('lets the project pin and the creative-agent render default win', async () => {
    const imageGen = { mode: 'codex', codex, local: local('saved-model') };
    expect(await image(imageGen, {}, projectWithPin({ image: { mode: 'local', modelId: 'pinned-model' } })))
      .toMatchObject({ mode: 'local', modelId: 'pinned-model' });
    const renderDefaults = { 'creative-agent': { imageMode: 'local', imageModel: 'target-model' } };
    expect(await image(imageGen, { modelId: 'planner-model' }, null, { renderDefaults }))
      .toMatchObject({ mode: 'local', modelId: 'target-model' });
  });

  it('leaves a video step alone', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'codex', codex, local: local('saved-model') } });
    await run('media_enqueueVideoJob', { prompt: 'p' });
    expect(enqueued().params).toEqual({ prompt: 'p' });
  });
});

// #18681: the planner writes these params freehand, and a hosted worker sends the files they
// name to its provider. Model output must not be able to name a host file for upload.
describe('planner-authored attachments on a hosted video pin', () => {
  const pinned = (mode, extra = {}) => ({ ...projectWithPin({ video: { mode } }), ...extra });
  const settingsFor = {
    gemini: {},
    fal: { videoGen: { fal: { apiKey: 'example-test-key' } } },
    grok: { imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } } },
  };

  it.each(['gemini', 'fal', 'grok'])('refuses a %s start frame the planner pointed at a host file', async (mode) => {
    getSettings.mockResolvedValue(settingsFor[mode]);
    getProject.mockResolvedValue(pinned(mode));
    await expect(run('media_enqueueVideoJob', { prompt: 'p', sourceImagePath: hostFile }, { projectId: 'cd-1' }))
      .rejects.toMatchObject({ code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it.each(['gemini', 'grok'])('refuses planner-authored cast references on %s, which uploads each one', async (mode) => {
    getSettings.mockResolvedValue(settingsFor[mode]);
    getProject.mockResolvedValue(pinned(mode));
    await expect(run('media_enqueueVideoJob', {
      prompt: 'p', sourceImagePath: libraryFrame, castReferences: [{ path: hostFile, label: 'Ada' }],
    }, { projectId: 'cd-1' })).rejects.toMatchObject({ code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it.each(['sourceImagePath', 'sourceImageFile'])('renders a Gemini clip from a library start frame given as %s', async (key) => {
    getSettings.mockResolvedValue({});
    getProject.mockResolvedValue(pinned('gemini', { aspectRatio: '9:16', quality: 'standard', targetDurationSeconds: 8 }));
    await run('media_enqueueVideoJob', { prompt: 'An example lighthouse', [key]: 'example-frame.png' }, { projectId: 'cd-1' });
    expect(enqueued().params).toMatchObject({
      mode: 'gemini', videoMode: 'image', prompt: 'An example lighthouse', sourceImagePath: libraryFrame,
    });
    expect(enqueued().params.height).toBeGreaterThan(enqueued().params.width);
    for (const key of ['modelId', 'numFrames', 'fps', 'steps', 'sourceImageFile']) expect(enqueued().params).not.toHaveProperty(key);
  });

  it.each(['missing file', 'host file'])('refuses a sourceImageFile pointing at a %s before enqueue', async (location) => {
    const sourceImageFile = location === 'host file' ? hostFile : 'missing-frame.png';
    getSettings.mockResolvedValue({});
    getProject.mockResolvedValue(pinned('gemini'));
    await expect(run('media_enqueueVideoJob', { prompt: 'p', sourceImageFile }, { projectId: 'cd-1' }))
      .rejects.toMatchObject({ code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it.each([
    ['a negative prompt', { aspectRatio: '16:9' }, { negativePrompt: 'fog, crowds' }, /a negative prompt/],
    ['a square project', { aspectRatio: '1:1' }, {}, /16:9 or 9:16 only/],
  ])('refuses %s on Gemini before enqueue instead of rendering something else', async (_label, projectOver, paramsOver, message) => {
    getSettings.mockResolvedValue({});
    getProject.mockResolvedValue(pinned('gemini', { quality: 'standard', targetDurationSeconds: 8, ...projectOver }));
    await expect(run('media_enqueueVideoJob', { prompt: 'An example lighthouse', ...paramsOver }, { projectId: 'cd-1' }))
      .rejects.toMatchObject({ code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED', message: expect.stringMatching(message) });
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

describe('commission style reference images (#8724)', () => {
  // Real files under temp gallery / image-ref roots, so the filename → path
  // resolution the render actually receives is exercised, not stubbed.
  let tempRoot;
  const saved = {};
  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'cd-style-refs-'));
    saved.images = PATHS.images;
    saved.imageRefs = PATHS.imageRefs;
    PATHS.images = join(tempRoot, 'images');
    PATHS.imageRefs = join(tempRoot, 'image-refs');
    mkdirSync(PATHS.images, { recursive: true });
    mkdirSync(PATHS.imageRefs, { recursive: true });
    writeFileSync(join(PATHS.images, 'board-pin.png'), 'x');
    writeFileSync(join(PATHS.imageRefs, 'universe-ref.png'), 'x');
  });
  afterAll(() => {
    PATHS.images = saved.images;
    PATHS.imageRefs = saved.imageRefs;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const styledProject = (extra = {}) => ({
    id: 'cd-1',
    styleReferenceImages: [
      { kind: 'image-ref', filename: 'universe-ref.png', label: 'Universe style reference', origin: 'universe' },
      { kind: 'image', filename: 'board-pin.png', label: 'Pinned image', origin: 'mood-board' },
      // Deleted since the fire (or never synced to this peer) — skipped.
      { kind: 'image', filename: 'gone.png', label: 'Missing', origin: 'mood-board' },
    ],
    ...extra,
  });

  it('conditions a local render on the project style references', async () => {
    getProject.mockResolvedValue(styledProject());
    await run('media_enqueueImageJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params.referenceImagePaths).toEqual([
      join(PATHS.imageRefs, 'universe-ref.png'),
      join(PATHS.images, 'board-pin.png'),
    ]);
  });

  it.each([['one-reference-model', 1], ['no-reference-model', 0]])('attaches only what the saved %s takes: %s', async (modelId, count) => {
    getSettings.mockResolvedValue({ imageGen: { local: { modelId } } });
    getProject.mockResolvedValue(styledProject());
    await run('media_enqueueImageJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params.referenceImagePaths?.length ?? 0).toBe(count);
  });

  it('keeps the references the planner chose itself', async () => {
    getProject.mockResolvedValue(styledProject());
    await run('media_enqueueImageJob', { prompt: 'p', referenceImagePaths: ['/planner/pick.png'] }, { projectId: 'cd-1' });
    expect(enqueued().params.referenceImagePaths).toEqual(['/planner/pick.png']);
  });

  it('leaves a cloud-pinned render unchanged', async () => {
    getSettings.mockResolvedValue({ imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } } });
    getProject.mockResolvedValue(styledProject({ renderBackend: { image: { mode: 'grok' } } }));
    await run('media_enqueueImageJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params.mode).toBe('grok');
    expect(enqueued().params).not.toHaveProperty('referenceImagePaths');
  });

  it('enqueues byte-identical params for a project without style references', async () => {
    getProject.mockResolvedValue({ id: 'cd-1' });
    await run('media_enqueueImageJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({ prompt: 'p' });
  });
});

describe('the look the planner writes for a video', () => {
  it.each([
    ['local', {}, null],
    ['hosted', { videoGen: { fal: { apiKey: 'example-test-key' } } }, { video: { mode: 'fal' } }],
  ])('reaches a %s backend at the end of the prompt', async (_name, settings, pin) => {
    getSettings.mockResolvedValue(settings);
    getProject.mockResolvedValue({ ...projectWithPin(pin), aspectRatio: '9:16', quality: 'standard', targetDurationSeconds: 8 });
    await run('media_enqueueVideoJob', { prompt: 'A fox crosses a field', style: 'Ink wash on rice paper.' }, { projectId: 'cd-1' });
    expect(enqueued().params.prompt).toBe('A fox crosses a field. Ink wash on rice paper.');
    expect(enqueued().params).not.toHaveProperty('style');
  });

  it.each([['  '], [['ink']], [null], ['ink wash']])('leaves the prompt as it is for the style %j', async (style) => {
    getProject.mockResolvedValue(projectWithPin(null));
    await run('media_enqueueVideoJob', { prompt: 'A fox in ink wash', style }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({ prompt: 'A fox in ink wash' });
  });
});

describe('render-backend pin — video (#3135)', () => {
  it('locks a video commission to the form duration instead of a planner beat', async () => {
    getProject.mockResolvedValue({
      id: 'cd-1', aspectRatio: '16:9', quality: 'standard', targetDurationSeconds: 10,
      directive: { constraints: { targetAbility: 'video' } },
    });
    await run('media_enqueueVideoJob', { prompt: 'p', durationSeconds: 5 }, { projectId: 'cd-1' });
    expect(enqueued().params.durationSeconds).toBe(10);
  });

  it('forces a grok pin with the grok discriminator + the semantic in videoMode', async () => {
    getSettings.mockResolvedValue({ imageGen: { grok: { enabled: true, grokPath: '/bin/grok', aspectRatio: '9:16' } } });
    getProject.mockResolvedValue(projectWithPin({ video: { mode: 'grok' } }));
    await run('media_enqueueVideoJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params.mode).toBe('grok');
    // Text-to-video (no source frame) — the semantic never collides with the
    // 'grok' discriminator, which is why they can share the `mode` namespace.
    expect(enqueued().params.videoMode).toBe('text');
    expect(enqueued().params.grokPath).toBe('/bin/grok');
    expect(enqueued().params.aspectRatio).toBe('9:16');
  });

  it('marks a grok video with a source frame as image-to-video', async () => {
    getSettings.mockResolvedValue({ imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } } });
    getProject.mockResolvedValue(projectWithPin({ video: { mode: 'grok' } }));
    await run('media_enqueueVideoJob', { prompt: 'p', sourceImagePath: libraryFrame }, { projectId: 'cd-1' });
    expect(enqueued().params.videoMode).toBe('image');
  });

  it('a local video pin carries only the model id — never a backend name in `mode`', async () => {
    getSettings.mockResolvedValue({ imageGen: {} });
    getProject.mockResolvedValue(projectWithPin({ video: { mode: 'local', modelId: 'pinned-video-model' } }));
    await run('media_enqueueVideoJob', { prompt: 'p', mode: 'fflf' }, { projectId: 'cd-1' });
    // Stamping `mode: 'local'` here would destroy the t2v/i2v semantic and make
    // the runner render text-only, silently dropping the caller's keyframes.
    expect(enqueued().params.mode).toBe('fflf');
    expect(enqueued().params.modelId).toBe('pinned-video-model');
  });

  it('STRIPS a planner-authored BACKEND token from `mode` when the pin says local', async () => {
    // The discriminator and the t2v/i2v semantic share `params.mode`. A leftover
    // 'grok' would dispatch to grok in defiance of the pin; a leftover 'local' is
    // worse than useless — local.js reads an unrecognized non-empty mode as plain
    // text-to-video and would silently ignore the step's sourceImagePath. Dropping
    // the key lets local.js INFER the semantic, which is what an unset mode means.
    getSettings.mockResolvedValue({ imageGen: {} });
    getProject.mockResolvedValue(projectWithPin({ video: { mode: 'local' } }));

    for (const backendToken of ['grok', 'local', 'fal', 'reactor']) {
      await run('media_enqueueVideoJob', { prompt: 'p', mode: backendToken, sourceImagePath: '/tmp/f.png' }, { projectId: 'cd-1' });
      expect(enqueued().params).toEqual({ prompt: 'p', sourceImagePath: '/tmp/f.png' });
    }
  });

  it('degrades a grok video pin to local when the grok toggle is off — and strips the discriminator', async () => {
    getSettings.mockResolvedValue({ imageGen: { grok: { enabled: false } } });
    getProject.mockResolvedValue(projectWithPin({ video: { mode: 'grok' } }));
    await run('media_enqueueVideoJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({ prompt: 'p' });

    // The fallback must also survive a planner that already wrote 'grok', or the
    // disabled-backend degrade would be silently defeated.
    await run('media_enqueueVideoJob', { prompt: 'p', mode: 'grok' }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({ prompt: 'p' });
  });

  it('the pinned local video model beats a planner-authored one', async () => {
    getSettings.mockResolvedValue({ imageGen: {} });
    getProject.mockResolvedValue(projectWithPin({ video: { mode: 'local', modelId: 'pinned-video-model' } }));
    await run('media_enqueueVideoJob', { prompt: 'p', modelId: 'planner-model' }, { projectId: 'cd-1' });
    expect(enqueued().params.modelId).toBe('pinned-video-model');
  });

  it('applies a model-only pin that names no backend', async () => {
    // The scene path reads the model pin unconditionally, so dropping it here
    // (via the no-pin early return) would make the two surfaces render the
    // same commission with different models.
    getSettings.mockResolvedValue({ imageGen: {} });
    getProject.mockResolvedValue(projectWithPin({ video: { modelId: 'pinned-video-model' } }));
    await run('media_enqueueVideoJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({ prompt: 'p', modelId: 'pinned-video-model' });
  });

  it('still passes params through untouched when nothing at all is pinned', async () => {
    // The byte-identical contract: broadening `pinned` to cover a model-only
    // pin must not start perturbing jobs for an unconfigured install.
    getSettings.mockResolvedValue({ imageGen: {} });
    getProject.mockResolvedValue({ id: 'cd-1' });
    await run('media_enqueueVideoJob', { prompt: 'p', durationSeconds: 8 }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({ prompt: 'p', durationSeconds: 8 });
  });

  describe('grok clip length crosses a contract boundary', () => {
    // The local lane derives frames from `durationSeconds`; grok's worker reads
    // `duration` and silently falls back to 6s for anything absent. Without the
    // translation a 10s commission would quietly render a 6s clip.
    beforeEach(() => {
      getSettings.mockResolvedValue({ imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } } });
    });

    it('chains a 30s video commission into two 15s Grok clips', async () => {
      getProject.mockResolvedValue({
        id: 'cd-1',
        aspectRatio: '16:9',
        quality: 'standard',
        targetDurationSeconds: 30,
        renderBackend: { video: { mode: 'grok' } },
        directive: { constraints: { targetAbility: 'video', generation: { videoMode: 'grok', durationMode: 'manual', targetDurationSeconds: 30 } } },
      });
      // The planner may ask for one shorter beat. A video commission still
      // locks the job to the 30s target, which Grok cannot deliver as one clip.
      await run('media_enqueueVideoJob', { prompt: 'p', durationSeconds: 15 }, { projectId: 'cd-1' });
      expect(enqueued().params.duration).toBe(15);
      expect(enqueued().params.chainDurations).toEqual([15, 15]);
      expect(enqueued().params.mode).toBe('grok');
    });

    it('translates the step durationSeconds, rounding up to a deliverable clip', async () => {
      getProject.mockResolvedValue(projectWithPin({ video: { mode: 'grok' } }));
      await run('media_enqueueVideoJob', { prompt: 'p', durationSeconds: 8 }, { projectId: 'cd-1' });
      // 8s isn't deliverable; rounding DOWN to 6 would truncate the beat, and a
      // longer clip costs nothing extra.
      expect(enqueued().params.duration).toBe(10);
    });

    it("falls back to the project's target duration when the step names none", async () => {
      getProject.mockResolvedValue({ id: 'cd-1', targetDurationSeconds: 10, renderBackend: { video: { mode: 'grok' } } });
      await run('media_enqueueVideoJob', { prompt: 'p' }, { projectId: 'cd-1' });
      expect(enqueued().params.duration).toBe(10);
    });

    it('prefers an explicit grok-shaped duration a caller already set', async () => {
      getProject.mockResolvedValue({ id: 'cd-1', targetDurationSeconds: 10, renderBackend: { video: { mode: 'grok' } } });
      await run('media_enqueueVideoJob', { prompt: 'p', duration: 6, durationSeconds: 10 }, { projectId: 'cd-1' });
      expect(enqueued().params.duration).toBe(6);
    });

    it('defaults to the shortest clip when nothing names a length', async () => {
      getProject.mockResolvedValue(projectWithPin({ video: { mode: 'grok' } }));
      await run('media_enqueueVideoJob', { prompt: 'p' }, { projectId: 'cd-1' });
      expect(enqueued().params.duration).toBe(6);
    });
  });

  it('applies the video pin alongside the locked geometry preset', async () => {
    getSettings.mockResolvedValue({ imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } } });
    getProject.mockResolvedValue({
      id: 'cd-1', aspectRatio: '9:16', quality: 'high', targetDurationSeconds: 10,
      renderBackend: { video: { mode: 'grok' } },
    });
    await run('media_enqueueVideoJob', { prompt: 'p', aspectRatio: '16:9' }, { projectId: 'cd-1' });
    // Both forcing steps applied: geometry from the preset, backend from the pin.
    expect(enqueued().params.width).toBe(432);
    expect(enqueued().params.height).toBe(768);
    expect(enqueued().params.mode).toBe('grok');
  });

  it('an image-only pin does not touch a video enqueue (and vice versa)', async () => {
    getSettings.mockResolvedValue({ imageGen: { grok: { enabled: true, grokPath: '/bin/grok' } } });
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'grok' } }));
    await run('media_enqueueVideoJob', { prompt: 'p' }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({ prompt: 'p' });
  });
});

describe('audio enqueues', () => {
  it('tags a general project music bed without reading settings', async () => {
    await run('media_enqueueAudioJob', { prompt: 'a mournful synth score' }, { projectId: 'cd-1' });
    expect(enqueued().params.creativeDirectorMusicBed).toEqual({ projectId: 'cd-1' });
    expect(getProject).toHaveBeenCalledTimes(1);
    expect(getSettings).not.toHaveBeenCalled();
  });

  describe('of a commission without taste', () => {
    const hosted = musicEngine('gemini-web', 300, { hosted: true });
    const commission = (targetAbility, targetDurationSeconds, durationMode) => getProject.mockResolvedValue({
      id: 'cd-1', targetDurationSeconds, directive: { constraints: { targetAbility, generation: { durationMode } } },
    });
    afterEach(() => { musicEngines = [musicgen, acestep]; });
    const planned = { prompt: 'a mournful synth score', engine: 'gemini-web', modelId: 'planner-model', repo: 'planner/repo', durationSec: 40 };

    it.each([
      ['a long track goes to the engine that can make it', 'music', 180, undefined, [musicgen, hosted, acestep], 'acestep', 180],
      ['a short track stays on the first engine', 'music', 20, undefined, [musicgen, acestep], 'musicgen', 20],
      ['the only installed engine makes its longest track', 'music', 180, undefined, [musicgen, hosted], 'musicgen', 30],
      ['an engine that is not installed is passed over', 'music', 20, undefined, [musicEngine('musicgen', 30, { runtimeReady: false }), acestep], 'acestep', 20],
      ['the bed of a music video', 'music-video', 60, 'manual', [musicgen, acestep], 'acestep', 60],
      ['the bed of a music video whose length the planner chose', 'music-video', 10, 'auto', [musicgen, acestep], 'acestep', 40],
    ])('%s', async (_what, ability, seconds, durationMode, engines, id, durationSec) => {
      musicEngines = engines;
      commission(ability, seconds, durationMode);
      await run('media_enqueueAudioJob', planned, { projectId: 'cd-1', targetAbility: ability });
      expect(enqueued().params).toEqual({
        prompt: 'a mournful synth score', engine: id, modelId: `${id}-model`, durationSec, creativeDirectorMusicBed: { projectId: 'cd-1' },
      });
    });

    it('queues nothing on a hosted engine nobody picked', async () => {
      musicEngines = [hosted];
      commission('music', 20);
      await expect(run('media_enqueueAudioJob', planned, { projectId: 'cd-1' })).rejects.toThrow('not ready on this machine');
      expect(enqueueJob).not.toHaveBeenCalled();
    });
  });

  it('authoritatively applies a taste commission recipe and configured renderer', async () => {
    getCommissionMusicContextForProject.mockResolvedValue({
      commissionId: 'commission-example',
      runId: 'run-example',
      prompt: 'Bounded taste directive with original-work constraints',
      tasteRecipe: { version: 1, sourceHash: 'example-hash' },
      musicGeneration: { engine: 'acestep', modelId: 'example-model', repo: 'example/model', durationSec: 45 },
    });
    await run('media_enqueueAudioJob', {
      prompt: 'planner guess', engine: 'musicgen', modelId: 'wrong', durationSec: 5, durationMode: 'auto',
    }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({
      prompt: 'Bounded taste directive with original-work constraints',
      engine: 'acestep', modelId: 'example-model', repo: 'example/model', durationSec: 45,
      creativeDirectorMusicBed: { projectId: 'cd-1' },
      provenance: {
        kind: 'creative-commission-music-taste', commissionId: 'commission-example', runId: 'run-example',
        recipeVersion: 1, sourceHash: 'example-hash',
      },
    });
  });

  it('fails closed when local taste provenance cannot be resolved', async () => {
    getCommissionMusicContextForProject.mockRejectedValueOnce(new Error('commission store unavailable'));
    await expect(run('media_enqueueAudioJob', {
      prompt: 'planner guess', engine: 'musicgen', modelId: 'planner-model', durationSec: 5,
    }, { projectId: 'cd-1' })).rejects.toThrow('commission store unavailable');
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('fails closed when a taste run lost its bounded authoritative prompt', async () => {
    getCommissionMusicContextForProject.mockResolvedValueOnce({
      commissionId: 'commission-example', runId: 'run-example', prompt: null,
      tasteRecipe: { version: 1, sourceHash: 'example-hash' },
      musicGeneration: { engine: 'acestep', modelId: 'example-model', durationSec: 45 },
    });
    await expect(run('media_enqueueAudioJob', { prompt: 'planner guess' }, { projectId: 'cd-1' }))
      .rejects.toThrow('taste-commission-prompt-unavailable');
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

// #4348 — unattended jobs route to a peer only because THIS instance's settings
// say so. The planner never names a peer, so these assertions are all about
// what reaches the queue when `federation.mediaRouting` is (and is not) set.
describe('federated default provider routing (#4348)', () => {
  const route = { peerId: 'peer-1', engine: 'comfy', modelId: 'sdxl-remote' };
  const routedSettings = (mediaRouting) => ({ federation: { mediaRouting } });

  beforeEach(() => {
    prepareRemoteMediaJob.mockReset();
    prepareRemoteMediaJob.mockImplementation(async ({ peerId, kind, request }) => ({
      peer: { id: peerId, name: 'Render Box', host: 'render-box.tailnet-example.ts.net' },
      request,
      remoteMedia: { wireVersion: 1, peerId, reconcile: false, cancelRequested: false, request },
    }));
  });

  it('renders locally, with its prompt intact, when no route is configured', async () => {
    getSettings.mockResolvedValue({});
    await run('media_enqueueImageJob', { prompt: 'a lighthouse' }, { projectId: 'cd-1' });
    expect(prepareRemoteMediaJob).not.toHaveBeenCalled();
    expect(enqueued().params.prompt).toBe('a lighthouse');
    expect(enqueued().params).not.toHaveProperty('remoteMedia');
  });

  it('routes an image job to the configured peer without the planner naming one', async () => {
    getSettings.mockResolvedValue(routedSettings({ image: route }));
    await run('media_enqueueImageJob', { prompt: 'a lighthouse', modelId: 'local-sdxl' }, { projectId: 'cd-1' });
    expect(prepareRemoteMediaJob).toHaveBeenCalledWith(expect.objectContaining({ peerId: 'peer-1', kind: 'image' }));
    const { params } = enqueued();
    // The prompt rides ONLY inside the versioned marker, so a build that cannot
    // read `remoteMedia` fails closed instead of re-rendering on local hardware.
    expect(params.prompt).toBe('');
    expect(params.remoteMedia.request.prompt).toBe('a lighthouse');
    // The route's model wins: a peer advertises its own ids, not the planner's.
    expect(params.modelId).toBe('sdxl-remote');
  });

  it('routes a render pinned to local on a machine with no local runtime', async () => {
    getSettings.mockResolvedValue(routedSettings({ image: route }));
    getProject.mockResolvedValue(projectWithPin({ image: { mode: 'local', modelId: 'pinned-model' } }));
    await run('media_enqueueImageJob', { prompt: 'a lighthouse' }, { projectId: 'cd-1' });
    expect(enqueued().params.remoteMedia.request.prompt).toBe('a lighthouse');
    expect(enqueued().params.modelId).toBe('sdxl-remote');
  });

  it('keeps the owner tag so a routed render stays attributable to its project', async () => {
    getSettings.mockResolvedValue(routedSettings({ image: route }));
    await run('media_enqueueImageJob', { prompt: 'a lighthouse' }, { projectId: 'cd-1' });
    expect(enqueued().owner).toBe('creative-director:cd-1');
  });

  it('routes a video job independently of the image route', async () => {
    getSettings.mockResolvedValue(routedSettings({ video: { ...route, modelId: 'wan-remote' } }));
    await run('media_enqueueVideoJob', { prompt: 'a drifting balloon' }, { projectId: 'cd-1' });
    expect(prepareRemoteMediaJob).toHaveBeenCalledWith(expect.objectContaining({ kind: 'video' }));
    expect(enqueued().params.modelId).toBe('wan-remote');
  });

  it('leaves audio local — free-form music prompts cannot cross the wire', async () => {
    getSettings.mockResolvedValue(routedSettings({ audio: route, image: route }));
    await run('media_enqueueAudioJob', { prompt: 'a warm ambient bed' });
    expect(prepareRemoteMediaJob).not.toHaveBeenCalled();
    expect(enqueued().params.prompt).toBe('a warm ambient bed');
  });

  it('fails the enqueue rather than silently burning local GPU when the peer is busy', async () => {
    getSettings.mockResolvedValue(routedSettings({ image: route }));
    prepareRemoteMediaJob.mockRejectedValue(
      Object.assign(new Error('Media provider is at capacity'), { code: 'MEDIA_PROVIDER_BUSY' }),
    );
    await expect(run('media_enqueueImageJob', { prompt: 'a lighthouse' }, { projectId: 'cd-1' }))
      .rejects.toThrow('Media provider is at capacity');
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

describe('routed video keeps the controls its guard inspects (#4348)', () => {
  const route = { peerId: 'peer-1', engine: 'comfy', modelId: 'wan-remote' };

  // reconcileVideoParamsWithModel snaps a job onto the LOCAL model's catalog and
  // DELETES controls that model doesn't support. For a routed job the local
  // model isn't the one rendering, and a dropped disableAudio is invisible to
  // the route's own guard — which would then ship a job the peer renders WITH
  // audio, the exact opposite of what was asked for.
  it('does not snap a routed job onto the local model, so disableAudio still reaches the guard', async () => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { video: route } } });
    getProject.mockResolvedValue({
      id: 'cd-1', aspectRatio: '16:9', quality: 'standard', targetDurationSeconds: 10,
      modelId: 'minimax-h3-example',
    });

    await expect(run('media_enqueueVideoJob', { prompt: 'p', disableAudio: true }, { projectId: 'cd-1' }))
      .rejects.toMatchObject({ code: 'MEDIA_PROVIDER_INPUT_UNSUPPORTED' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('still reconciles against the local model when nothing is routed', async () => {
    getSettings.mockResolvedValue({});
    getProject.mockResolvedValue({
      id: 'cd-1', aspectRatio: '16:9', quality: 'standard', targetDurationSeconds: 10,
    });

    await run('media_enqueueVideoJob', { prompt: 'p', disableAudio: true }, { projectId: 'cd-1' });
    expect(enqueued().params.disableAudio).toBe(true);
  });
});


describe('cloud video pins reach the queue without local model reconciliation', () => {
  const cloudProject = (video) => ({
    ...projectWithPin({ video }),
    aspectRatio: '9:16', quality: 'standard', targetDurationSeconds: 8,
    modelId: 'local-project-model',
  });

  it('preserves Reactor duration, portrait canvas and starting frame despite planner backend guesses', async () => {
    getSettings.mockResolvedValue({
      videoGen: { reactor: { apiKey: 'example-test-key' } },
      renderDefaults: { 'creative-agent': { videoModel: 'local-default-model' } },
    });
    getProject.mockResolvedValue(cloudProject({ mode: 'reactor' }));
    await run('media_enqueueVideoJob', {
      prompt: 'An example lighthouse', mode: 'grok', modelId: 'local-planner-model',
      sourceImagePath: libraryFrame, durationSeconds: 8, negativePrompt: '',
    }, { projectId: 'cd-1' });

    const { params } = enqueued();
    expect(params).toMatchObject({
      mode: 'reactor', videoMode: 'image', seconds: 8, aspect: '9:16',
      sourceImagePath: libraryFrame,
    });
    expect(params.height).toBeGreaterThan(params.width);
    for (const key of ['modelId', 'pythonPath', 'numFrames', 'fps', 'steps', 'apiKey', 'settings']) {
      expect(params).not.toHaveProperty(key);
    }
  });

  it('refuses a planner-authored negative prompt on Reactor before enqueue', async () => {
    getSettings.mockResolvedValue({ videoGen: { reactor: { apiKey: 'example-test-key' } } });
    getProject.mockResolvedValue(cloudProject({ mode: 'reactor' }));

    await expect(run('media_enqueueVideoJob', {
      prompt: 'An example lighthouse', negativePrompt: 'fog, crowds',
    }, { projectId: 'cd-1' })).rejects.toMatchObject({
      code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED', message: expect.stringMatching(/reactor.*a negative prompt/),
    });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('refuses a prompt that is too long for Reactor with its look, so the planner can shorten it', async () => {
    getSettings.mockResolvedValue({ videoGen: { reactor: { apiKey: 'example-test-key' } } });
    getProject.mockResolvedValue(cloudProject({ mode: 'reactor' }));
    await expect(run('media_enqueueVideoJob', { prompt: 'x'.repeat(790), style: 'Ink wash on rice paper.' }, { projectId: 'cd-1' })).rejects.toThrow(/815 characters.*at most 800/);
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  // 'Ink.' and the space before it are 5 characters; "\nAvoid: fog" is 11 more on a model without a field for it.
  it.each([
    ['fal.ai default text', { mode: 'fal' }, {}, 2000 - 5, /2001 characters\. MiniMax Hailuo-02 Standard \(text\) on fal\.ai takes at most 2000/],
    ['fal.ai with an "Avoid:" clause', { mode: 'fal' }, { negativePrompt: 'fog' }, 2000 - 5 - 11, /negative prompt together are 2001 characters/],
    ['Runway default', { mode: 'runway' }, { negativePrompt: 'fog' }, 1000 - 5 - 11, /1001 characters\. Runway Gen-4\.5 on Runway takes at most 1000/],
    ['Runway with a field of its own', { mode: 'runway', modelId: 'veo3.1' }, { negativePrompt: 'fog' }, 1000 - 5, /1001 characters\. Veo 3\.1 on Runway/],
  ])('refuses a prompt one character over the limit of %s and queues one at it', async (_case, pin, extra, fits, message) => {
    getSettings.mockResolvedValue({ videoGen: { fal: { apiKey: 'example-test-key' }, runway: { apiKey: 'example-test-key' } } });
    getProject.mockResolvedValue(cloudProject(pin));
    const enqueue = (length) => run('media_enqueueVideoJob', { prompt: `${'x'.repeat(length - 1)}.`, style: 'Ink.', ...extra }, { projectId: 'cd-1' });
    await expect(enqueue(fits + 1)).rejects.toMatchObject({ code: 'VIDEO_PROMPT_TOO_LONG', message: expect.stringMatching(message) });
    expect(enqueueJob).not.toHaveBeenCalled();
    await enqueue(fits);
    expect(enqueued().params.mode).toBe(pin.mode);
  });

  it.each([
    ['a local model', null],
    ['a hosted model without a known limit', { mode: 'fal', modelId: 'bytedance/seedance-2.5/text-to-video' }],
    ['a hosted model PortOS does not list', { mode: 'fal', modelId: 'example/unlisted' }],
  ])('queues a long prompt for %s', async (_case, pin) => {
    getSettings.mockResolvedValue({ videoGen: { fal: { apiKey: 'example-test-key' } } });
    getProject.mockResolvedValue(cloudProject(pin));
    await run('media_enqueueVideoJob', { prompt: 'x'.repeat(5000) }, { projectId: 'cd-1' });
    expect(enqueued().params.prompt).toHaveLength(5000);
  });

  it('preserves Reactor native continuation parameters', async () => {
    getSettings.mockResolvedValue({ videoGen: { reactor: { apiKey: 'example-test-key' } } });
    getProject.mockResolvedValue(projectWithPin({ video: { mode: 'reactor' } }));
    await run('media_enqueueVideoJob', {
      prompt: 'Continue the example shot', continueFromClipId: 'example-clip', seconds: 9,
      aspect: '4:3', seed: 0,
    }, { projectId: 'cd-1' });
    expect(enqueued().params).toMatchObject({ mode: 'reactor', continueFromClipId: 'example-clip', seconds: 9, aspect: '4:3', seed: 0 });
  });

  it('uses the fal endpoint pin without borrowing a local model or dropping the clip duration', async () => {
    getSettings.mockResolvedValue({
      videoGen: { fal: { apiKey: 'example-test-key' } },
      renderDefaults: { 'creative-agent': { videoModel: 'local-default-model' } },
    });
    getProject.mockResolvedValue(cloudProject({ mode: 'fal', modelId: 'fal-ai/example/text-to-video' }));
    await run('media_enqueueVideoJob', { prompt: 'An example scene', modelId: 'local-planner-model' }, { projectId: 'cd-1' });
    expect(enqueued().params).toMatchObject({ mode: 'fal', videoMode: 'text', modelId: 'fal-ai/example/text-to-video', duration: 8 });
    expect(enqueued().params).not.toHaveProperty('numFrames');
  });

  it('lets fal choose its image model when only the backend is pinned globally', async () => {
    getSettings.mockResolvedValue({
      videoGen: { mode: 'fal', fal: { apiKey: 'example-test-key' } },
      renderDefaults: { 'creative-agent': { videoModel: 'local-default-model' } },
    });
    getProject.mockResolvedValue(cloudProject(null));
    await run('media_enqueueVideoJob', { prompt: 'An example scene', modelId: 'local-planner-model', sourceImagePath: libraryFrame }, { projectId: 'cd-1' });
    expect(enqueued().params).toMatchObject({ mode: 'fal', videoMode: 'image', duration: 8 });
    expect(enqueued().params).not.toHaveProperty('modelId');
  });

  it('does not reuse a fal endpoint model when a legacy unavailable pin falls back to local', async () => {
    vi.stubEnv('FAL_KEY', '');
    getSettings.mockResolvedValue({ renderDefaults: { 'creative-agent': { videoModel: 'example-local-model' } } });
    getProject.mockResolvedValue(projectWithPin({ video: { mode: 'fal', modelId: 'fal-ai/example/text-to-video' } }));
    await run('media_enqueueVideoJob', { prompt: 'An example scene', mode: 'fal' }, { projectId: 'cd-1' });
    expect(enqueued().params).toEqual({ prompt: 'An example scene', modelId: 'example-local-model' });
  });

  it.each([
    { mode: 'fflf', keyframes: [{ frame: 0, filename: 'example.png' }] },
    { mode: 'reactor', videoMode: 'a2v', audioFilePath: '/tmp/example.wav' },
    { mode: 'text', disableAudio: true },
    { mode: 'text', batchSize: 2 },
    { mode: 'image', sourceImagePath: 'example-frame.png', loras: [{ path: '/tmp/example.safetensors', scale: 1 }] },
  ])('rejects unsupported cloud conditioning before enqueue: %j', async (params) => {
    getSettings.mockResolvedValue({ videoGen: { reactor: { apiKey: 'example-test-key' } } });
    getProject.mockResolvedValue(cloudProject({ mode: 'reactor' }));
    await expect(run('media_enqueueVideoJob', { prompt: 'An example scene', ...params }, { projectId: 'cd-1' }))
      .rejects.toMatchObject({ code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

describe('commission reference stages', () => {
  const image = 'media_enqueueImageJob';
  const video = 'media_enqueueVideoJob';
  const ctx = { projectId: 'cd-1', targetAbility: 'image' };
  const project = stepId => ({
    id: 'cd-1', commissionId: 'commission-1', status: 'rendering', aspectRatio: '9:16', quality: 'standard', targetDurationSeconds: 6,
    directive: { constraints: { targetAbility: 'video' } },
    renderBackend: { video: { mode: 'local', modelId: 'example-open' } },
    commissionProduction: {
      openingFrame: true, castFiled: true, subjects: [{ type: 'character', sheet: true, ingredientId: 'cat-chr-1' }],
      references: { mode: 'local', modelId: 'one-reference-model' }, castSheets: { mode: 'local', modelId: 'target-model' },
    },
    plan: { steps: ['sheet-1', 'opening-frame', 'render-1'].map(id => ({
      stepId: id, status: id === stepId ? 'running' : 'done', result: { jobId: id, filename: 'example-frame.png' },
    })) },
  });

  it('renders a cast sheet with its own pin, then passes the pixels into the opening frame and the opening frame into the video', async () => {
    getProject.mockResolvedValue(project('sheet-1'));
    await run(image, { prompt: 'Character sheet' }, { ...ctx, commissionStepId: 'sheet-1' });
    expect(enqueued().params).toMatchObject({ modelId: 'target-model', catalogAttach: { ingredientId: 'cat-chr-1', role: 'sheet:single' } });
    getProject.mockResolvedValue(project('opening-frame'));
    await run(image, { prompt: 'First instant' }, { ...ctx, commissionStepId: 'opening-frame' });
    expect(enqueued().params).toMatchObject({ modelId: 'one-reference-model', referenceImagePaths: [libraryFrame] });
    expect(enqueued().params.height).toBeGreaterThan(enqueued().params.width);
    expect(enqueued().params.catalogAttach).toBeUndefined();
    getProject.mockResolvedValue(project('render-1'));
    await run(video, { prompt: 'They depart' }, { ...ctx, targetAbility: 'video', commissionStepId: 'render-1' });
    expect(enqueued().params).toMatchObject({ mode: 'image', modelId: 'example-open', sourceImagePath: libraryFrame });
  });

  it('uses the selected hosted image and clip models and refuses to reroute a disabled reference backend', async () => {
    const p = project('sheet-1');
    p.commissionProduction.castSheets = { mode: 'runway', modelId: 'gen4_image_turbo' };
    getProject.mockResolvedValue(p);
    await expect(run(image, { prompt: 'Portrait' }, { ...ctx, commissionStepId: 'sheet-1' })).rejects.toThrow(/unavailable/);
    expect(enqueueJob).not.toHaveBeenCalled();
    getSettings.mockResolvedValue({ imageGen: { runway: { enabled: true, model: 'gen4_image' } },
      videoGen: { runway: { apiKey: 'example-test-key' } } });
    await run(image, { prompt: 'Portrait' }, { ...ctx, commissionStepId: 'sheet-1' });
    expect(enqueued().params).toMatchObject({ mode: 'runway', model: 'gen4_image_turbo' });
    getProject.mockResolvedValue({ ...project('render-1'), renderBackend: { video: { mode: 'runway', modelId: 'gen4.5' } } });
    await run(video, { prompt: 'They depart' }, { ...ctx, targetAbility: 'video', commissionStepId: 'render-1' });
    expect(enqueued().params).toMatchObject({ mode: 'runway', modelId: 'gen4.5', videoMode: 'image', sourceImagePath: libraryFrame });
  });

  it('never spends on a text-only replacement for a missing opening frame', async () => {
    const p = project('render-1');
    p.plan.steps[1].result.filename = 'missing.png';
    getProject.mockResolvedValue(p);
    await expect(run(video, { prompt: 'P' }, { ...ctx, commissionStepId: 'render-1' })).rejects.toThrow(/opening-frame/);
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});
