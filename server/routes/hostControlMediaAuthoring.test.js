import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-media-authority-') }));
afterAll(cleanupTempDataRoots);
// Authoring writes are gated by the default-deny policy (#16018); the principal
// matrix lives in services/authGate.test.js. This suite keeps one authorized
// workflow per router plus the per-request splits. Service boundaries are doubled.
const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock('../services/codeAnimation/index.js', () => ({
  generateCodeAnimationBrief: vi.fn(async () => ({ brief: {} })),
  startCodeAnimationGeneration: vi.fn(async () => ({ id: 'example-job' })),
  buildCodeAnimationRequest: vi.fn(async () => ({ prompt: 'Example preview' })),
  getCodeAnimationJob: vi.fn(async () => ({ status: 'completed' })),
}));
vi.mock('../services/codeAnimation/stages.js', () => ({
  startProductionStageRun: vi.fn(async () => ({ run: { status: 'running' } })),
  cancelProductionStageRun: vi.fn(() => ({ cancelled: true })),
}));
vi.mock('../services/codeAnimation/soundtrack.js', () => ({
  startCodeAnimationSoundtrack: vi.fn(async () => ({ mediaJobId: 'example-media' })),
  ensureCodeAnimationSoundtrackTrack: vi.fn(async () => ({ trackId: 'example-track' })),
}));
vi.mock('../services/codeAnimation/export.js', () => ({
  startCodeAnimationExport: vi.fn(async () => ({ status: 'queued' })),
}));
vi.mock('../services/musicDesigner.js', () => ({
  describeMusic: vi.fn(async () => ({ description: 'Example music' })),
  writeLyrics: vi.fn(async () => ({ lyrics: 'Example lyrics' })),
}));
vi.mock('../services/musicWaveform.js', () => ({
  drawWaveSketch: vi.fn(async () => ({ sketch: {} })),
  drawWaveSketchForTrack: vi.fn(async () => ({ track: {} })),
  renderWaveSketchToTrack: vi.fn(async () => ({ filename: 'example.wav' })),
}));
vi.mock('../services/trackAudioIntel/index.js', () => ({
  analyzeTrack: vi.fn(async () => ({ audioAnalysis: {} })),
}));
vi.mock('../lib/songSynth/songSynthLibraryAudio.js', async (importOriginal) => ({
  ...await importOriginal(),
  loadSynthLibraryAudio: vi.fn(async () => Float32Array.of(0.1, 0.2)),
}));
vi.mock('../services/music/synthAudioReference.js', () => ({
  analyzeSynthReferenceTrack: vi.fn(async () => ({ summary: 'Estimated tempo: 100 BPM', audioFilename: 'example.mp3' })),
}));
vi.mock('../services/musicCode.js', () => ({
  MUSIC_CODE_LANGUAGES: ['strudel', 'tonejs', 'supercollider'], MUSIC_CODE_MAX: 20000,
  writeMusicCode: vi.fn(async () => ({ language: 'strudel', code: 'silence' })),
}));
vi.mock('../services/musicVideo/autonomous/autonomousService.js', () => ({
  startAutonomousVideo: vi.fn(async () => ({ status: 'running' })),
  resumeAutonomousVideo: vi.fn(async () => ({ status: 'running' })),
  stopAutonomousVideo: vi.fn(async () => ({ status: 'stopped' })),
  cancelAutonomousVideo: vi.fn(async () => ({ status: 'cancelled' })),
}));
vi.mock('../services/tracks/index.js', async () => ({ ...await import('../services/tracks/logic.js') }));
vi.mock('../services/pipeline/musicLibrary.js', () => ({ MUSIC_UPLOAD_MAX_BYTES: 1024 }));
vi.mock('../services/musicVideo/composition/compositionDocument.js', () => ({ DOCUMENT_ZIP_MAX_BYTES: 1024 }));
vi.mock('../services/codeAnimation/soundAssets.js', () => ({}));
vi.mock('../services/codeAnimation/preflight.js', () => ({}));
vi.mock('../services/codeAnimation/package.js', () => ({}));
vi.mock('../services/codeAnimation/projects.js', () => ({}));
vi.mock('../services/pipeline/musicGen.js', () => ({}));
vi.mock('../services/audioModels.js', () => ({}));
vi.mock('../services/musicEngineCapabilities.js', () => ({}));
vi.mock('../services/hfDownloadStream.js', () => ({}));
vi.mock('../services/musicGeneration.js', () => ({}));
vi.mock('../services/trackAudioAttach.js', () => ({}));
vi.mock('../services/trackAlbumMembership.js', () => ({}));
vi.mock('../services/trackYoutubeImport.js', () => ({}));
vi.mock('../services/chiptune.js', () => ({}));
vi.mock('../services/musicVideo/vocalStem.js', () => ({}));
vi.mock('../services/musicVideo/projects/projects.js', () => ({}));
vi.mock('../services/musicVideo/handoff.js', () => ({}));
vi.mock('../services/videoGen/history.js', () => ({}));
vi.mock('../services/audioMidiTranscription.js', () => ({}));
vi.mock('../lib/audioAnalysis.js', () => ({}));
vi.mock('../services/musicVideo/projects/projectAudio.js', () => ({}));
vi.mock('../services/musicVideo/render/render.js', () => ({}));
vi.mock('../services/musicVideo/composition/codeRender.js', () => ({}));
vi.mock('../services/musicVideo/composition/codeGeneration.js', () => ({
  generateMusicVideoCode: vi.fn(async () => ({ code: 'example' })),
  regenerateMusicVideoCodeSection: vi.fn(async () => ({ code: 'example' })),
}));
vi.mock('../services/musicVideo/render/excerptRender.js', () => ({}));
vi.mock('../services/musicVideo/render/excerptService.js', () => ({}));
vi.mock('../services/musicVideo/socialCuts.js', () => ({}));
vi.mock('../services/musicVideo/publishKit.js', () => ({
  draftPublishKitCopy: vi.fn(async () => ({ project: {} })),
}));
vi.mock('../services/musicVideo/publish/index.js', () => ({ listPublishDrafts: vi.fn(async () => [{ draftId: 'example-draft' }]) }));
vi.mock('../services/musicVideo/makingOfXDraft.js', () => ({ listMakingOfXDrafts: vi.fn(async () => [{ draftId: 'example-draft' }]) }));
vi.mock('../services/musicVideo/publish/platforms.js', () => ({
  getPublishPlatforms: vi.fn(async () => ({
    x: { enabled: true, account: 'example' },
    distrokid: { enabled: true, account: null, defaults: { songwriterFirstName: 'Example' } },
  })),
  publishHistory: vi.fn(async () => []),
}));
vi.mock('../services/musicVideo/revisionService.js', () => ({}));
vi.mock('../services/musicVideo/production/autoReviewService.js', () => ({
  startAutoReview: vi.fn(async () => ({ status: 'running' })),
  resumeAutoReview: vi.fn(async () => ({ status: 'running' })),
}));
vi.mock('../services/musicVideo/production/productionService.js', () => ({
  startProduction: vi.fn(async () => ({ status: 'running' })),
  resumeProduction: vi.fn(async () => ({ status: 'running' })),
}));
vi.mock('../services/musicVideo/songRevision.js', () => ({
  resolveSongRevisionScenes: vi.fn(async () => ({ project: {} })),
  generateSongRevision: vi.fn(async () => ({ project: {} })),
}));
vi.mock('../services/musicVideo/production/productionReviewService.js', () => ({
  reviseProductionFromFeedback: vi.fn(async () => ({ project: {} })),
}));
vi.mock('../services/musicVideo/planner.js', () => ({
  planProject: vi.fn(async () => ({ project: {}, promptsSeeded: false })),
}));
vi.mock('../services/musicVideo/composition/documentPreview.js', () => ({}));
vi.mock('../services/musicVideo/composition/documentGeneration.js', () => ({
  generateMixedMediaDocument: vi.fn(async () => ({ document: {} })),
  reviseMixedMediaEvents: vi.fn(async () => ({ document: {} })),
  regenerateMixedMediaSection: vi.fn(async () => ({ document: {} })),
}));
vi.mock('../services/musicVideo/timedText.js', () => ({}));
vi.mock('../services/musicVideo/lyrics/lyricAlign.js', () => ({}));
vi.mock('../services/musicVideo/trackLyrics.js', () => ({}));
vi.mock('../services/musicVideo/treatmentService.js', () => ({
  compileTreatment: vi.fn(async () => ({ treatment: {} })),
}));
vi.mock('../services/musicVideo/devArtifactService.js', () => ({}));
vi.mock('../services/musicVideo/devArtifacts.js', () => ({}));
vi.mock('../services/musicVideo/cast/castAndSetsService.js', () => ({
  startCastAndSets: vi.fn(async () => ({ status: 'running' })),
  regenerateCastAndSets: vi.fn(async () => ({ status: 'running' })),
  editCastAndSetsDirection: vi.fn(async () => ({ status: 'running' })),
  resumeCastAndSets: vi.fn(async () => ({ status: 'running' })),
  applyCastAndSetsFeedback: vi.fn(async () => ({ status: 'running' })),
}));

import codeAnimationRoutes from './codeAnimation.js';
import musicRoutes from './music.js';
import tracksRoutes from './tracks.js';
import musicVideoRoutes from './musicVideo/index.js';
import { buildCodeAnimationRequest, generateCodeAnimationBrief, } from '../services/codeAnimation/index.js';
import { analyzeTrack } from '../services/trackAudioIntel/index.js';
import { analyzeSynthReferenceTrack } from '../services/music/synthAudioReference.js';
import { loadSynthLibraryAudio } from '../lib/songSynth/songSynthLibraryAudio.js';
import { writeLyrics } from '../services/musicDesigner.js';
import { drawWaveSketchForTrack } from '../services/musicWaveform.js';

import { resolveSongRevisionScenes } from '../services/musicVideo/songRevision.js';
import { reviseProductionFromFeedback } from '../services/musicVideo/production/productionReviewService.js';
import { planProject } from '../services/musicVideo/planner.js';
import { generateMusicVideoCode, regenerateMusicVideoCodeSection } from '../services/musicVideo/composition/codeGeneration.js';
import { generateMixedMediaDocument, reviseMixedMediaEvents, regenerateMixedMediaSection } from '../services/musicVideo/composition/documentGeneration.js';
import { DIRECTOR_STARTED } from '../services/musicVideo/productionReview.js';
import { startAutoReview, } from '../services/musicVideo/production/autoReviewService.js';
import { listPublishDrafts } from '../services/musicVideo/publish/index.js';
import { listMakingOfXDrafts } from '../services/musicVideo/makingOfXDraft.js';
import { startCastAndSets, } from '../services/musicVideo/cast/castAndSetsService.js';

const id = '00000000-0000-4000-8000-000000000001';
const picker = { providerId: 'example-provider', model: 'example-model' };
const mounts = [
  ['/api/code-animation', codeAnimationRoutes],
  ['/api/music', musicRoutes],
  ['/api/tracks', tracksRoutes],
  ['/api/music-video', musicVideoRoutes],
];

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('media authoring behind the default-deny gate (#9512, #9869, #16114)', () => {
  it('shows filled post drafts only under operator authority, and never reaches the browser for anyone else (#26131)', async () => {
    const reads = [
      ['get', `/api/music-video/${id}/publish/drafts`, undefined, listPublishDrafts, 200],
      ['get', `/api/music-video/${id}/making-of/x-drafts`, undefined, listMakingOfXDrafts, 200],
    ];
    for (const entry of reads) await expectRemoteRefusal(mounts, entry);
    await expectAuthorizedWorkflows({ auth, mounts, workflows: reads });
  });

  it('keeps the posting account and the remembered release answers out of the platforms a remote device reads (#26131, #26189)', async () => {
    const read = async (address) => (await callRoute(await hostControlApp(address, mounts), ['get', '/api/music-video/publish/platforms'])).body.platforms;
    expect(await read('192.0.2.10')).toEqual({ x: { enabled: true }, distrokid: { enabled: true } });
    expect(await read('127.0.0.1')).toMatchObject({ x: { account: 'example' }, distrokid: { defaults: { songwriterFirstName: 'Example' } } });
  });

  it('analyzes a library reference only under operator authority and never accepts a URL', async () => {
    const entry = ['post', '/api/music/code/reference-audio', { trackId: id }, analyzeSynthReferenceTrack, 200];
    await expectRemoteRefusal(mounts, entry);
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [entry] });
    auth.enabled = false;
    const rejected = await callRoute(await hostControlApp('127.0.0.1', mounts), [
      'post', '/api/music/code/reference-audio', { trackId: id, url: 'https://example.com/reference.mp3' },
    ]);
    expect(rejected.status).toBe(400);
  });

  it('requires operator authority to analyze a Track render', async () => {
    const entry = ['post', `/api/tracks/${id}/analyze?renderId=take`, {}, analyzeTrack, 200];
    await expectRemoteRefusal(mounts, entry);
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [entry] });
  });

  it('serves decoded Synth library samples only under operator authority', async () => {
    const endpoint = '/api/music/code/samples/Vocal%20stem.wav';
    const entry = ['get', endpoint, undefined, loadSynthLibraryAudio, 200];
    await expectRemoteRefusal(mounts, entry);
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [entry] });
    expect(loadSynthLibraryAudio).toHaveBeenLastCalledWith({ filename: 'Vocal stem.wav', sha256: undefined }, expect.any(Object));

    const secured = await hostControlApp('192.0.2.10', mounts);
    const denied = await callRoute(secured, ['get', endpoint]);
    expect([denied.status, denied.body.code]).toEqual([401, 'AUTH_REQUIRED']);
    expect(loadSynthLibraryAudio).toHaveBeenCalledTimes(2);

    auth.enabled = false;
    const local = await hostControlApp('127.0.0.1', mounts);
    const invalid = await callRoute(local, ['get', '/api/music/code/samples/%2e%2e%2fsecret.wav']);
    expect(invalid.status).toBe(400);
    const allowed = await callRoute(local, ['get', endpoint]);
    expect(allowed.headers).toMatchObject({ 'content-type': 'audio/wav', 'content-length': '52' });
  });

  it('still runs one authoring entry point per router for a local operator and a delegated agent session', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [
      ['post', '/api/code-animation/brief', { seedIdea: 'Example scene', ...picker }, generateCodeAnimationBrief, 200],
      ['post', '/api/music/lyrics', { description: 'Example song', ...picker }, writeLyrics, 200],
      ['post', `/api/tracks/${id}/waveform/draw`, { description: 'Example song', ...picker }, drawWaveSketchForTrack, 200],
      ['post', `/api/music-video/${id}/plan`, { ...picker }, planProject, 200],
    ] });
    // The provider/model selection reaches the service unchanged.
    expect(writeLyrics.mock.lastCall.find(value => value && typeof value === 'object')).toEqual(expect.objectContaining(picker));
  });

  it('marks code and document authoring started from these routes as director-started, and refuses a body that claims it', async () => {
    const forged = { ...picker };
    const note = '  Draw the path on the downbeat.\nKeep the palette.  ';
    const workflows = [
      ['post', `/api/music-video/${id}/code/generate`, forged, generateMusicVideoCode, 200],
      ['post', `/api/music-video/${id}/code/sections/a/regenerate`, forged, regenerateMusicVideoCodeSection, 200],
      ['post', `/api/music-video/${id}/composition/document/generate`, { ...forged, note }, generateMixedMediaDocument, 201],
      ['post', `/api/music-video/${id}/composition/document/events/revise`, { ...forged, note, expectedDraft: 'music-video/example/composition/example' }, reviseMixedMediaEvents, 201],
      ['post', `/api/music-video/${id}/composition/document/sections/a/regenerate`, { ...forged, note, expectedDraft: 'music-video/example/composition/example' }, regenerateMixedMediaSection, 201],
    ];
    await expectAuthorizedWorkflows({ auth, mounts, workflows });
    auth.enabled = false;
    const claim = await callRoute(await hostControlApp('127.0.0.1', mounts), ['post', `/api/music-video/${id}/code/generate`, { ...picker, startedBy: 'director' }]);
    expect(claim.status).toBe(400);
    for (const [method, path, body, effect] of workflows) {
      const options = effect.mock.lastCall.find(value => value && typeof value === 'object' && 'startedBy' in value);
      expect(options).toMatchObject({ ...body, startedBy: DIRECTOR_STARTED });
      if (!body.note) continue;
      for (const invalidNote of ['', 'x'.repeat(2001)]) {
        const refusal = await callRoute(await hostControlApp('127.0.0.1', mounts), [method, path, { ...body, note: invalidNote }]);
        expect(refusal.status).toBe(400);
      }
    }
  });

  it('refuses a remote caller before authoring and keeps the pinned or default reviewer choice for an agent', async () => {
    await expectRemoteRefusal(mounts, ['post', `/api/music-video/${id}/cast-and-sets`, { ...picker }, startCastAndSets]);
    for (const provider of [{ providerId: 'example-tui', model: 'example-model' }, {}]) {
      await expectAuthorizedWorkflows({ auth, mounts, workflows: [
        ['post', `/api/music-video/${id}/auto-reviews`, { startSec: 0, endSec: 2, limits: { maxAttempts: 1, maxGenerations: 2 }, ...provider }, startAutoReview, 201],
      ] });
      const options = startAutoReview.mock.lastCall.find(value => value && typeof value === 'object' && (value.providerId || value.reviewer));
      const choice = options?.reviewer || options;
      expect(choice?.providerId).toBe(provider.providerId);
      expect(choice?.model).toBe(provider.model);
    }
  });

  it('gates the code-animation prompt with or without a reference video (#13055)', async () => {
    const withVideo = { concept: 'Example scene', referenceVideo: { filename: 'example.mp4' } };
    await expectRemoteRefusal(mounts, ['post', '/api/code-animation/prompt', withVideo, buildCodeAnimationRequest]);
    await expectRemoteRefusal(mounts, ['post', '/api/code-animation/prompt', { concept: 'Example scene', referenceVideo: null }, buildCodeAnimationRequest]);
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [
      ['post', '/api/code-animation/prompt', withVideo, buildCodeAnimationRequest, 200],
    ] });
    expect(buildCodeAnimationRequest).toHaveBeenLastCalledWith(expect.objectContaining({ referenceVideo: expect.objectContaining({ filename: 'example.mp4' }) }));
  });

  it('resolves song-revision remove and dismiss locally without authoring, refusing them remotely', async () => {
    const body = { revisionId: 'example-revision', action: 'remove' };
    await expectRemoteRefusal(mounts, ['post', `/api/music-video/${id}/song-revision/scenes`, body, resolveSongRevisionScenes]);
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [
      ['post', `/api/music-video/${id}/song-revision/scenes`, body, resolveSongRevisionScenes, 200],
    ] });
    expect(resolveSongRevisionScenes).toHaveBeenLastCalledWith(id, body);
    expect(reviseProductionFromFeedback).not.toHaveBeenCalled();
  });
});
