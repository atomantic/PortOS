import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { prepareFableLoomImageParams } from '../imageGen/fableLoomParams.js';
import { initFableLoomSceneImageHook, __testing as sceneImageHookTesting } from '../fableLoomSceneImageHook.js';
import { initFableLoomSceneVideoHook, __testing as sceneVideoHookTesting } from '../fableLoomSceneVideoHook.js';
import { withPlaybackClip } from '../../lib/fableLoom/fableLoomClips.js';
import { HOLD_LOOP_ADDITION } from '../../lib/fableLoom/fableLoomVisualPrompts.js';
import { fableLoomRunEvents } from './runEvents.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { resolveImageCleaners } from '../../lib/image/imageCleanDefaults.js';
import { CLOUD_IMAGE_GEN_MODES, VIDEO_GEN_MODES } from '../../lib/generationModes.js';
import { RUNWAY_IMAGE_MODEL_IDS } from '../../lib/runwayImageModels.js';
import { FAL_IMAGE_MODEL_IDS } from '../../lib/falImageModels.js';
import { HIGGSFIELD_IMAGE_MODEL_IDS } from '../../lib/higgsfieldImageModels.js';
import { GOOGLE_IMAGE_MODEL_IDS } from '../../lib/googleImageModels.js';
import { DEFAULT_REGISTRY } from '../../lib/mediaModels/catalogDefaults.js';
import {
  _resetProductionBatchRuns,
  cancelEpisodeProductionBatch,
  getEpisodeProductionBatch,
  getLatestEpisodeProductionBatch,
  planEpisodeProduction,
  reviewEpisodeContinuity,
  resumeEpisodeProductionBatch,
  startEpisodeProductionBatch,
} from './production.js';
import * as records from './records.js';
import * as universeBuilder from '../universeBuilder.js';
import { ERR_NOT_FOUND, universeError } from '../universeBuilder/sanitize.js';
import { getSeries } from '../pipeline/series.js';
import { ERR_NOT_FOUND as SERIES_NOT_FOUND } from '../pipeline/seriesSanitize.js';
import * as voiceProfiles from '../voice/profiles.js';
import * as loras from '../loras.js';

const queueMocks = vi.hoisted(() => {
  const listeners = new Map();
  const mediaJobEvents = {
    on: vi.fn((event, handler) => {
      const handlers = listeners.get(event) || [];
      handlers.push(handler);
      listeners.set(event, handlers);
    }),
    off: vi.fn((event, handler) => {
      listeners.set(event, (listeners.get(event) || []).filter((listener) => listener !== handler));
    }),
    emit: (event, payload) => {
      for (const handler of listeners.get(event) || []) handler(payload);
    },
  };
  return { enqueueJob: vi.fn(), cancelJob: vi.fn(), listQueueJobs: () => [], mediaJobEvents,
    listJobs: vi.fn(() => []), checkRemoteRequestAgain: vi.fn(), canCheckAgain: (job) => job.status === 'failed' && Boolean(job.remoteRequest) };
});
const settingsMocks = vi.hoisted(() => ({ getSettings: vi.fn() }));
const mediaModelMocks = vi.hoisted(() => ({
  getImageModels: vi.fn(),
  isEditOnly: vi.fn(),
}));
const imagePrepareMocks = vi.hoisted(() => ({
  selectLocalImageModelFromSettings: vi.fn(),
  resolveLocalImageModel: vi.fn(),
}));
const imageSidecarMocks = vi.hoisted(() => ({
  readImageSidecar: vi.fn(async () => ({ metadata: {} })),
}));
const videoModelMocks = vi.hoisted(() => ({
  DEFAULT_NUM_FRAMES: 16,
  defaultVideoModelId: vi.fn(),
  listVideoModels: vi.fn(),
  resolveVideoModel: vi.fn(),
}));
const videoHistoryMocks = vi.hoisted(() => ({ loadHistory: vi.fn() }));
const visualConditioningMocks = vi.hoisted(() => ({
  compileFableLoomVisualRequest: vi.fn(),
  fableLoomImageCapabilities: vi.fn(),
  fableLoomVideoCapabilities: vi.fn(),
}));

vi.mock('./records.js');
vi.mock('../universeBuilder.js');
vi.mock('../pipeline/series.js', () => ({ getSeries: vi.fn() }));
vi.mock('../voice/profiles.js');
vi.mock('../loras.js');
vi.mock('../settings.js', () => settingsMocks);
vi.mock('../../lib/mediaModels.js', () => mediaModelMocks);
vi.mock('../imageGen/prepareParams.js', async (original) => ({ ...await original(), ...imagePrepareMocks }));
vi.mock('../imageGen/local.js', () => imageSidecarMocks);
vi.mock('../videoGen/local.js', () => videoModelMocks);
vi.mock('../videoGen/history.js', () => videoHistoryMocks);
vi.mock('../mediaJobQueue/index.js', () => queueMocks);
vi.mock('./visualConditioning.js', () => visualConditioningMocks);

const snapshots = [];
const recordSnapshot = run => snapshots.push(run);
beforeEach(() => { snapshots.length = 0; fableLoomRunEvents.on('production', recordSnapshot); });
afterEach(() => { fableLoomRunEvents.off('production', recordSnapshot); });

describe('fableLoom production service', () => {
  // Hosted jobs only send a start frame the image library really holds.
  const suiteImages = PATHS.images;
  let imagesDir;
  let libraryFrame;
  beforeAll(async () => {
    imagesDir = await mkdtemp(join(tmpdir(), 'fableloom-production-'));
    PATHS.images = imagesDir;
    libraryFrame = join(imagesDir, 'example-frame.png');
    await writeFile(libraryFrame, 'synthetic image fixture');
  });
  afterAll(async () => {
    PATHS.images = suiteImages;
    await rm(imagesDir, { recursive: true, force: true });
  });

  const sampleLoom = {
    id: 'loom-1',
    name: 'Test Loom',
    universeId: 'univ-1',
    episodes: [
      {
        id: 'ep-1',
        title: 'Episode 1',
        startNodeId: 'node-1',
        storyOutline: {
          version: 1,
          startKey: 'node-1',
          scenes: [
            {
              key: 'node-1', title: 'Node 1', summary: 'The hero reaches the threshold.',
              playbackMode: 'cut', audienceConnection: 'disconnected', protagonistPresence: 'onscreen',
              isEnding: false, transitions: [{ targetKey: 'node-2', intent: 'Go forward' }],
            },
            {
              key: 'node-2', title: 'Node 2', summary: 'The choice opens a way forward.',
              playbackMode: 'cut', audienceConnection: 'disconnected', protagonistPresence: 'onscreen',
              isEnding: true, endingLabel: 'Forward', transitions: [],
            },
          ],
          validation: { status: 'valid', issues: [] },
        },
        nodes: [
          {
            id: 'node-1',
            title: 'Node 1',
            prose: 'Opening scene prose.',
            imagePrompt: 'Visual prompt 1',
            videoPrompt: 'Video prompt 1',
            playbackMode: 'cut',
            audienceConnection: 'disconnected',
            protagonistPresence: 'onscreen',
            isEnding: false,
            transitions: [{ id: 'tr-1', targetNodeId: 'node-2', intent: 'Go forward' }],
          },
          {
            id: 'node-2',
            title: 'Node 2',
            prose: 'Second scene prose.',
            imagePrompt: 'Visual prompt 2',
            videoPrompt: 'Video prompt 2',
            playbackMode: 'cut',
            audienceConnection: 'disconnected',
            protagonistPresence: 'onscreen',
            isEnding: true,
            endingLabel: 'Forward',
            transitions: [],
          },
        ],
      },
    ],
  };

  const sampleUniverse = {
    id: 'univ-1',
    characters: [{ id: 'char-1', name: 'Hero', wardrobes: [{ id: 'w-1' }] }],
    places: [],
    objects: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    _resetProductionBatchRuns();
    records.getLoom.mockResolvedValue(sampleLoom);
    records.findEpisode.mockImplementation((loom, epId) => loom.episodes.find((e) => e.id === epId));
    universeBuilder.getUniverse.mockResolvedValue(sampleUniverse);
    voiceProfiles.listVoiceProfiles.mockResolvedValue([]);
    loras.listLoras.mockResolvedValue([]);
    settingsMocks.getSettings.mockResolvedValue({ imageGen: { local: {} }, videoGen: {} });
    const imageModel = {
      id: 'image-model', revision: 'image-revision-1', runner: 'flux2',
      hardwareCompatibility: { state: 'ready', reasons: [] },
    };
    mediaModelMocks.getImageModels.mockReturnValue([imageModel]);
    mediaModelMocks.isEditOnly.mockReturnValue(false);
    imagePrepareMocks.selectLocalImageModelFromSettings.mockReturnValue(imageModel);
    imagePrepareMocks.resolveLocalImageModel.mockReturnValue({ pythonPath: null, selectedModel: imageModel });
    videoModelMocks.defaultVideoModelId.mockReturnValue('video-model');
    const videoModel = {
      id: 'video-model',
      supportedModes: ['text', 'image'],
      defaultWidth: 1024,
      defaultHeight: 576,
      defaultFrames: 16,
      steps: 30,
      guidance: 4,
      revision: 'video-revision-1',
    };
    videoModelMocks.listVideoModels.mockReturnValue([videoModel]);
    videoModelMocks.resolveVideoModel.mockReturnValue(videoModel);
    videoHistoryMocks.loadHistory.mockResolvedValue([]);
    visualConditioningMocks.compileFableLoomVisualRequest.mockResolvedValue(null);
    visualConditioningMocks.fableLoomImageCapabilities.mockReturnValue({
      kind: 'image', backend: 'local', modelId: 'image-model', referenceRoles: [], referenceBudget: 0,
    });
    visualConditioningMocks.fableLoomVideoCapabilities.mockReturnValue({
      kind: 'video', backend: 'local', modelId: 'video-model', referenceRoles: [], referenceBudget: 0,
    });
    imageSidecarMocks.readImageSidecar.mockReset();
    imageSidecarMocks.readImageSidecar.mockResolvedValue({ metadata: {} });
    queueMocks.listJobs.mockReturnValue([]);
    let nextJobId = 1;
    queueMocks.enqueueJob.mockImplementation(() => ({ jobId: `job-${nextJobId++}`, position: 1, status: 'queued' }));
    queueMocks.cancelJob.mockResolvedValue({ ok: true, status: 'canceled' });
  });

  // The opening scene offers a choice between two endings.
  const decisionLoom = () => {
    const loom = structuredClone(sampleLoom);
    const [episode] = loom.episodes;
    episode.nodes[0].playbackMode = 'decision';
    episode.nodes[0].transitions.push({ id: 'tr-2', targetNodeId: 'node-3', intent: 'Turn back' });
    episode.nodes.push({ ...episode.nodes[1], id: 'node-3', title: 'Node 3', endingLabel: 'Back' });
    const [opening, ending] = episode.storyOutline.scenes;
    opening.playbackMode = 'decision';
    opening.transitions.push({ targetKey: 'node-3', intent: 'Turn back' });
    episode.storyOutline.scenes.push({ ...ending, key: 'node-3', title: 'Node 3', endingLabel: 'Back' });
    return loom;
  };

  // Completes every queued job until the batch is over.
  const finishBatch = (run) => vi.waitFor(() => {
    for (const asset of run.assets.filter(({ status }) => status === 'queued')) {
      queueMocks.mediaJobEvents.emit('completed', {
        id: asset.jobId, result: { filename: asset.type === 'image' ? `${asset.nodeId}.png` : `${asset.jobId}.mp4` },
      });
    }
    expect(run.status).toBe('completed');
  });

  it('plans episode production with topological asset enumeration', async () => {
    const plan = await planEpisodeProduction('loom-1', 'ep-1');
    expect(plan.totalNodes).toBe(2);
    expect(plan.reachableNodeCount).toBe(2);
    expect(plan.plannedAssets.length).toBeGreaterThan(0);
    expect(plan.plannedAssets.some((a) => a.id === 'asset-node-1-still')).toBe(true);
    expect(plan.plannedAssets.some((a) => a.id === 'asset-node-2-still')).toBe(true);
    expect(plan.seriesStoryReadiness.stats.ready).toBe(true);
    expect(plan.renderOptions).toMatchObject({
      formatId: 'landscape-16-9', aspectRatio: '16:9', width: 1024, height: 576,
    });
  });

  it('uses the loom render preferences when a production run has no overrides', async () => {
    const preferredLoom = structuredClone(sampleLoom);
    preferredLoom.renderSettings = {
      formatId: 'square-1-1',
      imageMode: 'local',
      imageModel: 'image-model',
      videoMode: 'grok',
      effort: 'high',
    };
    records.getLoom.mockResolvedValueOnce(preferredLoom);

    const plan = await planEpisodeProduction('loom-1', 'ep-1');

    expect(plan.renderOptions).toMatchObject({
      formatId: 'square-1-1',
      aspectRatio: '1:1',
      width: 1024,
      height: 1024,
      imageMode: 'local',
      imageModel: 'image-model',
      videoMode: 'grok',
      videoModel: null,
      effort: 'high',
    });
  });

  it('flags an existing portrait storyboard and its clips for landscape regeneration', async () => {
    const portraitLoom = structuredClone(sampleLoom);
    portraitLoom.episodes[0].nodes[0].image = 'portrait.png';
    portraitLoom.episodes[0].nodes[0].videoHistoryId = 'portrait-video';
    records.getLoom.mockResolvedValueOnce(portraitLoom);
    imageSidecarMocks.readImageSidecar.mockResolvedValueOnce({
      metadata: { width: 576, height: 1024 },
    });

    const plan = await planEpisodeProduction('loom-1', 'ep-1');

    expect(plan.formatMismatches).toEqual([expect.objectContaining({
      nodeId: 'node-1',
      actualWidth: 576,
      actualHeight: 1024,
      expectedAspectRatio: '16:9',
    })]);
    expect(plan.plannedAssets.find((asset) => asset.id === 'asset-node-1-still')).toMatchObject({
      status: 'ready',
      formatMismatch: expect.objectContaining({ expectedWidth: 1024, expectedHeight: 576 }),
    });
    expect(plan.plannedAssets.find((asset) => asset.id === 'asset-node-1-video-entry')).toMatchObject({
      status: 'ready',
      formatMismatch: expect.objectContaining({ expectedAspectRatio: '16:9' }),
    });
  });

  it('inspects existing video dimensions even when the storyboard already matches', async () => {
    const portraitVideoLoom = structuredClone(sampleLoom);
    portraitVideoLoom.episodes[0].nodes[0].image = 'landscape.png';
    portraitVideoLoom.episodes[0].nodes[0].videoHistoryId = 'portrait-video';
    records.getLoom.mockResolvedValueOnce(portraitVideoLoom);
    imageSidecarMocks.readImageSidecar.mockResolvedValueOnce({
      metadata: { width: 1024, height: 576 },
    });
    videoHistoryMocks.loadHistory.mockResolvedValueOnce([{
      id: 'portrait-video', width: 576, height: 1024,
    }]);

    const plan = await planEpisodeProduction('loom-1', 'ep-1');

    expect(plan.formatMismatches).toEqual([expect.objectContaining({
      assetId: 'asset-node-1-video-entry',
      assetType: 'video_entry',
      actualWidth: 576,
      actualHeight: 1024,
    })]);
    expect(plan.plannedAssets.find((asset) => asset.id === 'asset-node-1-video-entry'))
      .toMatchObject({ status: 'ready', formatMismatch: expect.any(Object) });
  });

  it('blocks production planning until the complete series beat arc is validated', async () => {
    const draftLoom = structuredClone(sampleLoom);
    draftLoom.episodes[0].storyOutline.validation = { status: 'draft', issues: [] };
    records.getLoom.mockResolvedValueOnce(draftLoom);

    const plan = await planEpisodeProduction('loom-1', 'ep-1');

    expect(plan.seriesStoryReadiness.stats.ready).toBe(false);
    expect(plan.planningIssues).toEqual(expect.arrayContaining([
      expect.stringContaining("Episode 1's beat outline must be validated"),
    ]));
  });

  it('reports the ordered storyboard gate for a later episode', async () => {
    const laterLoom = structuredClone(sampleLoom);
    laterLoom.episodes.push({
      id: 'ep-2', number: 2, title: 'Episode 2', startNodeId: 'later-node',
      storyOutline: structuredClone(sampleLoom.episodes[0].storyOutline),
      nodes: [{ id: 'later-node', title: 'Later node', prose: 'Later prose.', imagePrompt: 'Later prompt.', transitions: [] }],
    });
    records.getLoom.mockResolvedValueOnce(laterLoom);

    const plan = await planEpisodeProduction('loom-1', 'ep-2');

    expect(plan.episodeOrderReadiness.ready).toBe(false);
    expect(plan.planningIssues).toEqual(expect.arrayContaining([
      expect.stringContaining('Episode order: Finish storyboard images for Episode 1'),
    ]));
  });

  it('creates and tracks batch production runs', async () => {
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    expect(run.id).toMatch(/^batch-/);
    expect(run.loomId).toBe('loom-1');
    expect(run.episodeId).toBe('ep-1');
    expect(run.assets.length).toBeGreaterThan(0);
    expect(run.plan.executionStages.length).toBeGreaterThan(0);
    expect(run.assets[0]).toHaveProperty('dependencies');

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queueMocks.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'image',
      params: expect.objectContaining({ width: 1024, height: 576, aspectRatio: '16:9' }),
    }));

    const fetched = getEpisodeProductionBatch(run.id);
    expect(fetched).toEqual(run);
    const queuedCalls = queueMocks.enqueueJob.mock.calls.length;
    expect(getLatestEpisodeProductionBatch('loom-1', 'ep-1')).toBe(run);
    expect(getLatestEpisodeProductionBatch('loom-1', 'other-episode')).toBeNull();
    expect(queueMocks.enqueueJob).toHaveBeenCalledTimes(queuedCalls);
    expect(snapshots[0]).toMatchObject({ id: run.id, loomId: 'loom-1', episodeId: 'ep-1', revision: 1 });
    expect(snapshots[0].summary.queued).toBe(0);
    expect(snapshots.at(-1).summary.queued).toBeGreaterThan(0);
    expect(snapshots.every(snapshot => !('tail' in snapshot) && !('runtime' in snapshot))).toBe(true);
  });

  it.each([
    ['a provider that keeps characters apart', true, 'ready'],
    ['any other provider', false, 'blocked'],
  ])('plans a new locked image of two characters on %s', async (_label, multiCharacterPreservation, status) => {
    const loom = structuredClone(sampleLoom);
    loom.episodes[0].nodes[0].visualCanon = {
      mode: 'locked', characterAppearances: [{ characterId: 'char-1' }, { characterId: 'char-2' }], objectIds: [],
    };
    records.getLoom.mockResolvedValue(loom);
    const identityPack = { assets: ['neutral', 'profile', 'full-body'].map((role) => ({ role, imageRef: `${role}.png`, approved: true })) };
    universeBuilder.getUniverse.mockResolvedValue({
      ...sampleUniverse, characters: [{ id: 'char-1', name: 'Hero', identityPack }, { id: 'char-2', name: 'Guide', identityPack }],
    });
    visualConditioningMocks.fableLoomImageCapabilities.mockReturnValue({ kind: 'image', multiCharacterPreservation, referenceBudget: 4 });
    const image = (await planEpisodeProduction('loom-1', 'ep-1')).plannedAssets.find(({ id }) => id === 'asset-node-1-still');
    expect(image.status).toBe(status);
    if (status === 'ready') return;
    expect(image.readiness.reasons).toEqual([expect.stringContaining('cannot keep several characters apart')]);
    await expect(startEpisodeProductionBatch('loom-1', 'ep-1', { assetTypes: ['image'] })).rejects.toMatchObject({ code: 'PRODUCTION_NOT_READY' });
    expect(queueMocks.enqueueJob).not.toHaveBeenCalled();
  });

  describe('a local image model that cannot render here', () => {
    beforeEach(async () => {
      const actual = await vi.importActual('../imageGen/prepareParams.js');
      imagePrepareMocks.resolveLocalImageModel.mockImplementation(actual.resolveLocalImageModel);
      imagePrepareMocks.selectLocalImageModelFromSettings.mockImplementation(actual.selectLocalImageModelFromSettings);
      mediaModelMocks.isEditOnly.mockImplementation((model) => model?.editOnly === true);
      mediaModelMocks.getImageModels.mockReturnValue([
        { id: 'dev', runner: 'mflux' },
        { id: 'edit', name: 'Example Edit', runner: 'qwen', editOnly: true },
        { id: 'big', runner: 'qwen', hardwareCompatibility: { state: 'unavailable', reasons: ['needs 64 GB'] } },
      ]);
    });

    it.each([
      ['no Python is set', { imageModel: 'dev' }, /pythonPath is missing/],
      ['nothing is configured at all', {}, /pythonPath is missing/],
      ['the model only edits pictures', { imageModel: 'edit' }, /requires a source image/],
      ['the machine is too small', { imageModel: 'big' }, /needs 64 GB/],
    ])('is named by the plan when %s, and the batch does not start', async (_label, options, issue) => {
      const plan = await planEpisodeProduction('loom-1', 'ep-1', options);
      expect(plan.imageIssues).toEqual([expect.stringMatching(issue)]);
      expect(plan.isFullyReady).toBe(false);
      await expect(startEpisodeProductionBatch('loom-1', 'ep-1', { ...options, assetTypes: ['image'] })).rejects.toThrow(issue);
    });

    it('does not matter to a story that has all its images', async () => {
      const loom = structuredClone(sampleLoom);
      loom.episodes[0].nodes.forEach((node) => { node.image = 'example-frame.png'; });
      records.getLoom.mockResolvedValue(loom);
      expect((await planEpisodeProduction('loom-1', 'ep-1', { imageModel: 'dev' })).imageIssues).toEqual([]);
    });
  });

  describe('canon pictures of a scene', () => {
    const PICTURES = ['node-1', 'neutral', 'profile', 'full-body', 'hall', 'compass'].map((name) => `${name}.png`);
    const modelsOf = {
      runway: RUNWAY_IMAGE_MODEL_IDS, fal: FAL_IMAGE_MODEL_IDS, higgsfield: HIGGSFIELD_IMAGE_MODEL_IDS, google: GOOGLE_IMAGE_MODEL_IDS,
    };
    const localModels = Object.values(DEFAULT_REGISTRY.image).flat();
    const providers = [
      ...CLOUD_IMAGE_GEN_MODES.flatMap((mode) => (modelsOf[mode] || [null]).map((model) => [mode, model])),
      ...localModels.map((model) => ['local', model.id]),
    ];
    const scene = { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-2' };
    const button = async (mode, params = {}) => prepareFableLoomImageParams({
      settings: await settingsMocks.getSettings(), mode, params: { prompt: 'Visual prompt 2', fableLoom: scene, ...params },
    });
    const batch = (mode) => startEpisodeProductionBatch('loom-1', 'ep-1', { imageMode: mode, assetTypes: ['image'], nodeIds: ['node-2'] });
    const names = (paths) => paths.map((path) => basename(path));

    // node-2 follows node-1 and has a cast, a location and a prop.
    function useScene({ mode, model, cast = 1, canon = 'draft' }) {
      const identityPack = { assets: ['neutral', 'profile', 'full-body'].map((role) => ({ role, imageRef: `${role}.png`, approved: true })) };
      const characters = Array.from({ length: cast }, (_, index) => ({ id: `char-${index + 1}`, name: `Person ${index + 1}`, identityPack }));
      universeBuilder.getUniverse.mockResolvedValue({
        id: 'univ-1', characters,
        places: [{ id: 'place-1', name: 'Hall', primaryImageRef: 'hall.png' }],
        objects: [{ id: 'object-1', name: 'Compass', primaryImageRef: 'compass.png' }],
      });
      const loom = structuredClone(sampleLoom);
      const [first, second] = loom.episodes[0].nodes;
      first.image = 'node-1.png';
      second.visualCanon = {
        mode: canon, characterAppearances: characters.map(({ id }) => ({ characterId: id })), placeId: 'place-1', objectIds: ['object-1'],
      };
      records.getLoom.mockResolvedValue(loom);
      const local = localModels.find(({ id }) => mode === 'local' && id === model);
      settingsMocks.getSettings.mockResolvedValue({
        videoGen: {}, imageGen: { local: {}, ...(local ? {} : { [mode]: { enabled: true, ...(model ? { model } : {}) } }) },
      });
      if (local) mediaModelMocks.getImageModels.mockReturnValue([local]);
      imagePrepareMocks.selectLocalImageModelFromSettings.mockReturnValue(local);
      imagePrepareMocks.resolveLocalImageModel.mockReturnValue({ pythonPath: null, selectedModel: local });
    }
    beforeEach(async () => {
      const actual = await vi.importActual('./visualConditioning.js');
      visualConditioningMocks.compileFableLoomVisualRequest.mockImplementation(actual.compileFableLoomVisualRequest);
      visualConditioningMocks.fableLoomImageCapabilities.mockImplementation(actual.fableLoomImageCapabilities);
      loras.readTriggerWordsByFilename.mockResolvedValue({});
      await Promise.all(PICTURES.map((name) => writeFile(join(imagesDir, name), `synthetic ${name}`)));
    });

    it.each(providers)('are the same from a batch and from the scene button on %s %s', async (mode, model) => {
      useScene({ mode, model });
      const fromButton = names((await button(mode)).referenceImagePaths);
      await batch(mode);
      await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
      expect(names(queueMocks.enqueueJob.mock.calls[0][0].params.referenceImagePaths)).toEqual(fromButton);
      expect(fromButton).toEqual(PICTURES.slice(0, fromButton.length));
      if (model === 'qwen-image-2.1' || mode === 'gemini' || model === 'gemini-3-pro-image') {
        expect(fromButton).toEqual(PICTURES);
      }
    });

    it('go with the character adapters of the selected model only, from a batch too', async () => {
      useScene({ mode: 'local', model: 'flux2-klein-9b-bf16' });
      const adapter = (key) => ({ filename: `${key}.safetensors`, source: 'trained', character: { entryId: 'char-1' }, loraCompatKey: key });
      loras.listLoras.mockResolvedValue([adapter('flux2-4b'), adapter('mflux')]);
      expect((await button('local')).loraFilenames).toEqual([]);
      await batch('local');
      await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalledOnce());
      expect(queueMocks.enqueueJob.mock.calls[0][0].params.loraFilenames).toEqual([]);
    });

    it('leave room for the init image and the references of a scene button request', async () => {
      useScene({ mode: 'codex' });
      const own = { referenceImagePaths: [libraryFrame], initImagePath: join(imagesDir, 'hall.png') };
      expect(names((await button('codex')).referenceImagePaths)).toEqual(PICTURES.slice(0, 5));
      expect(names((await button('codex', own)).referenceImagePaths)).toEqual([...PICTURES.slice(0, 3), 'example-frame.png']);
    });

    it.each([
      ['a character', 'draft', ({ visualCanon }) => { visualCanon.characterAppearances[0].characterId = 'gone'; }, /character "gone"/],
      ['a location', 'draft', ({ visualCanon }) => { visualCanon.placeId = 'gone'; }, /place "gone"/],
      ['a prop', 'draft', ({ visualCanon }) => { visualCanon.objectIds = ['gone']; }, /object "gone"/],
      ['an outfit', 'locked', ({ visualCanon }) => { visualCanon.characterAppearances[0].wardrobeId = 'gone'; }, /wardrobe "gone"/],
      ['the protagonist', 'draft', (scene, loom) => { scene.visualCanon = null; loom.protagonistCharacterId = 'gone'; }, /protagonist "gone"/],
    ])('are refused by the plan and the scene button alike when %s was deleted (%s)', async (_what, canon, change, reason) => {
      useScene({ mode: 'codex', canon });
      const loom = await records.getLoom();
      change(loom.episodes[0].nodes[1], loom);
      const plan = await planEpisodeProduction('loom-1', 'ep-1', { imageMode: 'codex' });
      const { reasons } = plan.plannedAssets.find(({ type, nodeId }) => type === 'image' && nodeId === 'node-2').readiness;
      expect(reasons).toEqual([expect.stringMatching(reason)]);
      await expect(button('codex')).rejects.toMatchObject({ status: 409, message: reasons.join(' ') });
    });

    it('block the plan when a locked scene needs more of them than the provider takes', async () => {
      useScene({ mode: 'runway', model: 'gen4_image', cast: 3, canon: 'locked' });
      const still = async () => (await planEpisodeProduction('loom-1', 'ep-1', { imageMode: 'runway' }))
        .plannedAssets.find(({ id }) => id === 'asset-node-2-still');
      expect((await still()).readiness.reasons).toEqual([expect.stringMatching(/needs 4 reference pictures.*Runway takes 3/)]);
      await expect(batch('runway')).rejects.toMatchObject({ code: 'PRODUCTION_NOT_READY' });
      await expect(button('runway')).rejects.toThrow('needs 4 canon pictures, but the runway backend has room for 3');

      useScene({ mode: 'runway', model: 'gen4_image', cast: 2, canon: 'locked' });
      expect((await still()).status).toBe('ready');
      await batch('runway');
      await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalledOnce());
      expect(queueMocks.enqueueJob.mock.calls[0][0].params.referenceImagePaths).toHaveLength(3);
    });
  });

  it.each([
    ['codex', { enabled: true, cleanC2PA: false, denoise: true }],
    ['grok', { enabled: true, denoise: true }],
    ['codex', { enabled: true }],
  ])('gives a %s frame of a batch the cleaner settings that one frame gets (%j)', async (mode, saved) => {
    const settings = { imageGen: { local: {}, mode, [mode]: saved } };
    settingsMocks.getSettings.mockResolvedValue(settings);
    await startEpisodeProductionBatch('loom-1', 'ep-1', { imageMode: mode, assetTypes: ['image'], nodeIds: ['node-1'] });
    await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
    const { cleanC2PA, denoise } = queueMocks.enqueueJob.mock.calls[0][0].params;
    expect({ cleanC2PA, denoise }).toEqual(resolveImageCleaners({}, settings, mode));
  });

  describe('video backend choice', () => {
    const usable = (mode) => ({
      imageGen: { local: {}, grok: { enabled: true } },
      videoGen: { mode, ...Object.fromEntries(VIDEO_GEN_MODES.map((id) => [id, { apiKey: 'example-key' }])) },
    });
    const clipOnly = { assetTypes: ['video_entry'], nodeIds: ['node-1'] };
    const clipJob = () => queueMocks.enqueueJob.mock.calls.map(([job]) => job).find((job) => job.kind === 'video');
    beforeEach(() => {
      const loom = structuredClone(sampleLoom);
      loom.episodes[0].nodes.forEach((node) => { node.image = 'example-frame.png'; });
      records.getLoom.mockResolvedValue(loom);
      visualConditioningMocks.compileFableLoomVisualRequest.mockResolvedValue({
        prompt: 'A fox crosses the clearing.', negativePrompt: '', sourceImagePath: libraryFrame,
      });
    });

    it.each(VIDEO_GEN_MODES)('renders a batch on the %s default, and records it', async (mode) => {
      settingsMocks.getSettings.mockResolvedValue(usable(mode));
      const run = await startEpisodeProductionBatch('loom-1', 'ep-1', clipOnly);
      await vi.waitFor(() => expect(clipJob()).toBeTruthy());
      expect(clipJob().params.mode).toBe(mode === 'local' ? 'image' : mode);
      expect(getEpisodeProductionBatch(run.id).assets.find((asset) => asset.type === 'video_entry').provider).toBe(mode);
    });

    it.each([
      ['the default', { videoGen: { mode: 'vivix' } }, {}, 'Vivix'],
      ['a picked', { videoGen: { mode: 'local' } }, { videoMode: 'higgsfield' }, 'Higgsfield'],
    ])('refuses %s backend that cannot run, by name', async (_label, settings, pick, label) => {
      settingsMocks.getSettings.mockResolvedValue({ imageGen: { local: {}, grok: { enabled: true } }, ...settings });
      const plan = await planEpisodeProduction('loom-1', 'ep-1', pick);
      expect(plan.videoIssues).toEqual([expect.stringContaining(`${label} video backend is unavailable`)]);
      await expect(startEpisodeProductionBatch('loom-1', 'ep-1', { ...clipOnly, ...pick }))
        .rejects.toMatchObject({ code: 'PRODUCTION_NOT_READY', message: expect.stringContaining(label) });
      expect(queueMocks.enqueueJob).not.toHaveBeenCalled();
      // Storyboard images need no video backend.
      await startEpisodeProductionBatch('loom-1', 'ep-1', { ...pick, assetTypes: ['image'] });
    });

    it.each([['gemini', 'Gemini'], ['google', 'Google']])('refuses clips in a format %s does not render, before any image is made', async (mode, label) => {
      const loom = await records.getLoom();
      loom.renderSettings = { formatId: 'square-1-1' };
      settingsMocks.getSettings.mockResolvedValue(usable(mode));
      const plan = await planEpisodeProduction('loom-1', 'ep-1');
      expect(plan.videoIssues).toEqual([expect.stringContaining(`${label} renders 16:9 or 9:16 video only, not 1:1`)]);
      await expect(startEpisodeProductionBatch('loom-1', 'ep-1')).rejects.toMatchObject({ code: 'PRODUCTION_NOT_READY' });
      expect(queueMocks.enqueueJob).not.toHaveBeenCalled();
    });

    it('keeps a started batch on its provider when the default changes before the clip is queued', async () => {
      const loom = structuredClone(sampleLoom);
      records.getLoom.mockResolvedValue(loom);
      settingsMocks.getSettings.mockResolvedValue(usable('vivix'));
      await startEpisodeProductionBatch('loom-1', 'ep-1', clipOnly);
      await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalledTimes(1));
      settingsMocks.getSettings.mockResolvedValue(usable('grok'));
      queueMocks.mediaJobEvents.emit('completed', { id: 'job-1', result: { filename: 'example-frame.png' } });
      await vi.waitFor(() => expect(clipJob()).toBeTruthy());
      expect(clipJob().params.mode).toBe('vivix');
    });

    it('replaces the choices saved with the story by null, and keeps them when the request names none', async () => {
      const saved = { imageMode: 'gemini', imageModel: null, videoMode: 'runway', videoModel: null, effort: 'high' };
      (await records.getLoom()).renderSettings = saved;
      settingsMocks.getSettings.mockResolvedValue(usable('vivix'));
      const noChoice = { imageMode: null, imageModel: null, videoMode: null, videoModel: null, effort: null };
      expect((await planEpisodeProduction('loom-1', 'ep-1')).renderOptions).toMatchObject(saved);
      expect((await planEpisodeProduction('loom-1', 'ep-1', noChoice)).renderOptions).toMatchObject({ ...noChoice, imageMode: 'grok', videoMode: 'vivix' });
      expect((await planEpisodeProduction('loom-1', 'ep-1', { ...noChoice, imageModel: 'image-model' })).renderOptions)
        .toMatchObject({ imageMode: 'local', imageModel: 'image-model' });
    });

    it('renders locally when the run names a local model but no provider', async () => {
      settingsMocks.getSettings.mockResolvedValue(usable('fal'));
      await startEpisodeProductionBatch('loom-1', 'ep-1', { ...clipOnly, videoModel: 'video-model' });
      await vi.waitFor(() => expect(clipJob()).toBeTruthy());
      expect(clipJob().params).toMatchObject({ mode: 'image', modelId: 'video-model', numFrames: 16, fps: 24 });
    });

    it.each([
      ['local', 10, 241 / 24, { numFrames: 241, fps: 24 }],
      ['grok', 8, 10, { duration: 10 }],
      ['fal', 8, 10, { duration: 10 }],
      ['reactor', 5, 5.167, { seconds: 5.167 }],
      ['runway', 10, 10, { duration: 10 }],
      ['higgsfield', 10, 10, { duration: 10 }],
      ['google', 5, 6, { duration: 6 }],
      ['google', 10, 8, { duration: 8 }],
      ['vivix', 10, 10, { duration: 10 }],
      ['gemini', 8, 10, {}],
      ['google', 10, 8, { duration: 8 }],
    ])('plans and queues the %s clip that covers a %i s shot', async (mode, shotSeconds, seconds, length) => {
      const loom = await records.getLoom();
      loom.episodes[0].nodes[0].shot = { durationSeconds: shotSeconds };
      settingsMocks.getSettings.mockResolvedValue(usable(mode));
      const plan = await planEpisodeProduction('loom-1', 'ep-1');
      expect(plan.plannedAssets.find((asset) => asset.id === 'asset-node-1-video-entry').clip).toEqual({ shotSeconds, seconds });
      await startEpisodeProductionBatch('loom-1', 'ep-1', clipOnly);
      await vi.waitFor(() => expect(clipJob()).toBeTruthy());
      expect(clipJob().params).toMatchObject({ mode: mode === 'local' ? 'image' : mode, ...length });
      expect(visualConditioningMocks.compileFableLoomVisualRequest).toHaveBeenCalledWith(expect.objectContaining({ clipSeconds: seconds }));
    });
  });

  it('queues the Runway text lane with the compiled prompt and no invented source frame', async () => {
    const loom = structuredClone(sampleLoom);
    loom.episodes[0].nodes.forEach(node => { node.image = 'example-frame.png'; });
    records.getLoom.mockResolvedValue(loom);
    settingsMocks.getSettings.mockResolvedValue({ videoGen: { runway: { apiKey: 'example-key' } } });
    const prompt = 'A fox crosses the clearing at dawn.';
    visualConditioningMocks.compileFableLoomVisualRequest.mockResolvedValue({
      prompt, sourceImagePath: null, visualConditioning: { compiledPrompt: prompt },
    });
    await startEpisodeProductionBatch('loom-1', 'ep-1', {
      videoMode: 'runway', assetTypes: ['video_entry'], nodeIds: ['node-1'],
    });
    await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
    expect(queueMocks.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'video', params: expect.objectContaining({
        mode: 'runway', videoMode: 'text', prompt, sourceImagePath: null,
        visualConditioning: expect.objectContaining({ compiledPrompt: prompt }),
      }),
    }));
  });

  it('queues fal on its catalog model and Grok with its provider parameters, both in the loom format', async () => {
    const loom = structuredClone(sampleLoom);
    loom.episodes[0].nodes.forEach(node => { node.image = 'example-frame.png'; });
    records.getLoom.mockResolvedValue(loom);
    const prompt = 'A lantern sways over the river.';
    visualConditioningMocks.compileFableLoomVisualRequest.mockResolvedValue({
      prompt, promptAdditions: [{ id: 'style' }], sourceImagePath: libraryFrame,
      visualConditioning: { compiledPrompt: prompt },
    });
    const options = { assetTypes: ['video_entry'], nodeIds: ['node-1'] };
    const fableLoom = { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1', role: 'entry', replaces: null };

    settingsMocks.getSettings.mockResolvedValue({ videoGen: { fal: { apiKey: 'example-key' } } });
    const falRun = await startEpisodeProductionBatch('loom-1', 'ep-1', { ...options, videoMode: 'fal' });
    await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
    const videoAsset = (run) => getEpisodeProductionBatch(run.id).assets.find(asset => asset.id === 'asset-node-1-video-entry');
    expect(videoAsset(falRun)).toMatchObject({ provider: 'fal', modelId: null });
    expect(visualConditioningMocks.fableLoomVideoCapabilities).toHaveBeenCalledWith({
      backend: 'fal', model: { id: 'fal-video', supportedModes: ['text', 'image'] },
    });
    const [falJob] = queueMocks.enqueueJob.mock.calls[0];
    expect(falJob.kind).toBe('video');
    expect(falJob.params).toEqual({
      mode: 'fal', videoMode: 'image', prompt, promptAdditions: [{ id: 'style' }], negativePrompt: '',
      width: 1024, height: 576, aspectRatio: '16:9', sourceImagePath: libraryFrame,
      visualConditioning: expect.objectContaining({ compiledPrompt: prompt }),
      fableLoom,
    });

    _resetProductionBatchRuns();
    queueMocks.enqueueJob.mockClear();
    settingsMocks.getSettings.mockResolvedValue({ imageGen: { grok: { enabled: true, aspectRatio: '1:1' } }, videoGen: {} });
    const grokRun = await startEpisodeProductionBatch('loom-1', 'ep-1', { ...options, videoMode: 'grok' });
    await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
    expect(videoAsset(grokRun)).toMatchObject({ provider: 'grok', modelId: 'grok-imagegen' });
    expect(visualConditioningMocks.fableLoomVideoCapabilities).toHaveBeenLastCalledWith({
      backend: 'grok', model: { id: 'grok-video', supportedModes: ['image'] },
    });
    const [grokJob] = queueMocks.enqueueJob.mock.calls[0];
    expect(grokJob.kind).toBe('video');
    expect(grokJob.params).toMatchObject({
      mode: 'grok', videoMode: 'image', prompt, negativePrompt: '',
      width: 1024, height: 576, aspectRatio: '16:9', sourceImagePath: libraryFrame, fableLoom,
    });
  });

  it('queues the style notes and camera direction with each render, with and without a linked universe', async () => {
    const loom = { ...structuredClone(sampleLoom), styleNotes: 'Muted watercolor.' };
    loom.episodes[0].nodes[0].image = 'example-frame.png';
    loom.episodes[0].nodes[0].cameraMovement = 'handheld drift';
    records.getLoom.mockResolvedValue(loom);
    const style = { id: 'loom-style', label: 'Loom style', text: 'Style: Muted watercolor.' };
    const camera = { id: 'camera-direction', label: 'Camera direction', text: 'Camera direction: handheld drift' };
    const queued = async (assetTypes, nodeIds) => {
      _resetProductionBatchRuns();
      queueMocks.enqueueJob.mockClear();
      await startEpisodeProductionBatch('loom-1', 'ep-1', { videoMode: 'local', assetTypes, nodeIds });
      await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
      const { prompt, promptAdditions } = queueMocks.enqueueJob.mock.calls[0][0].params;
      return { prompt, promptAdditions };
    };

    // The compiler answers null for a story with no universe.
    expect(await queued(['image'], ['node-2'])).toEqual({
      prompt: 'Visual prompt 2\n\nStyle: Muted watercolor.', promptAdditions: [style],
    });
    expect(await queued(['video_entry'], ['node-1'])).toEqual({
      prompt: 'Video prompt 1\n\nCamera direction: handheld drift\n\nStyle: Muted watercolor.', promptAdditions: [camera, style],
    });

    const environment = { id: 'environment', label: 'Environment', text: 'Environment: Atrium' };
    visualConditioningMocks.compileFableLoomVisualRequest.mockImplementation(async ({ authoredPrompt }) => ({
      prompt: `${environment.text}\n\n${authoredPrompt}`, promptAdditions: [environment], sourceImagePath: libraryFrame,
    }));
    expect(await queued(['video_entry'], ['node-1'])).toEqual({
      prompt: 'Environment: Atrium\n\nVideo prompt 1\n\nCamera direction: handheld drift\n\nStyle: Muted watercolor.',
      promptAdditions: [camera, style, environment],
    });
  });

  it('sends an edit-only local image model its lead reference as the init image, not twice', async () => {
    mediaModelMocks.isEditOnly.mockReturnValue(true);
    visualConditioningMocks.compileFableLoomVisualRequest.mockResolvedValue({
      prompt: 'p', referenceImagePaths: ['/example/lead.png', '/example/second.png'], referenceImageStrengths: [0.4, 0.6],
    });
    await startEpisodeProductionBatch('loom-1', 'ep-1', { assetTypes: ['image'], nodeIds: ['node-1'] });
    await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
    expect(queueMocks.enqueueJob.mock.calls[0][0].params).toMatchObject({
      initImagePath: '/example/lead.png',
      referenceImagePaths: ['/example/second.png'],
      referenceImageStrengths: [0.6],
    });

    _resetProductionBatchRuns();
    queueMocks.enqueueJob.mockClear();
    mediaModelMocks.isEditOnly.mockReturnValue(false);
    await startEpisodeProductionBatch('loom-1', 'ep-1', { assetTypes: ['image'], nodeIds: ['node-1'] });
    await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
    const params = queueMocks.enqueueJob.mock.calls[0][0].params;
    expect(params).not.toHaveProperty('initImagePath');
    expect(params).toMatchObject({
      referenceImagePaths: ['/example/lead.png', '/example/second.png'],
      referenceImageStrengths: [0.4, 0.6],
    });
    expect(imagePrepareMocks.resolveLocalImageModel.mock.calls.at(-1)[1]).toEqual(
      expect.objectContaining({
        modelId: params.modelId, prompt: params.prompt, negativePrompt: params.negativePrompt,
        width: params.width, height: params.height,
        referenceImagePaths: params.referenceImagePaths, referenceImageStrengths: params.referenceImageStrengths,
      }),
    );
    expect(imagePrepareMocks.resolveLocalImageModel.mock.calls.at(-1)[1]).not.toHaveProperty('initImagePath');
  });

  // The clips start from images that the same batch makes, so a late refusal costs every one of them.
  it.each([
    ['a story without a Universe', 'text', (loom) => { loom.universeId = null; }, true],
    ['a locked scene', 'text', (loom) => { loom.episodes[0].nodes[1].visualCanon = { mode: 'locked' }; }, true],
    ['draft scenes, which can do without the image', 'text', () => {}, false],
    ['a model that starts from an image', 'image', (loom) => { loom.universeId = null; }, false],
  ])('names a local video model that cannot make the clips before any image is made: %s', async (_label, mode, change, refused) => {
    const actual = await vi.importActual('./visualConditioning.js');
    visualConditioningMocks.compileFableLoomVisualRequest.mockImplementation(actual.compileFableLoomVisualRequest);
    visualConditioningMocks.fableLoomVideoCapabilities.mockImplementation(actual.fableLoomVideoCapabilities);
    universeBuilder.getUniverse.mockResolvedValue({ id: 'univ-1', characters: [], places: [], objects: [] });
    const model = { id: 'video-model', name: 'Example Video', supportedModes: [mode], defaultFrames: 16 };
    videoModelMocks.listVideoModels.mockReturnValue([model]);
    videoModelMocks.resolveVideoModel.mockReturnValue(model);
    const loom = structuredClone(sampleLoom);
    loom.episodes[0].nodes.forEach((node) => { node.image = 'example-frame.png'; });
    change(loom);
    if (loom.episodes[0].nodes[1].visualCanon) loom.episodes[0].nodes[1].visualCanon.storyboardImageApproved = true;
    records.getLoom.mockResolvedValue(loom);

    const { videoIssues } = await planEpisodeProduction('loom-1', 'ep-1');
    expect(videoIssues).toEqual(refused ? [expect.stringMatching(/Example Video cannot start a clip from an image/)] : []);
    const started = startEpisodeProductionBatch('loom-1', 'ep-1');
    if (refused) await expect(started).rejects.toMatchObject({ code: 'PRODUCTION_NOT_READY' });
    else {
      await started;
      await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
    }
  });

  it('fails a local video render whose model cannot take the resolved input mode', async () => {
    const loom = structuredClone(sampleLoom);
    loom.episodes[0].nodes.forEach(node => { node.image = 'example-frame.png'; });
    records.getLoom.mockResolvedValue(loom);
    videoModelMocks.resolveVideoModel.mockReturnValue({ id: 'video-model', supportedModes: ['image'] });
    visualConditioningMocks.compileFableLoomVisualRequest.mockResolvedValue({ prompt: 'p', sourceImagePath: null });
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1', {
      videoMode: 'local', assetTypes: ['video_entry'], nodeIds: ['node-1'],
    });
    await vi.waitFor(() => expect(getEpisodeProductionBatch(run.id).status).toBe('failed'));
    expect(getEpisodeProductionBatch(run.id).error).toBe('Video model "video-model" does not support text-to-video renders.');
    expect(queueMocks.enqueueJob).not.toHaveBeenCalled();
  });

  it('queues Reactor with its compact compiled script and fails oversized scripts before queueing', async () => {
    const loom = structuredClone(sampleLoom);
    loom.episodes[0].nodes.forEach((node) => { node.image = 'example-frame.png'; });
    loom.episodes[0].nodes[0].shot = { durationSeconds: 8 };
    records.getLoom.mockResolvedValue(loom);
    settingsMocks.getSettings.mockResolvedValue({ videoGen: { reactor: { apiKey: 'example-key' } } });
    const prompt = 'Preserve source identity. No subtitles. Static close-up. HERO: "The gate is open."';
    visualConditioningMocks.compileFableLoomVisualRequest.mockResolvedValue({
      prompt, sourceImagePath: libraryFrame, visualConditioning: { compiledPrompt: prompt },
    });
    const options = { videoMode: 'reactor', assetTypes: ['video_entry'], nodeIds: ['node-1'] };
    await startEpisodeProductionBatch('loom-1', 'ep-1', options);
    await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
    expect(visualConditioningMocks.fableLoomVideoCapabilities).toHaveBeenCalledWith(expect.objectContaining({ backend: 'reactor', model: { id: 'reactor-video', supportedModes: ['text', 'image'] } }));
    expect(queueMocks.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'video', params: expect.objectContaining({
        mode: 'reactor', prompt, seconds: 8, sourceImagePath: libraryFrame,
        visualConditioning: expect.objectContaining({ compiledPrompt: prompt, render: expect.objectContaining({ provider: 'reactor', parameters: expect.objectContaining({ seconds: 8 }) }) }),
      }),
    }));

    _resetProductionBatchRuns();
    queueMocks.enqueueJob.mockClear();
    visualConditioningMocks.compileFableLoomVisualRequest.mockResolvedValue({ prompt: 'x'.repeat(801) });
    const rejected = await startEpisodeProductionBatch('loom-1', 'ep-1', options);
    await vi.waitFor(() => expect(getEpisodeProductionBatch(rejected.id).status).toBe('failed'));
    expect(queueMocks.enqueueJob).not.toHaveBeenCalled();
    expect(getEpisodeProductionBatch(rejected.id).error).toContain('1–800');
    expect(getEpisodeProductionBatch(rejected.id).error).toContain('received 801');
  });

  it('renders a live conversation scene that has no clips yet', async () => {
    const loom = decisionLoom();
    loom.episodes[0].nodes[0].interactionWindow = { enabled: true, protagonistCharacterId: 'char-1' };
    records.getLoom.mockResolvedValue(loom);
    const universe = structuredClone(sampleUniverse);
    universe.characters[0].voiceId = 'example-voice';
    universeBuilder.getUniverse.mockResolvedValue(universe);

    const plan = await planEpisodeProduction('loom-1', 'ep-1');
    expect(plan.isFullyReady).toBe(true);
    const scene = plan.plannedAssets.filter(({ nodeId }) => nodeId === 'node-1');
    expect(Object.fromEntries(scene.map(({ role, status }) => [role, status])))
      .toEqual({ image: 'ready', entry: 'ready', hold: 'ready', exit: 'ready', dialogue: 'skipped' });
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    expect(run.status).toBe('in_progress');
  });

  it('refuses a batch when its selected assets are blocked', async () => {
    const blockedLoom = structuredClone(sampleLoom);
    blockedLoom.episodes[0].nodes[0].prose = '';
    blockedLoom.episodes[0].nodes[0].imagePrompt = '';
    blockedLoom.episodes[0].nodes[0].videoPrompt = '';
    records.getLoom.mockResolvedValueOnce(blockedLoom);

    await expect(startEpisodeProductionBatch('loom-1', 'ep-1'))
      .rejects.toMatchObject({ code: 'PRODUCTION_NOT_READY', status: 409 });
  });

  it('keeps a scene render\'s canon and request evidence when the loom is saved and loaded', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fableloom-evidence-'));
    const originalImages = PATHS.images;
    const originalLoras = PATHS.loras;
    const originalData = PATHS.data;
    PATHS.images = join(dir, 'images');
    PATHS.loras = join(dir, 'loras');
    PATHS.data = join(dir, 'data');
    let store;
    try {
      await mkdir(PATHS.images, { recursive: true });
      await mkdir(join(PATHS.loras, 'nested'), { recursive: true });
      const reference = join(PATHS.images, 'reference.png');
      const init = join(PATHS.images, 'init.png');
      const adapter = join(PATHS.loras, 'nested', 'adapter.safetensors');
      const canonAdapter = join(PATHS.loras, 'canon.safetensors');
      const canonImages = ['neutral', 'profile', 'full-body'].map(role => join(PATHS.images, `${role}.png`));
      await Promise.all([
        writeFile(reference, 'reference-original'), writeFile(init, 'init-original'),
        writeFile(adapter, 'adapter-original'), writeFile(canonAdapter, 'canon-original'),
        ...canonImages.map((path, index) => writeFile(path, `canon-image-${index}`)),
      ]);
      const universe = structuredClone(sampleUniverse);
      universe.characters[0].identityPack = { assets: ['neutral', 'profile', 'full-body'].map(role => ({
        role, imageRef: `${role}.png`, approved: true,
      })) };
      universeBuilder.getUniverse.mockResolvedValue(universe);
      loras.listLoras.mockResolvedValue([{ filename: 'canon.safetensors', source: 'trained',
        character: { entryId: 'char-1' }, loraCompatKey: 'flux2', recommendedScale: 0.8 }]);
      const savedLoom = structuredClone(sampleLoom);
      for (const node of savedLoom.episodes[0].nodes) {
        node.image = `${node.id}.png`;
        node.visualCanon = { mode: 'locked', characterAppearances: [{ characterId: 'char-1' }], placeId: null, objectIds: [] };
      }
      records.getLoom.mockImplementation(async () => savedLoom);
      const imageModel = {
        id: 'image-model', revision: 'image-revision-1', runner: 'flux2', quantization: 'none',
        hardwareCompatibility: { state: 'ready', reasons: [] },
      };
      mediaModelMocks.getImageModels.mockReturnValue([imageModel]);
      imagePrepareMocks.selectLocalImageModelFromSettings.mockReturnValue(imageModel);
      imagePrepareMocks.resolveLocalImageModel.mockReturnValue({ pythonPath: null, selectedModel: imageModel });
      const realCompiler = await vi.importActual('./visualConditioning.js');
      visualConditioningMocks.compileFableLoomVisualRequest.mockImplementation(realCompiler.compileFableLoomVisualRequest);
      visualConditioningMocks.fableLoomImageCapabilities.mockImplementation(realCompiler.fableLoomImageCapabilities);
      loras.readTriggerWordsByFilename.mockResolvedValue({});
      const settings = await settingsMocks.getSettings();
      const params = {
        fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' },
        prompt: 'An authored view', negativePrompt: 'fog', modelId: 'image-model',
        referenceImagePaths: [reference], referenceImageStrengths: [0.4],
        loraPaths: [adapter], loraScales: [0.7],
      };
      await expect(prepareFableLoomImageParams({
        settings, mode: 'local', params: { ...params, initImagePath: init, initImageStrength: 0.3 },
      })).rejects.toMatchObject({ status: 400, code: 'FABLELOOM_INPUTS_INCOMPATIBLE' });
      const prepared = await prepareFableLoomImageParams({ settings, mode: 'local', params });
      expect(prepared.visualConditioning.adapters).toEqual([
        expect.objectContaining({ source: 'Canon adapter', filename: 'canon.safetensors' }),
        expect.objectContaining({ source: 'Request adapter', relativePath: 'nested/adapter.safetensors' }),
      ]);
      imageSidecarMocks.readImageSidecar.mockResolvedValue({ metadata: {
        filename: 'node-1.png', modelId: 'image-model', prompt: prepared.prompt,
        width: 1024, height: 576, steps: 20, guidance: 1, quantize: '8', seed: 123,
      } });
      const actualRecords = await vi.importActual('./records.js');
      store = await vi.importActual('./store.js');
      store._resetFableLoomBackend();
      await store.writeRaw('loom-1', savedLoom);
      records.attachNodeImage.mockImplementation(actualRecords.attachNodeImage);
      sceneImageHookTesting.reset();
      initFableLoomSceneImageHook();
      queueMocks.mediaJobEvents.emit('completed', {
        kind: 'image', id: 'render-job-1',
        params: { ...prepared, fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' } },
        result: { filename: 'node-1.png' },
      });
      await sceneImageHookTesting.settled();
      expect(records.attachNodeImage).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', expect.objectContaining({
        filename: 'node-1.png', jobId: 'render-job-1', visualConditioning: expect.objectContaining({
          renderedPrompt: prepared.prompt, render: expect.objectContaining({ parameters: expect.objectContaining({ seed: 123 }) }),
        }),
      }));
      const storedLoom = JSON.parse(await readFile(join(PATHS.data, 'fableloom', 'loom-1', 'index.json'), 'utf8'));
      const reloadedLoom = await actualRecords.getLoom('loom-1');
      const reloaded = reloadedLoom.episodes[0].nodes[0].visualConditioning;
      expect(storedLoom.episodes[0].nodes[0].visualConditioning).toEqual(reloaded);
      expect(reloaded.assets).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'character-neutral', inputRoot: 'images', filename: 'neutral.png', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }),
        expect.objectContaining({ role: 'request-reference', inputRoot: 'images', filename: 'reference.png' }),
      ]));
      expect(reloaded.adapters).toEqual([
        expect.objectContaining({ source: 'Canon adapter', filename: 'canon.safetensors' }),
        expect.objectContaining({ source: 'Request adapter', relativePath: 'nested/adapter.safetensors' }),
      ]);
    } finally {
      sceneImageHookTesting.reset();
      records.attachNodeImage.mockReset();
      store?._resetFableLoomBackend();
      PATHS.images = originalImages;
      PATHS.loras = originalLoras;
      PATHS.data = originalData;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('cancels an in-progress batch run', async () => {
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    const canceled = await cancelEpisodeProductionBatch(run.id);
    expect(canceled.status).toBe('canceled');
    expect(canceled.cancelRequested).toBe(true);
    expect(snapshots.at(-1)).toMatchObject({ status: 'canceled', cancelRequested: true });
  });

  // Completes stage 0 so the next stage (several assets) is the one under test.
  async function reachMultiAssetStage() {
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 4; i += 1) {
      const active = run.assets.filter((asset) => asset.jobId && asset.status === 'queued');
      if (active.length > 1) break;
      for (const asset of active) {
        queueMocks.mediaJobEvents.emit('completed', { id: asset.jobId, result: { filename: `${asset.jobId}.out` } });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return run;
  }

  it('revokes a job whose enqueue resolves after cancel and enqueues nothing further', async () => {
    let release;
    let nextJobId = 100;
    queueMocks.enqueueJob.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve({ jobId: `late-${nextJobId++}`, position: 1, status: 'queued' });
    }));
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queueMocks.enqueueJob).toHaveBeenCalledTimes(1);

    const canceling = cancelEpisodeProductionBatch(run.id);
    expect(run.cancelRequested).toBe(true);
    release();
    const canceled = await canceling;

    expect(canceled.status).toBe('canceled');
    expect(queueMocks.cancelJob).toHaveBeenCalledWith('late-100');
    expect(queueMocks.enqueueJob).toHaveBeenCalledTimes(1);
    expect(run.assets.some((asset) => asset.status === 'queued' || asset.status === 'running')).toBe(false);
    expect(run.assets.every((asset) => !asset.jobId || asset.jobId !== 'late-100' || asset.status !== 'queued')).toBe(true);
  });

  it('settles the batch when the queue cancels admission before enqueue returns', async () => {
    queueMocks.enqueueJob.mockImplementationOnce(() => {
      queueMocks.mediaJobEvents.emit('canceled', { id: 'job-1', error: 'Canceled before start' });
      return { jobId: 'job-1', status: 'canceled' };
    });
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    await vi.waitFor(() => expect(getEpisodeProductionBatch(run.id).status).toBe('canceled'));
    expect(run.assets.find((asset) => asset.jobId === 'job-1')).toMatchObject({ status: 'canceled' });
    expect(run.summary).toMatchObject({ pending: 0, preparing: 0, queued: 0 });
    expect(queueMocks.enqueueJob).toHaveBeenCalledTimes(1);
  });

  it('cancels sibling jobs when one asset in a stage fails and lets resume advance', async () => {
    const run = await reachMultiAssetStage();
    const queued = run.assets.filter((asset) => asset.status === 'queued');
    expect(queued.length).toBeGreaterThan(1);
    const [failing, ...siblings] = queued;

    queueMocks.mediaJobEvents.emit('failed', { id: failing.jobId, error: 'boom' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(run.status).toBe('failed');
    for (const sibling of siblings) {
      expect(queueMocks.cancelJob).toHaveBeenCalledWith(sibling.jobId);
      expect(sibling.status).toBe('canceled');
    }
    expect(run.assets.some((asset) => ['queued', 'running', 'preparing'].includes(asset.status))).toBe(false);

    const enqueuedBefore = queueMocks.enqueueJob.mock.calls.length;
    resumeEpisodeProductionBatch(run.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queueMocks.enqueueJob.mock.calls.length).toBeGreaterThan(enqueuedBefore);
  });

  it.each(['canceling', 'rejected', 'finishing'])('waits for a %s queue job before resuming the batch', async (outcome) => {
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    await vi.waitFor(() => expect(run.summary.queued).toBe(1));
    const asset = run.assets.find((item) => item.jobId === 'job-1');
    if (outcome === 'rejected') queueMocks.cancelJob.mockRejectedValueOnce(new Error('Queue unavailable'));
    else if (outcome === 'finishing') queueMocks.cancelJob.mockResolvedValueOnce({ ok: false, code: 'ALREADY_TERMINAL', status: 'running' });
    else queueMocks.cancelJob.mockResolvedValueOnce({ ok: true, status: 'canceling' });

    await cancelEpisodeProductionBatch(run.id);
    expect(run.status).toBe('canceled');
    expect(() => resumeEpisodeProductionBatch(run.id)).toThrow(/previous media jobs/i);
    expect(queueMocks.enqueueJob).toHaveBeenCalledTimes(1);

    queueMocks.mediaJobEvents.emit('completed', { id: 'job-1', result: { filename: 'existing.png' } });
    await vi.waitFor(() => expect(asset).toMatchObject({ status: 'completed', result: { filename: 'existing.png' } }));
    resumeEpisodeProductionBatch(run.id);
    await vi.waitFor(() => expect(queueMocks.enqueueJob.mock.calls.length).toBeGreaterThan(1));
    const [original, ...resumedJobs] = queueMocks.enqueueJob.mock.calls;
    expect(resumedJobs.some(([job]) => job.owner === original[0].owner)).toBe(false);
  });

  it('cancels already-enqueued siblings when enqueueJob throws mid-stage', async () => {
    let calls = 0;
    queueMocks.enqueueJob.mockImplementation(() => {
      calls += 1;
      if (calls === 3) throw new Error('queue exploded');
      return { jobId: `job-${calls}`, position: 1, status: 'queued' };
    });
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    queueMocks.mediaJobEvents.emit('completed', { id: 'job-1', result: { filename: 'job-1.png' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls).toBe(3);
    expect(run.status).toBe('failed');
    expect(queueMocks.cancelJob).toHaveBeenCalledWith('job-2');
    expect(run.assets.some((asset) => ['queued', 'running', 'preparing'].includes(asset.status))).toBe(false);
  });

  it('resumes a canceled run after resetting unfinished assets', async () => {
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    await cancelEpisodeProductionBatch(run.id);

    const resumed = resumeEpisodeProductionBatch(run.id);
    expect(resumed.status).toBe('in_progress');
    expect(snapshots.at(-1)).toMatchObject({ status: 'in_progress', attempt: 2 });
    expect(resumed.assets.every((asset) => !['failed', 'blocked', 'canceled'].includes(asset.status))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queueMocks.enqueueJob).toHaveBeenCalled();
  });

  it('resumes a refused image with the prompt the author wrote since, on the recorded backend', async () => {
    const loom = structuredClone(sampleLoom);
    records.getLoom.mockResolvedValue(loom);
    settingsMocks.getSettings.mockResolvedValue({ imageGen: { local: {}, grok: { enabled: true } }, videoGen: {} });
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1', { imageMode: 'local', assetTypes: ['image'] });
    await vi.waitFor(() => expect(run.summary.queued).toBe(1));
    queueMocks.mediaJobEvents.emit('failed', { id: 'job-1', error: 'The provider refused the prompt.' });
    await vi.waitFor(() => expect(run.status).toBe('failed'));

    loom.episodes[0].nodes[0].imagePrompt = 'A calmer view';
    loom.renderSettings = { formatId: 'square-1-1', imageMode: 'grok' };
    resumeEpisodeProductionBatch(run.id);
    await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalledTimes(2));
    const [[refused], [resumed]] = queueMocks.enqueueJob.mock.calls;
    expect(refused.params.prompt).toBe('Visual prompt 1');
    expect(resumed.params).toMatchObject({ prompt: 'A calmer view', modelId: 'image-model', width: 1024, height: 576 });
    expect(visualConditioningMocks.compileFableLoomVisualRequest).toHaveBeenLastCalledWith(expect.objectContaining({ authoredPrompt: 'A calmer view' }));
    expect(run.assets.find(({ jobId }) => jobId === 'job-2')).toMatchObject({ prompt: 'A calmer view', provider: 'local' });
  });

  it('renders later stages from the text the scene has when they start', async () => {
    const loom = { ...decisionLoom(), styleNotes: 'Old style.' };
    const [node] = loom.episodes[0].nodes;
    node.cameraMovement = 'old drift';
    records.getLoom.mockResolvedValue(loom);
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1', { nodeIds: ['node-1'] });
    await vi.waitFor(() => expect(run.summary.queued).toBe(1));

    Object.assign(node, { videoPrompt: 'The gate opens', cameraMovement: '' });
    node.transitions[0].description = 'She walks on';
    loom.styleNotes = '';
    await finishBatch(run);
    const clips = queueMocks.enqueueJob.mock.calls.map(([job]) => job).filter(({ kind }) => kind === 'video');
    expect(Object.fromEntries(clips.map(({ params }) => [params.fableLoom.transitionId || params.fableLoom.role, params.prompt])))
      .toEqual({ entry: 'The gate opens', hold: `The gate opens\n\n${HOLD_LOOP_ADDITION.text}`, 'tr-1': 'She walks on', 'tr-2': 'The gate opens' });
    expect(clips.flatMap(({ params }) => params.promptAdditions || [])).toEqual([HOLD_LOOP_ADDITION]);
  });

  it('fails a scene whose text was removed and queues nothing for it', async () => {
    const loom = structuredClone(sampleLoom);
    records.getLoom.mockResolvedValue(loom);
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1', { assetTypes: ['image'] });
    await vi.waitFor(() => expect(run.summary.queued).toBe(1));
    Object.assign(loom.episodes[0].nodes[1], { imagePrompt: '', prose: '' });
    queueMocks.mediaJobEvents.emit('completed', { id: 'job-1', result: { filename: 'node-1.png' } });
    await vi.waitFor(() => expect(run.status).toBe('failed'));

    const message = 'Scene has neither imagePrompt nor prose.';
    expect(run.error).toBe(message);
    expect(run.assets.find(({ nodeId }) => nodeId === 'node-2')).toMatchObject({ status: 'failed', error: message });
    expect(queueMocks.enqueueJob).toHaveBeenCalledTimes(1);
  });

  describe('a clip that its provider accepted and that never arrived', () => {
    const clipBatch = { videoMode: 'runway', assetTypes: ['video_entry'], nodeIds: ['node-1'] };
    const queuedClips = () => queueMocks.enqueueJob.mock.calls.filter(([job]) => job.kind === 'video');
    let loom;
    async function failClip({ accepted = true, videoMode = 'runway' } = {}) {
      loom = structuredClone(sampleLoom);
      loom.episodes[0].nodes.forEach((node) => { node.image = 'example-frame.png'; });
      loom.episodes[0].nodes[0].shot = { durationSeconds: 5 };
      records.getLoom.mockImplementation(async () => structuredClone(loom));
      settingsMocks.getSettings.mockResolvedValue({ videoGen: { [videoMode]: { apiKey: 'example-key' } } });
      const run = await startEpisodeProductionBatch('loom-1', 'ep-1', { ...clipBatch, videoMode });
      await vi.waitFor(() => expect(queuedClips()).toHaveLength(1));
      const job = { id: 'job-1', status: 'failed', ...queuedClips()[0][0], ...(accepted ? { remoteRequest: { request: {}, meta: {} } } : {}) };
      queueMocks.listJobs.mockReturnValue([job]);
      queueMocks.checkRemoteRequestAgain.mockImplementation(async (id) => ({ jobId: id, status: 'queued' }));
      queueMocks.mediaJobEvents.emit('failed', { ...job, error: 'This render may be billed' });
      await vi.waitFor(() => expect(run.status).toBe('failed'));
      return run;
    }

    it.each(['Resume', 'a new batch'])('is checked again by %s without a new request', async (action) => {
      const failed = await failClip();
      const run = action === 'Resume' ? resumeEpisodeProductionBatch(failed.id) : await startEpisodeProductionBatch('loom-1', 'ep-1', clipBatch);
      await vi.waitFor(() => expect(run.summary.queued).toBe(1));
      expect(queueMocks.checkRemoteRequestAgain).toHaveBeenCalledExactlyOnceWith('job-1');
      await finishBatch(run);
      expect(queuedClips()).toHaveLength(1);
    });

    it.each([5, 8])('resumes a collectable Reactor clip when the requested length is %is', async (seconds) => {
      const failed = await failClip({ videoMode: 'reactor' });
      expect(queuedClips()[0][0].params).toMatchObject({ mode: 'reactor', seconds: 5.167 });
      loom.episodes[0].nodes[0].shot.durationSeconds = seconds;
      const run = resumeEpisodeProductionBatch(failed.id);
      await vi.waitFor(() => expect(run.summary.queued).toBe(1));

      if (seconds === 5) {
        expect(queueMocks.checkRemoteRequestAgain).toHaveBeenCalledExactlyOnceWith('job-1');
        expect(queuedClips()).toHaveLength(1);
      } else {
        expect(queueMocks.checkRemoteRequestAgain).not.toHaveBeenCalled();
        expect(queuedClips()).toHaveLength(2);
        expect(queuedClips()[1][0].params).toMatchObject({ mode: 'reactor', seconds });
      }
      await finishBatch(run);
    });

    it.each(['the prompt changed', 'the start image changed', 'the shot got another length', 'the job has no open request'])('is rendered again when %s', async (reason) => {
      const run = await failClip({ accepted: reason !== 'the job has no open request' });
      if (reason === 'the prompt changed') loom.episodes[0].nodes[0].videoPrompt = 'A calmer clip';
      if (reason === 'the start image changed') {
        await writeFile(join(imagesDir, 'other-frame.png'), 'synthetic image fixture');
        loom.episodes[0].nodes[0].image = 'other-frame.png';
      }
      if (reason === 'the shot got another length') loom.episodes[0].nodes[0].shot.durationSeconds = 10;
      resumeEpisodeProductionBatch(run.id);
      await vi.waitFor(() => expect(queuedClips()).toHaveLength(2));
      expect(queueMocks.checkRemoteRequestAgain).not.toHaveBeenCalled();
    });
  });

  it('advances to the next dependency stage only after queue jobs complete', async () => {
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queueMocks.enqueueJob).toHaveBeenCalledTimes(1);
    expect(queueMocks.enqueueJob.mock.calls[0][0].kind).toBe('image');

    queueMocks.mediaJobEvents.emit('completed', {
      id: 'job-1',
      result: { filename: 'node-1.png' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queueMocks.enqueueJob.mock.calls.length).toBeGreaterThan(1);
    expect(queueMocks.enqueueJob.mock.calls.slice(1).some(([job]) => job.kind === 'video')).toBe(true);

    for (let stage = 0; stage < 4 && run.status === 'in_progress'; stage += 1) {
      for (const asset of run.assets.filter((candidate) => candidate.jobId
        && ['queued', 'running'].includes(candidate.status))) {
        queueMocks.mediaJobEvents.emit('completed', {
          id: asset.jobId,
          result: { filename: `${asset.jobId}.mp4` },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(run.status).toBe('completed');
    expect(snapshots.at(-1)).toMatchObject({ id: run.id, status: 'completed', summary: run.summary });
  });

  it('renders an episode with a path back to its opening scene to the end', async () => {
    const loom = decisionLoom();
    const [episode] = loom.episodes;
    Object.assign(episode.nodes[2], { playbackMode: 'cut', isEnding: false, endingLabel: '', transitions: [{ id: 'tr-3', targetNodeId: 'node-1', intent: 'Go back' }] });
    Object.assign(episode.storyOutline.scenes[2], { isEnding: false, endingLabel: '', transitions: [{ targetKey: 'node-1', intent: 'Go back' }] });
    records.getLoom.mockResolvedValue(loom);

    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    await finishBatch(run);
    expect(run.status).toBe('completed');
    expect(queueMocks.enqueueJob.mock.calls.map(([job]) => job.params.fableLoom).filter(({ role }) => role === 'image')
      .map(({ nodeId }) => nodeId)).toEqual(['node-1', 'node-2', 'node-3']);
  });

  it('leaves alone what the user adds to a scene while the batch runs', async () => {
    const loom = structuredClone(sampleLoom);
    records.getLoom.mockResolvedValue(loom);
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    await vi.waitFor(() => expect(run.assets.some(({ status }) => status === 'queued')).toBe(true));
    const [first, second] = loom.episodes[0].nodes;
    first.videoHistoryId = 'own-clip';
    second.image = 'example-frame.png';
    await finishBatch(run);

    const rendered = queueMocks.enqueueJob.mock.calls.map(([{ params }]) => `${params.fableLoom.nodeId} ${params.fableLoom.role}`);
    expect(rendered.sort()).toEqual(['node-1 image', 'node-2 entry']);
    expect(run.assets.filter(({ status }) => status === 'skipped').map(({ id }) => id).sort())
      .toEqual(['asset-node-1-video-entry', 'asset-node-2-still']);
    // The clip of the second scene starts from the image the user chose.
    expect(queueMocks.enqueueJob.mock.calls.map(([job]) => job).find(({ kind }) => kind === 'video').params.sourceImagePath).toBe(libraryFrame);
  });

  it('renders a hold loop in the old shape once and keeps the other loops', async () => {
    const loom = decisionLoom();
    const [node] = loom.episodes[0].nodes;
    node.playbackAssets = {
      holdLoopVideoHistoryIds: ['portrait-loop', 'other-loop'], audioOccupancy: { 'portrait-loop': { durationMs: 5000 } },
    };
    records.getLoom.mockResolvedValue(loom);
    videoHistoryMocks.loadHistory.mockResolvedValue([{ id: 'portrait-loop', width: 576, height: 1024 }]);
    records.attachNodePlaybackAsset.mockImplementation(async (_loomId, _episodeId, nodeId, clip) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const target = loom.episodes[0].nodes.find(({ id }) => id === nodeId);
      return Object.assign(target, withPlaybackClip(target, clip));
    });
    sceneVideoHookTesting.reset();
    initFableLoomSceneVideoHook();
    onTestFinished(() => sceneVideoHookTesting.reset());
    const hold = async () => (await planEpisodeProduction('loom-1', 'ep-1')).plannedAssets.find(({ role }) => role === 'hold');
    expect(await hold()).toMatchObject({ existingAssetId: 'portrait-loop', status: 'ready' });

    const loopsWhenDone = new Promise((resolve) => {
      const watch = ({ status }) => { if (status === 'completed') resolve([...node.playbackAssets.holdLoopVideoHistoryIds]); };
      fableLoomRunEvents.on('production', watch);
      onTestFinished(() => fableLoomRunEvents.off('production', watch));
    });
    const run = await startEpisodeProductionBatch('loom-1', 'ep-1', { assetTypes: ['video_hold'] });
    await vi.waitFor(() => expect(run.assets.some(({ status }) => status === 'queued')).toBe(true));
    for (const [job] of queueMocks.enqueueJob.mock.calls.filter(([{ kind }]) => kind === 'image')) {
      queueMocks.mediaJobEvents.emit('completed', { id: 'job-1', kind: 'image', params: {}, result: { filename: `${job.params.fableLoom.nodeId}.png` } });
    }
    await vi.waitFor(() => expect(queueMocks.enqueueJob.mock.calls.some(([{ kind }]) => kind === 'video')).toBe(true));
    const [job] = queueMocks.enqueueJob.mock.calls.map(([call]) => call).filter(({ kind }) => kind === 'video');
    queueMocks.mediaJobEvents.emit('completed', { id: 'job-2', kind: 'video', params: job.params, result: { generationId: 'landscape-loop' } });

    // The batch is over only when the scene has the clip, because the page reads both then.
    expect(await loopsWhenDone).toEqual(['landscape-loop', 'other-loop']);
    expect(node.playbackAssets.audioOccupancy).toEqual({});
    expect(await hold()).toMatchObject({ existingAssetId: 'landscape-loop', status: 'already_rendered' });
  });

  it.each([
    ['without a video prompt, and never sends it the prose', ''],
    ['with a video prompt', 'Aria asks: left or right?'],
  ])('tells a hold loop what to do in a story without a universe: %s', async (_case, videoPrompt) => {
    const loom = decisionLoom();
    Object.assign(loom.episodes[0].nodes[0], { videoPrompt, image: 'example-frame.png' });
    records.getLoom.mockResolvedValue(loom);
    await startEpisodeProductionBatch('loom-1', 'ep-1', { videoMode: 'local', assetTypes: ['video_hold'] });
    await vi.waitFor(() => expect(queueMocks.enqueueJob).toHaveBeenCalled());
    const { prompt, promptAdditions, fableLoom } = queueMocks.enqueueJob.mock.calls[0][0].params;
    expect(fableLoom.role).toBe('hold');
    const [addition] = promptAdditions;
    expect(promptAdditions).toEqual([{ id: 'hold-loop', label: 'Hold loop', text: expect.stringMatching(/^Hold loop: .*Nobody speaks/) }]);
    expect(prompt).toBe([videoPrompt, addition.text].filter(Boolean).join('\n\n'));
  });

  it('starts each clip of a draft or unbound scene from the image the same batch made', async () => {
    const loom = structuredClone(sampleLoom);
    loom.episodes[0].nodes[0].visualCanon = { mode: 'draft', characterAppearances: [], placeId: null, objectIds: [] };
    records.getLoom.mockResolvedValue(loom);
    const actual = await vi.importActual('./visualConditioning.js');
    visualConditioningMocks.compileFableLoomVisualRequest.mockImplementation(actual.compileFableLoomVisualRequest);
    visualConditioningMocks.fableLoomImageCapabilities.mockImplementation(actual.fableLoomImageCapabilities);
    visualConditioningMocks.fableLoomVideoCapabilities.mockImplementation(actual.fableLoomVideoCapabilities);
    await Promise.all(['node-1.png', 'node-2.png'].map((name) => writeFile(join(imagesDir, name), name)));

    const run = await startEpisodeProductionBatch('loom-1', 'ep-1');
    await finishBatch(run);

    const clips = queueMocks.enqueueJob.mock.calls.map(([job]) => job).filter(({ kind }) => kind === 'video');
    expect(clips.map(({ params }) => [params.fableLoom.nodeId, params.sourceImagePath]).sort()).toEqual([
      ['node-1', join(imagesDir, 'node-1.png')], ['node-2', join(imagesDir, 'node-2.png')],
    ]);
    for (const { params } of clips) {
      expect(params.visualConditioning).toMatchObject({ status: 'degraded', warnings: expect.arrayContaining(['Storyboard image is not approved']) });
    }
  });

  it('performs episodic continuity review returning structured findings', async () => {
    const review = await reviewEpisodeContinuity('loom-1', 'ep-1');
    expect(review.passed).toBe(true);
    expect(review.nodesEvaluated).toBe(2);
    expect(review.findings).toBeDefined();
  });

  it('plans and reviews an episode after its linked universe was deleted', async () => {
    universeBuilder.getUniverse.mockRejectedValue(universeError('Universe not found: univ-1', ERR_NOT_FOUND));
    await expect(planEpisodeProduction('loom-1', 'ep-1')).resolves.toHaveProperty('planningIssues');
    await expect(reviewEpisodeContinuity('loom-1', 'ep-1')).resolves.toHaveProperty('findings');

    universeBuilder.getUniverse.mockRejectedValue(Object.assign(new Error('down'), { status: 503 }));
    await expect(planEpisodeProduction('loom-1', 'ep-1')).rejects.toMatchObject({ status: 503 });
    await expect(reviewEpisodeContinuity('loom-1', 'ep-1')).rejects.toMatchObject({ status: 503 });
  });

  // The create form lets a person pick only a series (#26264).
  it('plans and reviews a story that has its universe through its series', async () => {
    const loom = { ...sampleLoom, universeId: null, seriesId: 'series-1', protagonistCharacterId: 'char-1' };
    records.getLoom.mockResolvedValue(loom);
    universeBuilder.getUniverse.mockImplementation(async (id) => (id === 'univ-1' ? sampleUniverse : { id, characters: [] }));
    getSeries.mockResolvedValue({ id: 'series-1', universeId: 'univ-1' });
    const findings = async () => JSON.stringify([
      await planEpisodeProduction('loom-1', 'ep-1'), await reviewEpisodeContinuity('loom-1', 'ep-1'),
    ]);
    expect(await findings()).not.toContain('linked Universe is unavailable');

    getSeries.mockRejectedValue(Object.assign(new Error('Series not found'), { code: SERIES_NOT_FOUND }));
    expect(await findings()).toContain('linked Universe is unavailable');
    getSeries.mockRejectedValue(Object.assign(new Error('down'), { status: 503 }));
    await expect(planEpisodeProduction('loom-1', 'ep-1')).rejects.toMatchObject({ status: 503 });

    // Its own link wins, also when the series links to another universe.
    records.getLoom.mockResolvedValue({ ...loom, universeId: 'univ-1' });
    getSeries.mockResolvedValue({ id: 'series-1', universeId: 'univ-2' });
    expect(await findings()).not.toContain('linked Universe is unavailable');
    expect(universeBuilder.getUniverse).not.toHaveBeenCalledWith('univ-2');
  });
});
