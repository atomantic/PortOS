import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { PATHS } from '../../lib/paths.js';
import { CLOUD_VIDEO_GEN_MODES } from '../../lib/generationModes.js';
import { captureMusicVideoEvidence } from '../../lib/musicVideo/musicVideoDependencies.js';

vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-greybox-video-') }));
afterAll(cleanupTempDataRoots);

vi.mock('../../lib/maintenanceAdmission.js', () => ({ maintenance: { run: (_kind, _resource, fn) => fn() } }));

const mocks = vi.hoisted(() => ({
  buildFederatedMediaRequest: vi.fn(),
  cleanupMultipartTemp: vi.fn(async () => {}),
  collectRemoteInputAssets: vi.fn(() => []),
  compileFableLoomVisualRequest: vi.fn(),
  enqueueJob: vi.fn(),
  fableLoomVideoCapabilities: vi.fn(),
  getIngredient: vi.fn(),
  listMediaForIngredient: vi.fn(),
  getMusicVideoProject: vi.fn(async () => null),
  getLoom: vi.fn(async () => null),
  prepareRemoteMediaJob: vi.fn(),
  prepareVideoGenParams: vi.fn(),
  preparePerformanceShot: vi.fn(async () => null),
  assertRevisionOpen: vi.fn(async () => {}),
  releasePerformanceRepairSubmission: vi.fn(async () => {}),
  prepareContinuityVideo: vi.fn(),
  assertProductionSubmission: vi.fn(async () => {}),
  resolveVideoModelSelection: vi.fn(),
  prepareSourceAudioWindow: vi.fn(),
  discardSourceAudioWindow: vi.fn(async () => ({ ok: true })),
  unlink: vi.fn(async () => {}),
  musicVideoClipCastReferences: vi.fn(async () => []),
  musicVideoClipReferences: vi.fn(async () => []),
}));

vi.mock('../catalog/catalogDB.js', () => ({ getIngredient: mocks.getIngredient, listMediaForIngredient: mocks.listMediaForIngredient }));

vi.mock('node:fs/promises', async (load) => ({ ...await load(), unlink: mocks.unlink }));
vi.mock('./modelSelection.js', () => ({ resolveVideoModelSelection: mocks.resolveVideoModelSelection }));
vi.mock('../federatedMedia/sourceAudio.js', async (load) => ({
  ...await load(),
  prepareSourceAudioWindow: mocks.prepareSourceAudioWindow,
  discardSourceAudioWindow: mocks.discardSourceAudioWindow,
}));

vi.mock('../../lib/federatedMediaRequest.js', () => ({
  buildFederatedMediaRequest: mocks.buildFederatedMediaRequest,
}));
vi.mock('../federatedMedia/inputAssets.js', () => ({
  collectRemoteInputAssets: mocks.collectRemoteInputAssets,
}));
vi.mock('../federatedMedia/remoteSubmission.js', () => ({
  prepareRemoteMediaJob: mocks.prepareRemoteMediaJob,
}));
vi.mock('../fableLoom/records.js', () => ({ getLoom: mocks.getLoom }));
vi.mock('../fableLoom/visualConditioning.js', () => ({
  compileFableLoomVisualRequest: mocks.compileFableLoomVisualRequest,
  fableLoomVideoCapabilities: mocks.fableLoomVideoCapabilities,
}));
vi.mock('../mediaJobQueue/index.js', () => ({ enqueueJob: mocks.enqueueJob }));
vi.mock('../musicVideo/projects/projects.js', () => ({ getProject: mocks.getMusicVideoProject }));
vi.mock('../musicVideo/clipCastReferences.js', () => ({ musicVideoClipCastReferences: mocks.musicVideoClipCastReferences, musicVideoClipReferences: mocks.musicVideoClipReferences }));
vi.mock('../musicVideo/performanceShot.js', () => ({ preparePerformanceShot: mocks.preparePerformanceShot }));
vi.mock('../musicVideo/revisionService.js', () => ({
  assertRevisionOpen: mocks.assertRevisionOpen,
  releasePerformanceRepairSubmission: mocks.releasePerformanceRepairSubmission,
}));
// Real unless a test supplies the shot's facts for one call.
vi.mock('../continuityAudit/videoInputs.js', async (load) => {
  const actual = await load();
  mocks.prepareContinuityVideo.mockImplementation(actual.prepareContinuityVideo);
  return { ...actual, prepareContinuityVideo: mocks.prepareContinuityVideo };
});
vi.mock('../musicVideo/production/productionService.js', () => ({ assertProductionSubmission: mocks.assertProductionSubmission }));
vi.mock('./prepareParams.js', async (importOriginal) => ({
  ...await importOriginal(),
  cleanupMultipartTemp: mocks.cleanupMultipartTemp,
  prepareVideoGenParams: mocks.prepareVideoGenParams,
}));

import { submitVideoGenJob } from './submitJob.js';
import { createProductionRule, deleteProductionRule, setProjectHouseRules } from '../productionRules/store.js';

const queued = { jobId: 'job-123', position: 2, status: 'queued' };

const localPrepared = (overrides = {}) => ({
  backend: 'local',
  cleanupStaged: vi.fn(async () => {}),
  pythonPath: '/example/python',
  effectiveModelId: 'local-model',
  effectiveModel: { id: 'local-model', runtime: 'mlx_video' },
  effectiveNumFrames: 121,
  mode: 'text',
  sourceImagePath: null,
  lastImagePath: null,
  audioFilePath: null,
  icReferencePaths: [],
  resolvedKeyframes: [],
  extendFromVideoPath: null,
  uploadedTempPath: null,
  uploadedTempPaths: [],
  loras: [],
  effectiveChunks: 1,
  effectiveChunkPrompts: undefined,
  effectiveContextFrames: undefined,
  ...overrides,
});

describe('submitVideoGenJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enqueueJob.mockReturnValue(queued);
    mocks.preparePerformanceShot.mockResolvedValue(null);
    mocks.getMusicVideoProject.mockResolvedValue(null);
  });

  it('submits a federated job with only the remote-media marker and its record tags', async () => {
    const request = { engine: 'video', modelId: 'remote-model' };
    const remoteMedia = { wireVersion: 1, peerId: 'peer-1', request };
    mocks.buildFederatedMediaRequest.mockReturnValue(request);
    mocks.prepareRemoteMediaJob.mockResolvedValue({
      peer: { id: 'peer-1' },
      remoteMedia,
    });

    await expect(submitVideoGenJob({
      prompt: 'Example shot',
      mediaProviderPeerId: 'peer-1',
      modelId: 'remote-model',
      musicVideoProjectId: 'mv-1',
      filmShot: { projectId: 'film-1', shotId: 'shot-1' },
      collectionName: 'Example collection',
    }, {})).resolves.toEqual({
      ...queued,
      generationId: queued.jobId,
      filename: `${queued.jobId}.mp4`,
      model: 'remote-model',
      mode: null,
      mediaProviderPeerId: 'peer-1',
    });
    expect(mocks.enqueueJob).toHaveBeenCalledWith({
      kind: 'video',
      params: {
        remoteMedia,
        musicVideoProjectId: 'mv-1',
        filmShot: { projectId: 'film-1', shotId: 'shot-1' },
        collectionName: 'Example collection',
      },
    });
    expect(mocks.prepareVideoGenParams).not.toHaveBeenCalled();
  });

  it('refuses temporal intent that the federated wire cannot express', async () => {
    await expect(submitVideoGenJob({ prompt: 'a clip', mediaProviderPeerId: 'peer-1', continuityStrategy: 'window' }, {}))
      .rejects.toMatchObject({ status: 400, code: 'MEDIA_PROVIDER_INPUT_UNSUPPORTED' });
    expect(mocks.prepareRemoteMediaJob).not.toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it('refuses Diffusion before dispatching to a federated peer', async () => {
    await expect(submitVideoGenJob({ prompt: 'a clip', mediaProviderPeerId: 'peer-1', ltxVideoDecoder: 'diffusion' }, {}))
      .rejects.toMatchObject({ status: 400, code: 'MEDIA_PROVIDER_INPUT_UNSUPPORTED' });
    expect(mocks.prepareRemoteMediaJob).not.toHaveBeenCalled();
  });

  it('enqueues the Diffusion setting for a local LTX 2.5 render', async () => {
    const effectiveModel = { id: 'ltx25-example', runtime: 'ltx25' };
    mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ effectiveModel }));
    await submitVideoGenJob({ prompt: 'a clip', modelId: effectiveModel.id, ltxVideoDecoder: 'diffusion' }, {});
    expect(mocks.enqueueJob.mock.calls[0][0].params).toMatchObject({ ltxVideoDecoder: 'diffusion' });
  });

  it.each(CLOUD_VIDEO_GEN_MODES)('refuses the %s hosted backend on a federated submission', async (backend) => {
    await expect(submitVideoGenJob({ prompt: 'a clip', mediaProviderPeerId: 'peer-1', backend }, {}))
      .rejects.toMatchObject({ status: 400, code: 'MEDIA_PROVIDER_INPUT_UNSUPPORTED' });
    expect(mocks.prepareRemoteMediaJob).not.toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it('submits a Grok job with the cloud response contract', async () => {
    const cleanupStaged = vi.fn(async () => {});
    mocks.prepareVideoGenParams.mockResolvedValue({
      backend: 'grok',
      cleanupStaged,
      grok: { grokPath: '/example/grok', aspectRatio: '16:9' },
      sourceImagePath: null,
      uploadedTempPath: null,
    });

    await expect(submitVideoGenJob({
      prompt: 'Example shot',
      backend: 'grok',
      width: 1280,
      height: 720,
      grokDuration: 10,
    }, {})).resolves.toEqual({
      ...queued,
      generationId: queued.jobId,
      filename: `${queued.jobId}.mp4`,
      model: 'grok',
      mode: 'grok',
    });
    expect(mocks.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'video',
      params: expect.objectContaining({ mode: 'grok', videoMode: 'text' }),
    }));
  });

  it('sends a Music Video shot cast sheets with its Grok still', async () => {
    const cast = [{ path: '/example/guest.png', label: 'Guest — cast sheet' }];
    mocks.musicVideoClipCastReferences.mockResolvedValueOnce(cast);
    mocks.prepareVideoGenParams.mockResolvedValue({
      backend: 'grok', cleanupStaged: vi.fn(async () => {}), grok: { grokPath: '/example/grok' },
      sourceImagePath: '/example/still.png', uploadedTempPath: null,
    });
    const tag = { projectId: 'mv-1', sceneId: 'shot-example' };
    await submitVideoGenJob({ prompt: 'a subject steps into view', backend: 'grok', mode: 'image', sourceImageFile: 'still.png', musicVideo: tag }, {});
    expect(mocks.musicVideoClipCastReferences).toHaveBeenCalledWith(tag, { startFrameLayout: false });
    expect(mocks.enqueueJob.mock.calls[0][0].params).toEqual(expect.objectContaining({ castReferences: cast, sourceImagePath: '/example/still.png' }));
  });

  it('sends a Music Video shot its clip references with its Gemini still, at the project aspect', async () => {
    const cast = [{ path: '/example/guest.png', label: 'Guest — cast sheet' }];
    mocks.musicVideoClipReferences.mockResolvedValueOnce(cast);
    mocks.prepareVideoGenParams.mockResolvedValue({
      backend: 'gemini', cleanupStaged: vi.fn(async () => {}),
      sourceImagePath: '/example/still.png', uploadedTempPath: null,
    });
    const tag = { projectId: 'mv-1', sceneId: 'shot-example' };
    await submitVideoGenJob({ prompt: 'a subject steps into view', backend: 'gemini', mode: 'image', sourceImageFile: 'still.png', musicVideo: tag }, {});
    expect(mocks.musicVideoClipReferences).toHaveBeenCalledWith(tag, 7);
    expect(mocks.enqueueJob.mock.calls[0][0].params).toEqual(expect.objectContaining({
      mode: 'gemini', modelId: 'gemini-omni-1.2-flash', castReferences: cast, sourceImagePath: '/example/still.png',
    }));
  });

  it('reserves one Gemini clip-reference slot for the end frame and forwards lastImagePath', async () => {
    const cast = [{ path: '/example/guest.png', label: 'Guest — cast sheet' }];
    mocks.musicVideoClipReferences.mockResolvedValueOnce(cast);
    mocks.prepareVideoGenParams.mockResolvedValue({
      backend: 'gemini', cleanupStaged: vi.fn(async () => {}),
      sourceImagePath: '/example/still.png', lastImagePath: '/example/end.png', uploadedTempPath: null,
    });
    const tag = { projectId: 'mv-1', sceneId: 'shot-example' };
    await submitVideoGenJob({
      prompt: 'a subject steps into view', backend: 'gemini', mode: 'image',
      sourceImageFile: 'still.png', lastImageFile: 'end.png', musicVideo: tag,
    }, {});
    expect(mocks.musicVideoClipReferences).toHaveBeenCalledWith(tag, 6);
    expect(mocks.enqueueJob.mock.calls[0][0].params).toEqual(expect.objectContaining({
      mode: 'gemini', modelId: 'gemini-omni-1.2-flash', castReferences: cast,
      sourceImagePath: '/example/still.png', lastImagePath: '/example/end.png',
    }));
  });

  it('submits a local job with the effective model response contract', async () => {
    const continuation = { requestedStrategy: 'frame', effectiveStrategy: 'frame', contextFrames: 0,
      actualHistoryFrames: 0, runtime: 'minimax_h3', capability: false, backendPin: null, unavailableReason: 'hardware evidence pending' };
    mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ effectiveContextFrames: 0, continuation }));

    await expect(submitVideoGenJob({
      prompt: 'Example shot',
      continuityStrategy: 'frame',
      width: 1280,
      height: 720,
    }, {})).resolves.toEqual({
      ...queued,
      generationId: queued.jobId,
      filename: `${queued.jobId}.mp4`,
      model: 'local-model',
      mode: 'local',
      canvas: {
        requested: { width: 1280, height: 720 },
        effective: { width: 1280, height: 704 },
        adjustmentReason: 'resolution-grid',
      },
    });
    expect(mocks.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'video',
      params: expect.objectContaining({
        pythonPath: '/example/python',
        numFrames: 121,
        mode: 'text',
        contextFrames: 0,
        continuityStrategy: 'frame',
        continuation,
      }),
    }));
    const params = mocks.enqueueJob.mock.calls[0][0].params;
    for (const key of ['textEncoderId', 'speedProfileId', 'i2vReferenceMode', 'chunkPrompts']) {
      expect(params).not.toHaveProperty(key);
    }
  });

  it('renders a local clip with the settings chosen on the form', async () => {
    const referenceVideoPaths = ['/example/videos/motion.mp4'];
    mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ referenceVideoPaths }));

    await submitVideoGenJob({ prompt: 'Example shot', tiling: 'spatial', textEncoderId: 'encoder-example',
      displaySleep: 'false', i2vReferenceMode: 'inspire' }, {});
    expect(mocks.enqueueJob.mock.calls[0][0].params).toMatchObject({ tiling: 'spatial', textEncoderId: 'encoder-example',
      displaySleep: false, i2vReferenceMode: 'inspire', referenceVideoPaths });
  });

  it('persists Mind provenance only from the internal submission option', async () => {
    mocks.prepareVideoGenParams.mockResolvedValue(localPrepared());

    await submitVideoGenJob({ prompt: 'Manual render', mindResearch: true }, {});
    expect(mocks.enqueueJob.mock.calls[0][0].params).not.toHaveProperty('mindResearch');
    const mindMediaOrigin = { kind: 'x-draft', accountId: 'account-example' };
    await submitVideoGenJob({ prompt: 'Mind render' }, {}, { mindResearch: true, mindMediaOrigin });
    expect(mocks.enqueueJob.mock.calls[1][0].params).toMatchObject({ mindResearch: true, mindMediaOrigin });
  });

  it('persists prepared chunk beats byte-for-byte into queued params', async () => {
    const chunkPrompts = [' \topening beat\n ', null, 'closing beat  '];
    mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ effectiveChunks: chunkPrompts.length, effectiveChunkPrompts: chunkPrompts }));

    await submitVideoGenJob({ prompt: 'Example shot', width: 1280, height: 720 }, {});
    expect(mocks.enqueueJob.mock.calls[0][0].params.chunkPrompts).toEqual(chunkPrompts);
  });

  it('cleans multipart uploads exactly once when submission fails', async () => {
    const failure = new Error('staging failed');
    const uploads = { sourceImage: { path: '/tmp/example-upload' } };
    mocks.prepareVideoGenParams.mockRejectedValue(failure);

    await expect(submitVideoGenJob({ prompt: 'Example shot' }, uploads)).rejects.toBe(failure);
    expect(mocks.cleanupMultipartTemp).toHaveBeenCalledTimes(1);
    expect(mocks.cleanupMultipartTemp).toHaveBeenCalledWith(uploads);
  });

  it('rolls staged assets back when enqueueing throws', async () => {
    const failure = new Error('queue full');
    const prepared = localPrepared();
    mocks.prepareVideoGenParams.mockResolvedValue(prepared);
    mocks.enqueueJob.mockImplementation(() => { throw failure; });

    await expect(submitVideoGenJob({ prompt: 'Example shot' }, {})).rejects.toBe(failure);
    expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
  });

  // Uniquely catches a dependency read rejecting after durable inputs exist but
  // before any queue job could own them (#12394).
  describe('releases every owned input when a project read rejects before enqueue (#12394)', () => {
    const ltx = { id: 'ltx25-example', name: 'LTX-2.5 Example', runtime: 'ltx25', frameStride: 8, maxNumFrames: 1017, supportedModes: ['image', 'a2v'] };
    const project = { id: 'mv-1', videoSettings: { generationMode: 'suppliedAudio' }, scenes: [{ sceneId: 'mvs-1', startSec: 2, endSec: 3, shotMode: 'cutaway' }] };

    it('a local supplied-audio clip releases its staged frame', async () => {
      const failure = new Error('project store unavailable');
      const uploads = { sourceImage: { path: '/example/tmp/upload' } };
      const prepared = localPrepared({ effectiveModel: ltx, mode: 'image', sourceImagePath: '/example/uploads/frame.png' });
      mocks.resolveVideoModelSelection.mockResolvedValue({ model: ltx, modelId: ltx.id });
      mocks.prepareVideoGenParams.mockResolvedValue(prepared);
      // The render-pool and model reads succeed; the read after staging rejects.
      mocks.getMusicVideoProject.mockResolvedValueOnce(project).mockResolvedValueOnce(project).mockRejectedValueOnce(failure);

      await expect(submitVideoGenJob({ prompt: 'skyline', backend: 'local', modelId: ltx.id, mode: 'a2v', fps: 24,
        _suppliedAudio: true, musicVideo: { projectId: 'mv-1', sceneId: 'mvs-1' } }, uploads)).rejects.toBe(failure);
      expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
      expect(mocks.cleanupMultipartTemp).toHaveBeenCalledWith(uploads);
      expect(mocks.prepareSourceAudioWindow).not.toHaveBeenCalled();
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });

    it('gives a local LTX cutaway its song slice from the start of the slice', async () => {
      const recording = 'example recording';
      mkdirSync(PATHS.music, { recursive: true });
      writeFileSync(join(PATHS.music, 'song.wav'), recording);
      const song = { ...project, uploadedAudioFilename: 'song.wav' };
      const slice = '/example/uploads/mv-source-audio.wav';
      const songInterval = { startSec: 2, endSec: 3 };
      const audioConditioning = { sourceSha256: createHash('sha256').update(recording).digest('hex'), startSample: 96000 };
      mocks.resolveVideoModelSelection.mockResolvedValue({ model: ltx, modelId: ltx.id });
      mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ effectiveModel: ltx, mode: 'a2v', sourceImagePath: '/example/uploads/frame.png' }));
      mocks.getMusicVideoProject.mockResolvedValue(song);
      mocks.prepareSourceAudioWindow.mockResolvedValue({ audioFilePath: slice, songInterval, audioConditioning,
        audioDependencies: captureMusicVideoEvidence(song, { sceneIds: [], composition: false }) });

      await submitVideoGenJob({ prompt: 'skyline', backend: 'local', modelId: ltx.id, mode: 'a2v', fps: 24, audioStartSec: 2,
        _suppliedAudio: true, musicVideo: { projectId: 'mv-1', sceneId: 'mvs-1' } }, {});
      expect(mocks.enqueueJob.mock.calls[0][0].params).toMatchObject({ audioFilePath: slice, audioStartSec: 0, audioConditioning,
        shotInstruction: { shotMode: 'cutaway', songInterval, audioConditioning } });
    });

    it('starts a local performance shot as an image render with its own song window', async () => {
      const slice = '/example/uploads/mv-performance-3.wav';
      const shotInstruction = { version: 2, shotMode: 'performance', audioWindow: { startSec: 2, endSec: 3, durationSec: 1 }, edit: { inSec: 0, outSec: 1, targetSec: 1 } };
      mocks.resolveVideoModelSelection.mockResolvedValue({ model: ltx, modelId: ltx.id });
      mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ effectiveModel: ltx, mode: 'image', sourceImagePath: '/example/uploads/frame.png' }));
      mocks.getMusicVideoProject.mockResolvedValue({ ...project, scenes: [{ ...project.scenes[0], shotMode: 'performance' }] });
      mocks.preparePerformanceShot.mockResolvedValue({ audioFilePath: slice, shotInstruction, modelId: null, resolution: null, enableTranscription: false });

      await submitVideoGenJob({ prompt: 'singer', backend: 'local', modelId: ltx.id, mode: 'a2v', fps: 24,
        _suppliedAudio: true, musicVideo: { projectId: 'mv-1', sceneId: 'mvs-1' } }, {});
      expect(mocks.prepareVideoGenParams.mock.calls[0][0].body).toMatchObject({ mode: 'image', _suppliedAudio: false });
      expect(mocks.prepareSourceAudioWindow).not.toHaveBeenCalled();
      expect(mocks.enqueueJob.mock.calls[0][0].params).toMatchObject({ mode: 'a2v', audioFilePath: slice, shotInstruction });
    });

    // Uniquely catches a supplied-audio project refusing a local model that cannot hear the song.
    it('renders a cutaway without its song window on a local model that cannot hear audio', async () => {
      const omni = { id: 'omni-example', name: 'Omni Example', runtime: 'fastvideo', supportedModes: ['image'] };
      mocks.resolveVideoModelSelection.mockResolvedValue({ model: omni, modelId: omni.id });
      mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ effectiveModel: omni, mode: 'image', sourceImagePath: '/example/uploads/frame.png' }));
      mocks.getMusicVideoProject.mockResolvedValue(project);
      mocks.enqueueJob.mockResolvedValue(queued);

      await expect(submitVideoGenJob({ prompt: 'skyline', backend: 'local', modelId: omni.id, mode: 'a2v', fps: 24,
        _suppliedAudio: true, musicVideo: { projectId: 'mv-1', sceneId: 'mvs-1' } }, {})).resolves.toMatchObject({ jobId: queued.jobId });
      expect(mocks.prepareVideoGenParams.mock.calls[0][0].body).toMatchObject({ mode: 'image', _suppliedAudio: false });
      expect(mocks.prepareSourceAudioWindow).not.toHaveBeenCalled();
      expect(mocks.enqueueJob.mock.calls[0][0].params.disableAudio).toBe(true);
    });

    it('a hosted performance shot releases its staged frame and sliced song excerpt', async () => {
      const failure = new Error('project store unavailable');
      const slice = '/example/uploads/mv-performance-1.wav';
      const prepared = { backend: 'fal', cleanupStaged: vi.fn(async () => {}), sourceImagePath: '/example/images/frame.png', uploadedTempPath: null };
      mocks.prepareVideoGenParams.mockResolvedValue(prepared);
      mocks.preparePerformanceShot.mockResolvedValue({ audioFilePath: slice, modelId: 'fal-lipsync-example', resolution: '1080P',
        enableTranscription: true, shotInstruction: { version: 1, shotMode: 'performance', edit: { inSec: 0 } } });
      // The render-pool read succeeds; the project-aspect read rejects.
      mocks.getMusicVideoProject.mockResolvedValueOnce(null).mockRejectedValueOnce(failure);

      await expect(submitVideoGenJob({ prompt: 'singer', backend: 'fal', mode: 'image',
        musicVideo: { projectId: 'mv-1', sceneId: 'mvs-1' } }, {})).rejects.toBe(failure);
      expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
      expect(mocks.unlink).toHaveBeenCalledWith(slice);
      expect(mocks.unlink).not.toHaveBeenCalledWith('/example/images/frame.png');
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });

    it('keeps owned inputs for the worker once the job is queued', async () => {
      const slice = '/example/uploads/mv-performance-1.wav';
      const prepared = { backend: 'fal', cleanupStaged: vi.fn(async () => {}), sourceImagePath: '/example/images/frame.png', uploadedTempPath: null };
      mocks.prepareVideoGenParams.mockResolvedValue(prepared);
      mocks.preparePerformanceShot.mockResolvedValue({ audioFilePath: slice, modelId: 'fal-lipsync-example', resolution: '1080P',
        enableTranscription: true, shotInstruction: { version: 1, shotMode: 'performance', edit: { inSec: 0 } } });

      await submitVideoGenJob({ prompt: 'singer', backend: 'fal', mode: 'image', musicVideo: { projectId: 'mv-1', sceneId: 'mvs-1' } }, {});
      expect(mocks.enqueueJob).toHaveBeenCalledTimes(1);
      expect(prepared.cleanupStaged).not.toHaveBeenCalled();
      expect(mocks.unlink).not.toHaveBeenCalled();
    });
  });

  it('rolls staged assets back when FableLoom compilation rejects', async () => {
    const failure = new Error('conditioning failed');
    const prepared = localPrepared();
    mocks.getLoom.mockResolvedValue({ renderSettings: {} });
    mocks.prepareVideoGenParams.mockResolvedValue(prepared);
    mocks.fableLoomVideoCapabilities.mockReturnValue({ modes: ['text'] });
    mocks.compileFableLoomVisualRequest.mockRejectedValue(failure);

    await expect(submitVideoGenJob({
      prompt: 'Example shot',
      fableLoom: { loomId: 'loom-example', sceneId: 'scene-example' },
    }, {})).rejects.toBe(failure);
    expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
  });

  // Uniquely catches a hosted backend losing its conditioning stub, or a local one stopping at the resolved model.
  it.each([
    ['grok', { id: 'grok-video', supportedModes: ['image'] }],
    ['fal', { id: 'fal-video', supportedModes: ['text', 'image'] }],
    ['runway', { id: 'runway-video', supportedModes: ['text', 'image'] }],
    ['reactor', { id: 'reactor-video', supportedModes: ['text', 'image'] }],
    ['local', { id: 'local-ltx', supportedModes: ['text'], revision: 'r1' }],
  ])('tells the FableLoom compile which model the %s backend renders with', async (backend, model) => {
    mocks.prepareVideoGenParams.mockResolvedValue(backend === 'local'
      ? localPrepared({ effectiveModel: model })
      : { backend, cleanupStaged: vi.fn(async () => {}), grok: { grokPath: '/example/grok' }, sourceImagePath: null, uploadedTempPath: null });
    mocks.fableLoomVideoCapabilities.mockReturnValue({ modes: ['text'] });
    mocks.compileFableLoomVisualRequest.mockResolvedValue({ prompt: 'p', negativePrompt: 'n', sourceImagePath: null, visualConditioning: { version: 1 } });

    await submitVideoGenJob({ prompt: 'Example shot', fableLoom: { loomId: 'loom-example', sceneId: 'scene-example' }, width: 640, height: 360 }, {});
    expect(mocks.fableLoomVideoCapabilities).toHaveBeenCalledWith({ backend, model });
    const { visualConditioning } = mocks.enqueueJob.mock.calls.at(-1)[0].params;
    expect(visualConditioning.render).toMatchObject({ provider: backend, modelId: model.id, modelRevision: model.revision ?? null });
  });

  it('renders a FableLoom scene from the compiled prompts and lists what PortOS added', async () => {
    const promptAdditions = [{ id: 'look', label: 'Look', text: 'Ink and wash.' }];
    mocks.prepareVideoGenParams.mockResolvedValue(localPrepared());
    mocks.compileFableLoomVisualRequest.mockResolvedValue({ prompt: 'Typed shot. Ink and wash.', negativePrompt: 'photo, text',
      promptAdditions, sourceImagePath: null, visualConditioning: null });

    await submitVideoGenJob({ prompt: 'Typed shot', negativePrompt: 'text', fableLoom: { loomId: 'loom-example', sceneId: 'scene-example' } }, {});
    expect(mocks.enqueueJob.mock.calls[0][0].params)
      .toMatchObject({ prompt: 'Typed shot. Ink and wash.', negativePrompt: 'photo, text', promptAdditions });
  });

  it.each([
    ['grok', 8, {}, { duration: 10 }, 10],
    ['grok', 8, { grokDuration: 6 }, { duration: 6 }, 6],
    ['reactor', 5, {}, { seconds: 5.167 }, 5.167],
    ['gemini', 8, {}, { mode: 'gemini' }, 10],
    ['google', 10, {}, { duration: 8 }, 8],
    ['local', 10, {}, { numFrames: 241, fps: 24 }, 241 / 24],
    ['local', 10, { numFrames: 121 }, { numFrames: 121 }, 121 / 24],
    ['local', undefined, {}, { numFrames: 121, fps: undefined }, null],
  ])('sizes a %s clip to a scene shot of %s s unless the request names a length, and tells the prompt', async (backend, durationSeconds, named, length, clipSeconds) => {
    mocks.getLoom.mockResolvedValue({ episodes: [{ id: 'ep-1', nodes: [{ id: 'node-1', shot: durationSeconds && { durationSeconds } }] }] });
    mocks.prepareVideoGenParams.mockResolvedValue(backend === 'local'
      ? localPrepared()
      : { backend, cleanupStaged: vi.fn(async () => {}), grok: { grokPath: '/example/grok' }, sourceImagePath: '/example/images/still.png', uploadedTempPath: null });
    mocks.compileFableLoomVisualRequest.mockResolvedValue({ prompt: 'p', negativePrompt: '', sourceImagePath: '/example/images/still.png', visualConditioning: null });

    await submitVideoGenJob({ prompt: 'Example shot', fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' }, ...named }, {});
    expect(mocks.enqueueJob.mock.calls.at(-1)[0].params).toMatchObject(length);
    expect(mocks.compileFableLoomVisualRequest).toHaveBeenCalledWith(expect.objectContaining({ clipSeconds }));
  });

  it('refuses a scene clip in a format the provider does not render, before the render is paid for', async () => {
    const cleanupStaged = vi.fn(async () => {});
    mocks.getLoom.mockResolvedValue({ renderSettings: { formatId: 'classic-4-3' }, episodes: [] });
    mocks.prepareVideoGenParams.mockResolvedValue({ backend: 'google', cleanupStaged, sourceImagePath: null, uploadedTempPath: null });
    await expect(submitVideoGenJob({ prompt: 'Example shot', fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' } }, {}))
      .rejects.toMatchObject({ code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED', message: expect.stringContaining('not 4:3') });
    expect(cleanupStaged).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it('enqueues a standalone fal lip sync with the staged voice clip, owned by the queue', async () => {
    mocks.prepareVideoGenParams.mockResolvedValue({
      backend: 'fal', cleanupStaged: vi.fn(async () => {}), sourceImagePath: '/example/images/face.png', uploadedTempPath: null,
      audioFilePath: '/example/uploads/video-audio-1.wav', uploadedTempPaths: ['/example/uploads/video-audio-1.wav'],
    });
    await submitVideoGenJob({ prompt: 'lip sync', backend: 'fal', falModelId: 'minimax/h3-max/lip-sync/image-to-video', mode: 'image' }, {});
    const { params } = mocks.enqueueJob.mock.calls.at(-1)[0];
    expect(params).toMatchObject({
      mode: 'fal', modelId: 'minimax/h3-max/lip-sync/image-to-video', sourceImagePath: '/example/images/face.png',
      audioFilePath: '/example/uploads/video-audio-1.wav', uploadedTempPaths: ['/example/uploads/video-audio-1.wav'],
      lipSync: { enableTranscription: false },
    });
  });

  describe('music-video performance shots (#8977)', () => {
    const musicVideo = { projectId: 'mv-1', sceneId: 'mvs-1' };
    const falPrepared = () => ({
      backend: 'fal', cleanupStaged: vi.fn(async () => {}),
      sourceImagePath: '/example/images/frame.png', uploadedTempPath: null,
    });

    it('enqueues the lip-sync model, song slice and shot instruction instead of a clip-length pin', async () => {
      const shotInstruction = { version: 1, shotMode: 'performance', edit: { inSec: 1.775, outSec: 3.275 } };
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      mocks.preparePerformanceShot.mockResolvedValue({
        audioFilePath: '/example/uploads/mv-performance-1.wav', shotInstruction,
        modelId: 'minimax/h3-max/lip-sync/image-to-video', resolution: '1080P', enableTranscription: true,
      });

      // A cutaway model/resolution pin and an audio request ride the same body;
      // the performance plan's lip-sync model and resolution replace them.
      await submitVideoGenJob({
        prompt: 'singer', backend: 'fal', falDuration: 6, falModelId: 'minimax/h3-max/image-to-video',
        falResolution: '1080p', falGenerateAudio: true, musicVideo, mode: 'image',
      }, {});
      expect(mocks.preparePerformanceShot).toHaveBeenCalledWith({
        musicVideo, backend: 'fal', sourceImagePath: '/example/images/frame.png', mode: 'image', resolution: '1080p',
        // A music-driven shot's picked model; a lip-sync scene ignores it.
        musicModelId: 'minimax/h3-max/image-to-video',
      });
      const { params } = mocks.enqueueJob.mock.calls[0][0];
      expect(params).toMatchObject({
        mode: 'fal', modelId: 'minimax/h3-max/lip-sync/image-to-video', resolution: '1080P',
        audioFilePath: '/example/uploads/mv-performance-1.wav',
        lipSync: { enableTranscription: true }, shotInstruction, musicVideo,
      });
      expect(params.duration).toBeUndefined();
      expect(params.generateAudio).toBeUndefined();
    });

    it('keeps the fal performance audio window when the Local supplied-audio default is overridden', async () => {
      const shotInstruction = { version: 1, shotMode: 'performance', performanceStyle: 'lipsync', edit: { inSec: 1, outSec: 2 } };
      const request = { ...musicVideo, songAudio: false, expectedShot: 'lipsync' };
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', videoSettings: { generationMode: 'suppliedAudio' },
        scenes: [{ sceneId: 'mvs-1', shotMode: 'performance' }] });
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      mocks.preparePerformanceShot.mockResolvedValue({ audioFilePath: '/example/uploads/performance.wav', shotInstruction,
        modelId: 'minimax/h3-max/lip-sync/image-to-video', resolution: '1080P', enableTranscription: false });

      await submitVideoGenJob({ prompt: 'singer', backend: 'fal', mode: 'image', musicVideo: request }, {});
      expect(mocks.preparePerformanceShot).toHaveBeenCalledWith(expect.objectContaining({ musicVideo: request, backend: 'fal' }));
      expect(mocks.enqueueJob.mock.calls[0][0].params).toMatchObject({ audioFilePath: '/example/uploads/performance.wav',
        modelId: 'minimax/h3-max/lip-sync/image-to-video', shotInstruction });
    });

    it.each([
      ['lipsync', { shotMode: 'cutaway' }, null],
      ['lipsync', { shotMode: 'performance' }, null],
      ['music', { shotMode: 'performance', performanceStyle: 'music' }, { shotInstruction: { performanceStyle: 'lipsync' } }],
      ['cutaway', { shotMode: 'cutaway' }, { shotInstruction: { performanceStyle: 'music' } }],
    ])('refuses %s when the saved or prepared shot type differs before enqueue', async (expectedShot, scene, performance) => {
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', ...scene }] });
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      if (performance) mocks.preparePerformanceShot.mockResolvedValue({ ...performance, audioFilePath: '/example/uploads/performance.wav' });
      await expect(submitVideoGenJob({ prompt: 'singer', backend: 'fal', mode: 'image',
        musicVideo: { ...musicVideo, expectedShot, songAudio: false } }, {}))
        .rejects.toMatchObject({ status: 409, code: 'MUSIC_VIDEO_SHOT_TYPE_CHANGED' });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
      if (performance) expect(mocks.unlink).toHaveBeenCalledWith('/example/uploads/performance.wav');
    });

    it('refuses a deferred storyboard clip if the shot changed from footage to a still', async () => {
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', composition: { mode: 'document' },
        scenes: [{ sceneId: 'mvs-1', visualLayer: 'still', referenceImageId: 'frame.png' }] });
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      await expect(submitVideoGenJob({ prompt: 'a shot', backend: 'fal', mode: 'image',
        musicVideo: { ...musicVideo, expectedShot: 'cutaway', storyboardStill: 'frame.png', songAudio: false } }, {}))
        .rejects.toMatchObject({ status: 409, code: 'MUSIC_VIDEO_STORYBOARD_STALE' });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });

    it('refuses a deferred storyboard clip if the selected still changes while preparing', async () => {
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', referenceImageId: 'other.png' }] });
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      await expect(submitVideoGenJob({ prompt: 'a shot', backend: 'fal', mode: 'image',
        musicVideo: { ...musicVideo, expectedShot: 'cutaway', storyboardStill: 'frame.png', songAudio: false } }, {}))
        .rejects.toMatchObject({ status: 409, code: 'MUSIC_VIDEO_STORYBOARD_STALE' });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });

    it('accepts a plain-video storyboard clip whose still layer is effectively footage', async () => {
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', visualLayer: 'still', referenceImageId: 'frame.png' }] });
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      await submitVideoGenJob({ prompt: 'a shot', backend: 'fal', mode: 'image',
        musicVideo: { ...musicVideo, expectedShot: 'cutaway', storyboardStill: 'frame.png', songAudio: false } }, {});
      expect(mocks.enqueueJob).toHaveBeenCalledOnce();
    });

    it('asks for the project aspect and crops the clip frames to it (a 9:16 project)', async () => {
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1' }], treatment: { brief: { aspectRatio: '9:16' } } });
      await submitVideoGenJob({ prompt: 'singer', backend: 'fal', falModelId: 'fal-ai/bytedance/omnihuman/v1.5', musicVideo, mode: 'image' }, {});
      expect(mocks.enqueueJob.mock.calls[0][0].params).toMatchObject({ aspectRatio: '9:16', frameAspect: '9:16' });
    });

    // Uniquely catches the server composing a shot clip differently from the shot card, or
    // adding look words and song timing a take that hears nothing would act out (#11317).
    it('composes a board clip from the director\'s text, adding each block as a labeled addition', async () => {
      const scene = {
        sceneId: 'mvs-1', startSec: 0, endSec: 4, camera: { move: 'fast-dolly-in', speed: 'fast', onBeat: true },
        direction: { motionClause: 'slow drift', actionContract: { version: 1, purpose: 'She leaves',
          actions: [{ startSec: 0, endSec: 1, subject: 'Singer', description: 'Offers a hand' }] } },
      };
      const project = { id: 'mv-1', scenes: [scene], concept: { style: 'grainy 16mm' },
        lyricCues: [{ startSec: 0.5, endSec: 1.5, text: 'hold on', words: [] }] };
      mocks.getMusicVideoProject.mockResolvedValue(project);
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      await submitVideoGenJob({ prompt: 'she turns away', backend: 'fal', mode: 'image', musicVideo: { ...musicVideo, compose: true } }, {});
      const silent = mocks.enqueueJob.mock.calls[0][0].params;
      expect(silent.prompt.startsWith('she turns away, slow drift, ')).toBe(true);
      expect(silent.prompt).toContain('Action 0.000s–1.000s: Singer');
      expect(silent.prompt).not.toContain('grainy 16mm');
      expect(silent.prompt).not.toContain('Lyric');
      expect(silent.prompt).not.toContain('downbeat');
      expect(silent.promptAdditions.map((item) => item.id)).toEqual(['shot-direction', 'lighting-continuity', 'camera-move', 'shot-actions', 'cast-lock']);

      // A take that hears the song gets the project look and the lyric timing, each listed.
      mocks.prepareVideoGenParams.mockResolvedValue({ ...falPrepared(), audioFilePath: '/example/uploads/song.wav' });
      await submitVideoGenJob({ prompt: 'she turns away', backend: 'fal', mode: 'image', musicVideo: { ...musicVideo, compose: true } }, {});
      const hearing = mocks.enqueueJob.mock.calls[1][0].params;
      expect(hearing.prompt).toContain('grainy 16mm');
      expect(hearing.prompt).toContain('Lyric 0.500s–1.500s: hold on');
      expect(hearing.prompt).toContain('land the move exactly on the downbeat');
      expect(hearing.promptAdditions.map((item) => item.id)).toContain('project-style');

      // A music-driven take on a reference model is told which reference is the song.
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      mocks.preparePerformanceShot.mockResolvedValue({
        audioFilePath: '/example/uploads/mv-performance-2.wav', modelId: 'minimax/h3-max/reference-to-video', resolution: '768P',
        shotInstruction: { version: 2, shotMode: 'performance', performanceStyle: 'music', songInterval: { startSec: 0, endSec: 4 }, edit: { inSec: 0 } },
      });
      await submitVideoGenJob({ prompt: 'she turns away', backend: 'fal', mode: 'image', musicVideo: { ...musicVideo, compose: true } }, {});
      const music = mocks.enqueueJob.mock.calls[2][0].params;
      expect(music).toMatchObject({ modelId: 'minimax/h3-max/reference-to-video', audioFilePath: '/example/uploads/mv-performance-2.wav' });
      expect(music.promptAdditions).toContainEqual({ id: 'audio-reference', label: 'Song audio reference',
        text: 'Audio 1 is the song playing under this shot: time the movement to its beat.' });
      expect(music.prompt.endsWith('. Audio 1 is the song playing under this shot: time the movement to its beat.')).toBe(true);
    });

    // Uniquely catches a rejected clip's note never reaching the slot's next render (#24578): the
    // stored prompt carries it, the chip lists it, and a card's switch or a newer unnoted take drops it.
    it('sends the note on the shot\'s last clip take as a labeled addition, unless it is switched off or superseded', async () => {
      const takes = [{ takeId: 't1', kind: 'video', assetId: 'old.mp4', note: 'the push is too fast', createdAt: '2026-01-01T00:00:00Z' }];
      const scene = { sceneId: 'mvs-1', startSec: 0, endSec: 4, takes };
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [scene] });
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      const noteChip = { id: 'take-note', label: 'Note on the last take', text: 'Change from the previous take: the push is too fast' };
      await submitVideoGenJob({ prompt: 'she turns away', backend: 'fal', mode: 'image', musicVideo: { ...musicVideo, compose: true } }, {});
      const sent = mocks.enqueueJob.mock.calls[0][0].params;
      expect(sent.prompt.endsWith('Change from the previous take: the push is too fast')).toBe(true);
      expect(sent.promptAdditions).toContainEqual(noteChip);

      await submitVideoGenJob({ prompt: 'she turns away', backend: 'fal', mode: 'image', musicVideo: { ...musicVideo, compose: true, takeNote: false } }, {});
      const off = mocks.enqueueJob.mock.calls[1][0].params;
      expect(off.prompt).not.toContain('Change from the previous take');
      expect(off.promptAdditions.map((item) => item.id)).not.toContain('take-note');

      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ ...scene,
        takes: [...takes, { takeId: 't2', kind: 'video', assetId: 'new.mp4', note: null, createdAt: '2026-01-02T00:00:00Z' }] }] });
      await submitVideoGenJob({ prompt: 'she turns away', backend: 'fal', mode: 'image', musicVideo: { ...musicVideo, compose: true } }, {});
      expect(mocks.enqueueJob.mock.calls[2][0].params.prompt).not.toContain('Change from the previous take');
    });

    // Catches clips that invent people (#24712): the lock rides the sent prompt and chips, and the card's switch drops it.
    it('sends a "People in frame" addition with a composed clip, unless it is switched off or the prompt is typed', async () => {
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', startSec: 0, endSec: 4 }] });
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      const compose = { ...musicVideo, compose: true };
      await submitVideoGenJob({ prompt: 'a harbor at dawn', backend: 'fal', mode: 'image', musicVideo: compose }, {});
      const sent = mocks.enqueueJob.mock.calls[0][0].params;
      expect(sent.promptAdditions).toContainEqual({ id: 'cast-lock', label: 'People in frame', text: 'No people appear at any point in the shot.' });
      expect(sent.prompt).toContain('No people appear at any point in the shot');

      for (const [index, flags] of [{ castLock: false }, { promptAsTyped: true }].entries()) {
        await submitVideoGenJob({ prompt: 'a harbor at dawn', backend: 'fal', mode: 'image', musicVideo: { ...compose, ...flags } }, {});
        const params = mocks.enqueueJob.mock.calls[index + 1][0].params;
        expect((params.promptAdditions || []).map((item) => item.id)).not.toContain('cast-lock');
        expect(params.prompt).not.toContain('No people appear');
      }
    });

    // Catches a house rule missing from what is sent or recorded, one that closes a singer's mouth, and a switch that reaches past its own render or video (#25770).
    it('sends the enabled house rules as one labeled addition after the shot\'s own text', async () => {
      const source = { by: 'owner', reason: null };
      const rules = await Promise.all([
        createProductionRule({ text: 'Nobody speaks.', appliesTo: 'clip', tags: ['silent'], enabled: true, source }),
        createProductionRule({ text: 'Only the people named here.', appliesTo: 'both', tags: [], enabled: true, source }),
        createProductionRule({ text: 'For stills.', appliesTo: 'still', tags: [], enabled: true, source }),
        createProductionRule({ text: 'Switched off.', appliesTo: 'both', tags: [], enabled: false, source }),
      ]);
      const send = async (tag = {}, scene = {}) => {
        mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', startSec: 0, endSec: 4, ...scene }] });
        mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
        await submitVideoGenJob({ prompt: 'a harbor at dawn', backend: 'fal', mode: 'image', musicVideo: { ...musicVideo, compose: true, promptAsTyped: true, ...tag } }, {});
        const { params } = mocks.enqueueJob.mock.calls.at(-1)[0];
        return { prompt: params.prompt, rules: params.promptAdditions?.find(({ id }) => id === 'house-rules')?.text };
      };
      const silent = await send();
      expect(silent).toEqual({ prompt: 'a harbor at dawn\n\nNobody speaks.\nOnly the people named here.', rules: 'Nobody speaks.\nOnly the people named here.' });
      for (const performanceStyle of ['words', 'music']) expect((await send({}, { shotMode: 'performance', performanceStyle })).rules).toBe('Only the people named here.');
      expect(await send({ houseRules: false })).toEqual({ prompt: 'a harbor at dawn', rules: undefined });
      expect(await send()).toEqual(silent);
      await setProjectHouseRules('music-video:mv-1', true);
      expect(await send()).toEqual({ prompt: 'a harbor at dawn', rules: undefined });

      mocks.prepareVideoGenParams.mockImplementation(async ({ body }) => ({ ...falPrepared(), prompt: body?.prompt }));
      const film = async (tag = {}) => {
        await submitVideoGenJob({ prompt: 'a pier in fog', backend: 'fal', mode: 'image', filmShot: { workId: 'wr-work-00000000-0000-4000-8000-000000000001', draftId: 'wr-draft-00000000-0000-4000-8000-000000000001', shotId: 'B1', ...tag } }, {});
        return mocks.enqueueJob.mock.calls.at(-1)[0].params;
      };
      const clip = await film();
      expect(clip.prompt).toBe('a pier in fog\n\nNobody speaks.\nOnly the people named here.');
      expect(clip.promptAdditions).toEqual([{ id: 'house-rules', label: 'House rules', text: 'Nobody speaks.\nOnly the people named here.' }]);
      expect((await film({ houseRules: false })).promptAdditions).toBeUndefined();
      await Promise.all(rules.map(({ id }) => deleteProductionRule(id)));
      expect((await film()).prompt).toBe('a pier in fog');
    });

    it('leaves a clip outside a music video at its own aspect', async () => {
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      await submitVideoGenJob({ prompt: 'a fox', backend: 'fal', mode: 'image' }, {});
      expect(mocks.enqueueJob.mock.calls[0][0].params).not.toHaveProperty('frameAspect');
    });

    it('refuses a performance shot the backend cannot render and releases what was staged', async () => {
      const prepared = { ...falPrepared(), backend: 'grok', grok: { grokPath: '/example/grok' } };
      mocks.prepareVideoGenParams.mockResolvedValue(prepared);
      const refusal = Object.assign(new Error('Grok video is cutaway-only'), { status: 400, code: 'MUSIC_VIDEO_PERFORMANCE_UNSUPPORTED' });
      mocks.preparePerformanceShot.mockRejectedValue(refusal);

      await expect(submitVideoGenJob({ prompt: 'singer', backend: 'grok', musicVideo }, {})).rejects.toBe(refusal);
      expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });

    describe('on local LTX', () => {
      const ltx = { id: 'ltx25-example', name: 'LTX-2.5 Example', runtime: 'ltx25', frameStride: 8, maxNumFrames: 1017 };
      const slice = '/example/uploads/mv-performance-2.wav';
      const shotInstruction = {
        version: 2, shotMode: 'performance', audioWindow: { startSec: 2.003, endSec: 6.203, durationSec: 4.2 },
        edit: { inSec: 0, outSec: 4.2, targetSec: 4.2 },
      };
      beforeEach(() => {
        mocks.preparePerformanceShot.mockResolvedValue({ audioFilePath: slice, shotInstruction, modelId: null, resolution: null, enableTranscription: false });
      });

      it('renders the song window as LTX audio-to-video on a canvas that covers it', async () => {
        mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({
          effectiveModel: ltx, mode: 'image', sourceImagePath: '/example/images/frame.png', uploadedTempPaths: ['/example/uploads/frame.png'],
        }));
        await submitVideoGenJob({ prompt: 'singer', backend: 'local', modelId: ltx.id, mode: 'image', disableAudio: true, fps: 24, musicVideo }, {});
        const { params } = mocks.enqueueJob.mock.calls[0][0];
        // 4.2 s at 24 fps needs 102 frames; the LTX 8n+1 grid rounds that to 105.
        expect(params).toMatchObject({
          mode: 'a2v', numFrames: 105, audioFilePath: slice, audioStartSec: 0, disableAudio: false, shotInstruction,
          uploadedTempPaths: ['/example/uploads/frame.png', slice],
        });
        expect(params).not.toHaveProperty('lipSync');
      });

      // Uniquely catches MiniMax H3 Ref2VA (image + audio only) being refused
      // for lip-sync, or sent a frame count off its 17n+5 grid.
      it('renders the song window on MiniMax H3 Ref2VA at its covering frame count', async () => {
        const ref2va = { id: 'ref2va-example', name: 'Ref2VA Example', runtime: 'minimax_h3_ref2va', supportedModes: ['a2v'], frameOptions: [107, 124, 141], fpsOptions: [24] };
        mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ effectiveModel: ref2va, mode: 'image', sourceImagePath: '/example/images/frame.png' }));
        await submitVideoGenJob({ prompt: 'singer', backend: 'local', modelId: ref2va.id, mode: 'image', fps: 24, musicVideo }, {});
        expect(mocks.enqueueJob.mock.calls[0][0].params).toMatchObject({ mode: 'a2v', numFrames: 107, audioFilePath: slice, audioStartSec: 0, disableAudio: false });
      });

      it('renders a local cutaway silent unless the song conditions it', async () => {
        mocks.preparePerformanceShot.mockResolvedValue(null);
        mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ effectiveModel: ltx, mode: 'image' }));
        await submitVideoGenJob({ prompt: 'skyline', backend: 'local', mode: 'image', musicVideo }, {});
        mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ effectiveModel: ltx, mode: 'a2v' }));
        await submitVideoGenJob({ prompt: 'skyline', backend: 'local', mode: 'a2v', musicVideo }, {});
        await submitVideoGenJob({ prompt: 'skyline', backend: 'local', mode: 'a2v' }, {});
        expect(mocks.enqueueJob.mock.calls.map(([job]) => job.params.disableAudio)).toEqual([true, false, false]);
      });

      it('refuses a local model without audio-to-video and releases the slice and staged inputs', async () => {
        const prepared = localPrepared({ effectiveModel: { id: 'wan-example', name: 'Example Wan', runtime: 'wan22' }, mode: 'image' });
        mocks.prepareVideoGenParams.mockResolvedValue(prepared);
        await expect(submitVideoGenJob({ prompt: 'singer', backend: 'local', mode: 'image', musicVideo }, {}))
          .rejects.toMatchObject({ status: 400, code: 'MUSIC_VIDEO_PERFORMANCE_UNSUPPORTED', message: expect.stringMatching(/Example Wan cannot lip-sync/) });
        expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
        expect(mocks.enqueueJob).not.toHaveBeenCalled();
      });
    });

    it('refuses a kickoff tagged for a revision that has since closed, as the last step before the queue write (#9011)', async () => {
      const closed = Object.assign(new Error('This revision is already canceled'), { status: 409, code: 'REVISION_CLOSED' });
      mocks.assertRevisionOpen.mockRejectedValueOnce(closed);
      const tagged = { ...musicVideo, revisionId: 'mvr-1' };
      const prepared = falPrepared();
      mocks.prepareVideoGenParams.mockResolvedValue(prepared);

      await expect(submitVideoGenJob({ prompt: 'singer', backend: 'fal', musicVideo: tagged }, {})).rejects.toBe(closed);
      expect(mocks.assertRevisionOpen).toHaveBeenCalledWith('mv-1', 'mvr-1', { sceneId: musicVideo.sceneId, kind: 'video' });
      // The check runs immediately before enqueueJob — after staging, not before
      // it — so the race window against a concurrent cancel is as small as this
      // request can make it; a refusal there still rolls back what was staged.
      expect(mocks.prepareVideoGenParams).toHaveBeenCalledTimes(1);
      expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });

    it('does not check for a revision when the tag carries no revisionId', async () => {
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      await submitVideoGenJob({ prompt: 'singer', backend: 'fal', musicVideo }, {});
      expect(mocks.assertRevisionOpen).not.toHaveBeenCalled();
    });

    it('refuses generated footage when the brief names tools and none makes video, and queues once a video tool is selected', async () => {
      const prepared = falPrepared();
      mocks.prepareVideoGenParams.mockResolvedValue(prepared);
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [], automation: { tools: ['image:codex', 'code:render'] }, productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 } });
      await expect(submitVideoGenJob({ prompt: 'selected shot', backend: 'fal', musicVideo }, {})).rejects.toMatchObject({ status: 409, code: 'MUSIC_VIDEO_NO_VIDEO_TOOL' });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
      expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);

      // A brief naming no tools restricts nothing; one naming a video tool dispatches.
      for (const automation of [undefined, { tools: [] }, { tools: ['image:codex', 'video:fal'] }]) {
        mocks.enqueueJob.mockReturnValue(queued);
        mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1' }], automation });
        await expect(submitVideoGenJob({ prompt: 'selected shot', backend: 'fal', musicVideo }, {})).resolves.toMatchObject({ jobId: 'job-123' });
      }
    });

    it('records the quoted fal estimate on a board-started clip but not on a production-run step (#10157)', async () => {
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', startSec: 0, endSec: 5 }] });
      await submitVideoGenJob({ prompt: 'selected shot', backend: 'fal', musicVideo }, {});
      expect(mocks.enqueueJob.mock.calls.at(-1)[0].params.musicVideoCostUsd).toBeGreaterThan(0);
      await submitVideoGenJob({ prompt: 'selected shot', backend: 'fal', musicVideo: { ...musicVideo, productionRunId: 'mvpr-1', productionStepKey: 'k' } }, {});
      expect(mocks.enqueueJob.mock.calls.at(-1)[0].params).not.toHaveProperty('musicVideoCostUsd');
    });

    it('refuses new H3 image-reference costs at the production queue boundary when a dollar cap applies', async () => {
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      mocks.musicVideoClipReferences.mockResolvedValueOnce([{ path: '/example/rider.png', label: 'Rider' }]);
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', startSec: 0, endSec: 5 }],
        productionRuns: [{ id: 'mvpr-1', limits: { spendCapUsd: 1 } }] });
      await expect(submitVideoGenJob({ prompt: 'selected shot', backend: 'fal', falModelId: 'minimax/h3-max/reference-to-video',
        musicVideo: { ...musicVideo, productionRunId: 'mvpr-1', productionStepKey: 'k' } }, {}))
        .rejects.toMatchObject({ code: 'PRODUCTION_COST_UNKNOWN' });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });

    it('refuses a paid clip if its resolved references differ from the shot card', async () => {
      mocks.prepareVideoGenParams.mockResolvedValue(falPrepared());
      mocks.musicVideoClipReferences.mockResolvedValueOnce([{ path: '/example/new-rider.png', label: 'Rider' }]);
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', startSec: 0, endSec: 5 }] });
      await expect(submitVideoGenJob({ prompt: 'selected shot', backend: 'fal', falModelId: 'minimax/h3-max/reference-to-video',
        musicVideo: { ...musicVideo, expectedClipReferenceFiles: ['previous-rider.png'] } }, {}))
        .rejects.toMatchObject({ code: 'MUSIC_VIDEO_CLIP_REFERENCES_CHANGED' });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });

    it('stamps the quoted runway estimate on a board-started clip but not on a production-run step (#10157)', async () => {
      mocks.prepareVideoGenParams.mockResolvedValue({ ...falPrepared(), backend: 'runway' });
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', startSec: 0, endSec: 5 }] });
      await submitVideoGenJob({ prompt: 'selected shot', backend: 'runway', musicVideo }, {});
      const { params } = mocks.enqueueJob.mock.calls.at(-1)[0];
      expect(params.musicVideoCostUsd).toBeGreaterThan(0);
      expect(params.musicVideoCostModelId).toEqual(expect.any(String));
      await submitVideoGenJob({ prompt: 'selected shot', backend: 'runway', musicVideo: { ...musicVideo, productionRunId: 'mvpr-1', productionStepKey: 'k' } }, {});
      expect(mocks.enqueueJob.mock.calls.at(-1)[0].params).not.toHaveProperty('musicVideoCostUsd');
    });

    it('refuses a performance slice cut for a scene whose timing has since changed', async () => {
      const prepared = falPrepared();
      mocks.prepareVideoGenParams.mockResolvedValue(prepared);
      mocks.preparePerformanceShot.mockResolvedValue({ audioFilePath: '/example/uploads/mv-performance-1.wav', modelId: 'lip-sync', resolution: '1080P',
        enableTranscription: true, shotInstruction: { version: 1, shotMode: 'performance', songInterval: { startSec: 0, endSec: 4 }, edit: { inSec: 0 } } });
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', startSec: 0, endSec: 5 }] });

      await expect(submitVideoGenJob({ prompt: 'singer', backend: 'fal', mode: 'image', musicVideo }, {}))
        .rejects.toMatchObject({ status: 409, code: 'MUSIC_VIDEO_SHOT_TIMING_CHANGED' });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
      expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
    });

    it('refuses supplied audio prepared against a song that has since changed', async () => {
      const prepared = { ...falPrepared(), audio: { audioDependencies: null, audioConditioning: { startSample: 0 } } };
      mocks.prepareVideoGenParams.mockResolvedValue(prepared);
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', startSec: 0, endSec: 5 }] });

      await expect(submitVideoGenJob({ prompt: 'selected shot', backend: 'fal', musicVideo }, {}))
        .rejects.toMatchObject({ status: 409, code: 'MUSIC_VIDEO_AUDIO_SOURCE_CHANGED' });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
      expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
    });

    it('checks the current production policy after video preparation, before queueing', async () => {
      const changed = Object.assign(new Error('The approved plan changed'), { status: 409, code: 'PRODUCTION_BASIS_CHANGED' });
      const prepared = falPrepared();
      mocks.prepareVideoGenParams.mockResolvedValue(prepared);
      mocks.assertProductionSubmission.mockRejectedValueOnce(changed);
      const tagged = { ...musicVideo, productionRunId: 'mvpr-1', productionStepKey: 'clip:scene:base:1' };

      await expect(submitVideoGenJob({ prompt: 'selected shot', backend: 'fal', musicVideo: tagged }, {})).rejects.toBe(changed);
      expect(mocks.prepareVideoGenParams).toHaveBeenCalledTimes(1);
      expect(mocks.assertProductionSubmission).toHaveBeenCalledWith('mv-1', 'mvpr-1', tagged.productionStepKey,
        { sceneId: musicVideo.sceneId, kind: 'video' });
      expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });
  });

  describe('carries the run window, song, facts and shot to the queue', () => {
    it.each([
      { startAt: '2030-01-01T01:00:00.000Z', stopBy: '2030-01-01T07:00:00.000Z' },
      { startAt: '2030-01-01T01:00:00.000Z' },
      { stopBy: '2030-01-01T07:00:00.000Z' },
    ])('keeps the overnight run window %o', async (schedule) => {
      mocks.prepareVideoGenParams.mockResolvedValue(localPrepared());

      await submitVideoGenJob({ prompt: 'Overnight shot', schedule }, {});
      expect(mocks.enqueueJob.mock.calls[0][0].params.schedule).toEqual(schedule);
    });

    it('adds continuity facts to the prompt as labeled additions and saves them for the check', async () => {
      const chip = { id: 'coat', label: 'Continuity: coat', text: 'The coat stays red.', referenceImages: [] };
      const audit = { factsHash: 'facts-example', chips: [chip] };
      mocks.prepareContinuityVideo.mockImplementationOnce(async (body) => ({ body, chips: [chip], audit }));
      mocks.prepareVideoGenParams.mockResolvedValue(localPrepared());

      await submitVideoGenJob({ prompt: 'A walk in the rain', continuityShot: { shotId: 'shot-1' } }, {});
      const { params } = mocks.enqueueJob.mock.calls[0][0];
      expect(params.prompt).toBe('A walk in the rain\n\nThe coat stays red.');
      expect(params.promptAdditions).toEqual([{ id: 'continuity-coat', label: chip.label, text: chip.text, referenceImages: [] }]);
      expect(params.continuityAudit).toEqual(audit);
    });

    // The vivix case sits exactly on its 15 s ceiling.
    it.each([
      ['vivix', 'vivixDuration', 15],
      ['higgsfield', 'higgsfieldDuration', 10],
    ])('sends a %s shot its song slice, and deletes it if the queue refuses', async (backend, durationField, seconds) => {
      const recording = 'example recording';
      mkdirSync(PATHS.music, { recursive: true });
      writeFileSync(join(PATHS.music, 'song.wav'), recording);
      const project = { id: 'mv-1', uploadedAudioFilename: 'song.wav',
        scenes: [{ sceneId: 'mvs-1', startSec: 0, endSec: seconds, shotMode: 'cutaway' }] };
      const slice = '/example/uploads/mv-source-audio.wav';
      mocks.getMusicVideoProject.mockResolvedValue(project);
      mocks.prepareVideoGenParams.mockImplementation(async () => (
        { backend, cleanupStaged: vi.fn(async () => {}), sourceImagePath: '/example/images/frame.png', uploadedTempPath: null }));
      mocks.prepareSourceAudioWindow.mockResolvedValue({
        audioFilePath: slice,
        audioDependencies: captureMusicVideoEvidence(project, { sceneIds: [], composition: false }),
        songInterval: { startSec: 0, endSec: seconds },
        audioConditioning: { sourceSha256: createHash('sha256').update(recording).digest('hex'), startSample: 0 },
      });
      const submit = () => submitVideoGenJob({ prompt: 'A dancer turns', backend, mode: 'image', [durationField]: seconds,
        musicVideo: { projectId: 'mv-1', sceneId: 'mvs-1', songAudio: true } }, {});

      await submit();
      expect(mocks.enqueueJob.mock.calls[0][0].params).toMatchObject({ audioFilePath: slice, uploadedTempPaths: [slice] });
      expect(mocks.discardSourceAudioWindow).not.toHaveBeenCalled();

      const failure = new Error('queue full');
      mocks.enqueueJob.mockRejectedValueOnce(failure);
      await expect(submit()).rejects.toBe(failure);
      expect(mocks.discardSourceAudioWindow).toHaveBeenCalledWith(slice);
    });

    it('refuses a Vivix song reference longer than 15 seconds', async () => {
      mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', scenes: [{ sceneId: 'mvs-1', startSec: 0, endSec: 16 }] });
      mocks.prepareVideoGenParams.mockResolvedValue({ backend: 'vivix', cleanupStaged: vi.fn(async () => {}), sourceImagePath: null });

      await expect(submitVideoGenJob({ prompt: 'A dancer turns', backend: 'vivix', mode: 'image', vivixDuration: 16,
        musicVideo: { projectId: 'mv-1', sceneId: 'mvs-1', songAudio: true } }, {}))
        .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR', message: expect.stringContaining('at most 15 seconds') });
      expect(mocks.prepareSourceAudioWindow).not.toHaveBeenCalled();
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });

    it('returns a performance repair its attempt when the queue refuses the render', async () => {
      const failure = new Error('queue full');
      mocks.prepareVideoGenParams.mockResolvedValue({ backend: 'fal', cleanupStaged: vi.fn(async () => {}),
        sourceImagePath: '/example/images/frame.png', uploadedTempPath: null });
      mocks.preparePerformanceShot.mockResolvedValue({ audioFilePath: '/example/uploads/performance.wav',
        modelId: 'fal-lipsync-example', resolution: '1080P', enableTranscription: false,
        shotInstruction: { version: 1, shotMode: 'performance', repair: { attempt: 1 } } });
      mocks.enqueueJob.mockRejectedValueOnce(failure);

      await expect(submitVideoGenJob({ prompt: 'singer', backend: 'fal', mode: 'image',
        musicVideo: { projectId: 'mv-1', sceneId: 'mvs-1', revisionId: 'rev-1' } }, {})).rejects.toBe(failure);
      expect(mocks.releasePerformanceRepairSubmission).toHaveBeenCalledWith('mv-1', 'rev-1');
    });

    it('refuses Diffusion decoding on a local model that cannot do it', async () => {
      mocks.prepareVideoGenParams.mockResolvedValue(localPrepared());

      await expect(submitVideoGenJob({ prompt: 'a clip', ltxVideoDecoder: 'diffusion' }, {}))
        .rejects.toMatchObject({ status: 400, code: 'VIDEO_DECODER_UNSUPPORTED' });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });
  });
});

// Regression: client-built prompts could bypass current shot timing and lose padded-window intent.
describe('shot intent at the video submission boundary', () => {
  const contract = { version: 1, purpose: 'The listener decides to stay',
    actions: [{ startSec: 0, endSec: 1, subject: 'Singer', description: 'Offers a hand' }],
    reactions: [{ startSec: 1, endSec: 2, subject: 'Listener', description: 'Accepts' }],
    acceptanceCriteria: ['Both actions are visible'],
  };
  const project = () => ({ scenes: [{ sceneId: 's', startSec: 10, endSec: 14, direction: { actionContract: contract } }],
    lyricCues: [{ text: 'Stay', startSec: 10.5, endSec: 11.5, words: [{ w: 'Stay', startSec: 10.5, endSec: 11.5 }] }],
    audioAnalysis: { features: { onsets: { low: [10.75], mid: [], high: [] } } },
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enqueueJob.mockReturnValue(queued);
    mocks.prepareVideoGenParams.mockResolvedValue(localPrepared());
    mocks.preparePerformanceShot.mockResolvedValue(null);
    mocks.getMusicVideoProject.mockResolvedValue(project());
  });

  it('queues current action/reaction and immutable intent even when the client omitted it', async () => {
    await submitVideoGenJob({ prompt: 'Legacy free text', musicVideo: { projectId: 'p', sceneId: 's' } }, {});
    const { params } = mocks.enqueueJob.mock.calls[0][0];
    expect(params.prompt).toContain('Legacy free text');
    expect(params.prompt).toContain('Reaction 1.000s–2.000s: Listener');
    expect(params.shotInstruction.actionContract).toEqual(contract);
  });

  // Regression: a model that hears no audio acted out song cues and look words ("film falling onto the bed").
  it('sends a take that hears no audio plain physical motion, without song cues or look words', async () => {
    mocks.getMusicVideoProject.mockResolvedValue({ ...project(), concept: { style: 'grainy 35mm Kodak look' } });
    await submitVideoGenJob({ prompt: 'Her head drops onto the pillow on "Sleep", grainy 35mm Kodak look, camera holds', musicVideo: { projectId: 'p', sceneId: 's' } }, {});
    const { params } = mocks.enqueueJob.mock.calls[0][0];
    expect(params.prompt).toContain('Her head drops onto the pillow, camera holds');
    expect(params.prompt).toContain('Action 0.000s–1.000s: Singer — Offers a hand');
    expect(params.prompt).not.toMatch(/Sleep|Kodak|grain|Word \d|Musical onsets/);
  });

  // #24989: a Remix / Continue from Video Gen is a free-form candidate, sent as typed and not judged against the shot's planned clip.
  it('sends a candidate take byte-for-byte and accepts a clip shorter than the shot contract', async () => {
    mocks.getMusicVideoProject.mockResolvedValue({ ...project(), concept: { style: 'grainy 35mm Kodak look' } });
    const prompt = 'She shakes her head on "Sleep", grainy 35mm Kodak look';
    mocks.prepareVideoGenParams.mockResolvedValue({ backend: 'fal', cleanupStaged: vi.fn(), sourceImagePath: '/example/frame.png' });
    const musicVideo = { projectId: 'p', sceneId: 's', promptAsTyped: true };
    await expect(submitVideoGenJob({ prompt, backend: 'fal', falDuration: 1, musicVideo }, {})).rejects.toMatchObject({ code: 'MUSIC_VIDEO_ACTION_CONTRACT_INVALID' });
    mocks.enqueueJob.mockClear();
    await submitVideoGenJob({ prompt, backend: 'fal', falDuration: 1, musicVideo: { ...musicVideo, candidate: true } }, {});
    const { params } = mocks.enqueueJob.mock.calls[0][0];
    expect(params.prompt).toBe(prompt);
    expect(params.musicVideo).toMatchObject({ projectId: 'p', sceneId: 's', candidate: true });
  });

  // Adam: the shot card's Render sends what the card shows, nothing the director cannot see.
  it('sends a shot card Render prompt exactly as typed', async () => {
    mocks.getMusicVideoProject.mockResolvedValue({ ...project(), concept: { style: 'grainy 35mm Kodak look' } });
    const prompt = 'She shakes her head on "Sleep", grainy 35mm Kodak look';
    await submitVideoGenJob({ prompt, musicVideo: { projectId: 'p', sceneId: 's', promptAsTyped: true } }, {});
    const { params } = mocks.enqueueJob.mock.calls[0][0];
    expect(params.prompt).toBe(prompt);
    expect(params.shotInstruction.actionContract).toEqual(contract);
  });

  it('still re-times a card-typed performance prompt to its padded song slice', async () => {
    mocks.prepareVideoGenParams.mockResolvedValue({ backend: 'fal', cleanupStaged: vi.fn(), sourceImagePath: '/example/frame.png' });
    mocks.preparePerformanceShot.mockResolvedValue({ audioFilePath: '/example/audio.wav', modelId: 'lip-sync', resolution: '1080P',
      shotInstruction: { version: 1, shotMode: 'performance', songInterval: { startSec: 10, endSec: 14 }, edit: { inSec: 1.5, outSec: 5.5 } } });
    await submitVideoGenJob({ prompt: 'Typed\nShot intent (clip-relative seconds):\nAction 0.000s–1.000s: Singer\nEnd shot intent.', backend: 'fal',
      musicVideo: { projectId: 'p', sceneId: 's', promptAsTyped: true } }, {});
    const { params } = mocks.enqueueJob.mock.calls[0][0];
    expect(params.prompt.startsWith('Typed\n')).toBe(true);
    expect(params.prompt).toContain('Action 1.500s–2.500s: Singer');
    expect(params.prompt).not.toContain('Action 0.000s–1.000s');
  });

  it('shifts contract and words into a padded performance window exactly once', async () => {
    mocks.prepareVideoGenParams.mockResolvedValue({ backend: 'fal', cleanupStaged: vi.fn(), sourceImagePath: '/example/frame.png' });
    mocks.preparePerformanceShot.mockResolvedValue({ audioFilePath: '/example/audio.wav', modelId: 'lip-sync', resolution: '1080P',
      shotInstruction: { version: 1, shotMode: 'performance', songInterval: { startSec: 10, endSec: 14 }, edit: { inSec: 1.5, outSec: 5.5 } } });
    await submitVideoGenJob({ prompt: 'Legacy\nShot intent (clip-relative seconds):\nstale intent\nEnd shot intent.. Keep moving', backend: 'fal', musicVideo: { projectId: 'p', sceneId: 's' } }, {});
    const { params } = mocks.enqueueJob.mock.calls[0][0];
    expect(params.prompt).toContain('Action 1.500s–2.500s: Singer');
    expect(params.prompt).toContain('Word 2.000s–3.000s: Stay');
    expect(params.prompt).toContain('Musical onsets: 2.250s');
    expect(params.prompt).not.toContain('stale intent');
    expect(params.prompt).toContain('Keep moving');
    expect(params.shotInstruction.edit.inSec).toBe(1.5);
  });

  it('refuses a provider clip shorter than the final action before enqueue', async () => {
    mocks.prepareVideoGenParams.mockResolvedValue({ backend: 'fal', cleanupStaged: vi.fn(), sourceImagePath: '/example/frame.png' });
    await expect(submitVideoGenJob({ prompt: 'Legacy', backend: 'fal', falDuration: 1, musicVideo: { projectId: 'p', sceneId: 's' } }, {})).rejects.toMatchObject({ code: 'MUSIC_VIDEO_ACTION_CONTRACT_INVALID' });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  describe('per-shot source clip length', () => {
    const shortShot = (extra) => ({ scenes: [{ sceneId: 's', startSec: 10, endSec: 11.75, clipLengthSec: 10, ...extra }] });
    const fal = (body) => submitVideoGenJob({ prompt: 'Legacy', backend: 'fal', musicVideo: { projectId: 'p', sceneId: 's' }, ...body }, {});
    beforeEach(() => { mocks.prepareVideoGenParams.mockResolvedValue({ backend: 'fal', cleanupStaged: vi.fn(), sourceImagePath: '/example/frame.png' }); });

    it('sends a 10 s request for a 1.75 s shot to a model that delivers it', async () => {
      mocks.getMusicVideoProject.mockResolvedValue(shortShot());
      await fal({ falModelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', falDuration: 10 });
      expect(mocks.enqueueJob).toHaveBeenCalledTimes(1);
    });

    it('refuses with the supported lengths instead of clamping a shorter request', async () => {
      mocks.getMusicVideoProject.mockResolvedValue(shortShot());
      await expect(fal({ falModelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', falDuration: 6 }))
        .rejects.toMatchObject({ code: 'MUSIC_VIDEO_CLIP_LENGTH_UNSUPPORTED', status: 422, context: { requestedSec: 10, supportedSec: [6, 10] } });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });

    it('leaves a shot without the field unchanged', async () => {
      mocks.getMusicVideoProject.mockResolvedValue(shortShot({ clipLengthSec: undefined }));
      await fal({ falDuration: 6 });
      expect(mocks.enqueueJob).toHaveBeenCalledTimes(1);
    });

    it('refuses a shared return beyond the model\'s longest clip before queue spend', async () => {
      const project = shortShot({ clipLengthSec: undefined });
      project.scenes.push({ sceneId: 'return', startSec: 21, endSec: 22, sourceTake: { sceneId: 's' } });
      mocks.getMusicVideoProject.mockResolvedValue(project);
      await expect(fal({ falModelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', falDuration: 10 }))
        .rejects.toMatchObject({ code: 'MUSIC_VIDEO_CLIP_LENGTH_UNSUPPORTED', status: 422, context: { requestedSec: 12, supportedSec: [6, 10] } });
      expect(mocks.enqueueJob).not.toHaveBeenCalled();
    });
  });

  it('refuses a later shortened scene before queue spend and rolls back staged inputs', async () => {
    const changed = project(); changed.scenes[0].endSec = 11;
    mocks.getMusicVideoProject.mockResolvedValue(changed);
    const prepared = localPrepared(); mocks.prepareVideoGenParams.mockResolvedValue(prepared);
    await expect(submitVideoGenJob({ prompt: 'Legacy', musicVideo: { projectId: 'p', sceneId: 's' } }, {})).rejects.toMatchObject({ code: 'MUSIC_VIDEO_ACTION_CONTRACT_INVALID' });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
    expect(prepared.cleanupStaged).toHaveBeenCalledTimes(1);
  });
});

// Catches an omitted layout at the video submission boundary, and a removed capture.
it('queues a video with the live layout and recorded figures, and queues nothing when the capture is removed', async () => {
  vi.clearAllMocks();
  mocks.enqueueJob.mockReturnValue(queued);
  mocks.preparePerformanceShot.mockResolvedValue(null);
  mkdirSync(PATHS.images, { recursive: true });
  writeFileSync(join(PATHS.images, 'layout.png'), 'fixture');
  const selected = { sceneId: 's1', prompt: 'She waves', setReference: { subjectId: 'rink', greyboxShotId: 'wide' } };
  mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', concept: { subjects: [{ id: 'rink', name: 'Example Rink', kind: 'place', ingredientId: 'cat-rink' }] }, scenes: [selected] });
  mocks.getIngredient.mockResolvedValue({ type: 'place', payload: { greybox: { anchors: [{ id: 'rail', label: 'Singer' }], shots: [{ id: 'wide', figures: [{ anchorId: 'rail', pose: 'waving' }] }] } } });
  mocks.listMediaForIngredient.mockResolvedValue([{ kind: 'reference', role: 'greybox-shot:wide', mediaKey: 'layout.png' }]);
  mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ referenceImagePaths: [join(PATHS.images, 'layout.png')] }));
  const body = { prompt: 'She waves', backend: 'local', musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true, promptAsTyped: true } };
  await submitVideoGenJob(body, {});
  expect(mocks.prepareVideoGenParams.mock.calls[0][0].body.referenceImageFiles).toEqual(['layout.png']);
  const params = mocks.enqueueJob.mock.calls[0][0].params;
  expect(params.referenceImagePaths).toEqual([join(PATHS.images, 'layout.png')]);
  expect(params.prompt).toContain('Singer stands at the "rail" mark, waving');
  expect(params.promptAdditions).toContainEqual(expect.objectContaining({ id: 'greybox-figure-0' }));
  mocks.enqueueJob.mockClear();
  mocks.listMediaForIngredient.mockResolvedValue([]);
  await expect(submitVideoGenJob(body, {})).rejects.toMatchObject({ code: 'MUSIC_VIDEO_GREYBOX_UNAVAILABLE' });
  expect(mocks.enqueueJob).not.toHaveBeenCalled();
});

it('sizes a Higgsfield song window at the requested fps before any enqueue', async () => {
  const failure = new Error('example audio extraction failure');
  mocks.getMusicVideoProject.mockResolvedValue({ id: 'mv-1', videoSettings: {}, scenes: [{ sceneId: 'mvs-1', startSec: 2, endSec: 12 }] });
  mocks.prepareVideoGenParams.mockResolvedValue(localPrepared({ backend: 'higgsfield', sourceImagePath: '/example/frame.png' }));
  mocks.prepareSourceAudioWindow.mockRejectedValue(failure);
  await expect(submitVideoGenJob({ backend: 'higgsfield', mode: 'image', prompt: 'A dancer turns', higgsfieldDuration: 10, fps: 30,
    musicVideo: { projectId: 'mv-1', sceneId: 'mvs-1', songAudio: true } }, {})).rejects.toBe(failure);
  expect(mocks.prepareSourceAudioWindow).toHaveBeenCalledWith(expect.objectContaining({ numFrames: 301, fps: 30 }));
  expect(mocks.enqueueJob).not.toHaveBeenCalled();
});
