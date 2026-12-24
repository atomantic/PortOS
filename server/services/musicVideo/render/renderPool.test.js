import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyProjectRenderPool } from './renderPool.js';
import { musicVideoVideoSettingsSchema } from '../../../lib/musicVideo/musicVideoValidation.js';
import { stripMusicVideoLocalRenderPins } from '../../../lib/syncWire.js';
import { mergeProjectRecord } from '../projects/projectsLogic.js';
import { CLOUD_VIDEO_GEN_MODES } from '../../../lib/generationModes.js';

const m = vi.hoisted(() => ({ project: null, jobs: [], local: null, resolve: vi.fn() }));
vi.mock('../projects/projects.js', () => ({ getProject: async () => m.project }));
vi.mock('../../instances.js', () => ({ getPeers: async () => [{ id: 'peer-a' }, { id: 'peer-b' }] }));
vi.mock('../../federatedMediaConsumer.js', () => ({ resolveFederatedMediaProvider: (...args) => m.resolve(...args) }));
vi.mock('../../mediaJobQueue/index.js', () => ({ listJobs: () => m.jobs }));
vi.mock('../../federatedMediaProvider.js', () => ({ getLocalVideoRenderCapability: async () => m.local }));
const body = () => ({ prompt: 'Example shot', backend: 'local', mode: 'image', musicVideo: { projectId: 'project', sceneId: 'scene' } });
const ready = () => ({ capability: { hardwareEligible: true, ready: true, memory: { requiredGb: 12, totalGb: 48, freeGb: 32 },
  inputAssets: { roles: ['sourceImage'] }, supportedModes: ['image', 'a2v'], sourceAudio: { requiresImage: true } },
status: { features: ['sourceAudio'], queue: { totalActive: 0, maintenanceHeld: false } } });
beforeEach(() => {
  m.project = { id: 'project', scenes: [{ sceneId: 'scene', startSec: 0, endSec: 1 }],
    videoSettings: { backend: 'local', generationMode: 'image', renderPool: { mode: 'peers', peers: [
      { peerId: 'peer-a', modelId: 'model-a' }, { peerId: 'peer-b', modelId: 'model-b' },
    ] } } };
  m.local = null; m.jobs = []; m.resolve.mockReset().mockResolvedValue(ready());
});
describe('project render-pool submission policy', () => {
  it('assigns the least occupied explicit peer/model and never modifies grants', async () => {
    m.jobs = [{ status: 'queued', params: { remoteMedia: { peerId: 'peer-a' } } }];
    expect(await applyProjectRenderPool(body())).toMatchObject({ mediaProviderPeerId: 'peer-b', modelId: 'model-b', musicVideo: { clipReferencesDisabled: true } });
    expect(m.resolve).toHaveBeenCalledWith({ id: 'peer-b' }, { kind: 'video', engine: 'local', modelId: 'model-b' });
  });
  it('refuses ready-but-too-large models, unknown maintenance and missing audio negotiation', async () => {
    const fail = ready(); fail.capability.memory.requiredGb = 96;
    m.resolve.mockResolvedValue(fail);
    await expect(applyProjectRenderPool(body())).rejects.toMatchObject({ code: 'MUSIC_VIDEO_RENDER_POOL_UNAVAILABLE' });
    const unknown = ready(); delete unknown.status.queue.maintenanceHeld;
    m.resolve.mockResolvedValue(unknown);
    await expect(applyProjectRenderPool(body())).rejects.toThrow(/No selected render node/);
    m.project.videoSettings.generationMode = 'suppliedAudio';
    const oldPeer = ready(); oldPeer.status.features = [];
    m.resolve.mockResolvedValue(oldPeer);
    await expect(applyProjectRenderPool(body())).rejects.toThrow(/No selected render node/);
  });
  it('allows Both to choose an eligible selected peer when this Mac is ineligible, never an unselected fallback', async () => {
    m.project.videoSettings.renderPool.mode = 'both'; m.project.videoSettings.modelId = 'local-model';
    expect(await applyProjectRenderPool(body())).toMatchObject({ mediaProviderPeerId: 'peer-a' });
    m.resolve.mockRejectedValue(new Error('not allowlisted'));
    await expect(applyProjectRenderPool(body())).rejects.toThrow(/No selected render node/);
  });
  it('chooses a ready explicit local model in Both and excludes it when its installed runtime is unavailable', async () => {
    m.project.videoSettings.renderPool.mode = 'both'; m.project.videoSettings.modelId = 'local-model';
    m.local = ready().capability;
    const busyPeer = ready(); busyPeer.status.queue.totalActive = 1;
    m.resolve.mockResolvedValue(busyPeer);
    const local = await applyProjectRenderPool(body());
    expect(local.modelId).toBe('local-model');
    expect(local.mediaProviderPeerId).toBeUndefined();
    m.local.ready = false;
    expect(await applyProjectRenderPool(body())).toMatchObject({ mediaProviderPeerId: 'peer-a', modelId: 'model-a' });
  });
  it('excludes a frame-capable node that cannot run the requested shot mode, including Both local placement', async () => {
    m.project.videoSettings.renderPool.mode = 'both'; m.project.videoSettings.modelId = 'local-model';
    m.local = ready().capability; m.local.supportedModes = ['text', 'fflf'];
    m.resolve.mockImplementation(async (peer) => {
      const result = ready();
      if (peer.id === 'peer-a') result.capability.supportedModes = ['text', 'fflf'];
      return result;
    });
    expect(await applyProjectRenderPool(body())).toMatchObject({ mediaProviderPeerId: 'peer-b', modelId: 'model-b' });
    m.resolve.mockImplementation(async () => { const result = ready(); delete result.capability.supportedModes; return result; });
    await expect(applyProjectRenderPool(body())).rejects.toThrow(/No selected render node/);
  });
  it('refuses performance, production-budget substitutions, and individual target overrides', async () => {
    m.project.scenes[0].shotMode = 'performance';
    await expect(applyProjectRenderPool(body())).rejects.toThrow(/lip-sync/);
    m.project.scenes[0].shotMode = 'cutaway';
    await expect(applyProjectRenderPool({ ...body(), musicVideo: { ...body().musicVideo, productionRunId: 'run' } })).rejects.toThrow(/production runs/);
    m.project.videoSettings.renderPool.mode = 'local';
    await expect(applyProjectRenderPool({ ...body(), mediaProviderPeerId: 'peer-a' })).rejects.toThrow(/saved project/);
    m.project.videoSettings.generationMode = 'suppliedAudio';
    // A hosted renderer cannot hear the song: the shot renders silent and says so.
    expect(await applyProjectRenderPool({ ...body(), backend: 'fal' })).toMatchObject({ backend: 'fal', mode: 'image',
      musicVideo: { songAudio: false }, _notice: 'Rendered without song audio: fal cannot take song audio.' });
    const picked = await applyProjectRenderPool({ ...body(), backend: 'grok', musicVideo: { ...body().musicVideo, songAudio: true } });
    expect(picked).toMatchObject({ backend: 'grok', musicVideo: { songAudio: false } });
    expect(picked._suppliedAudio).toBeUndefined();
  });
  it('rejects an empty or duplicated remote pool at the project write schema', () => {
    expect(musicVideoVideoSettingsSchema.safeParse({ renderPool: { mode: 'peers', peers: [] } }).success).toBe(false);
  });
  it('renders an explicit continuation silent instead of overriding it to a supplied-audio clip', async () => {
    m.project.videoSettings.generationMode = 'suppliedAudio';
    m.project.videoSettings.renderPool.mode = 'local';
    const extended = await applyProjectRenderPool({ ...body(), mode: 'extend', extendFromVideoId: 'prior-clip' });
    expect(extended).toMatchObject({ mode: 'extend', musicVideo: { songAudio: false } });
    expect(extended._notice).toMatch(/without song audio: song audio cannot combine with continuation/);
    expect(m.resolve).not.toHaveBeenCalled();
    expect(await applyProjectRenderPool(body())).toMatchObject({ mode: 'a2v', backend: 'local' });
  });
  // Uniquely catches a production clip losing its bound song window, or a prompt-motion run silently switching mode.
  it('lets a production run\'s supplied-audio route through and refuses a prompt-motion run after the switch', async () => {
    m.project.videoSettings.generationMode = 'suppliedAudio';
    m.project.videoSettings.renderPool.mode = 'local';
    const production = { ...body(), musicVideo: { ...body().musicVideo, productionRunId: 'run' } };
    expect(await applyProjectRenderPool({ ...production, mode: 'a2v', _suppliedAudio: true })).toMatchObject({ mode: 'a2v', backend: 'local', _suppliedAudio: true });
    await expect(applyProjectRenderPool(production)).rejects.toThrow(/Prompt motion/);
  });
  it('keeps node selections machine-local on outbound and inbound project sync', () => {
    const pool = m.project.videoSettings.renderPool;
    expect(stripMusicVideoLocalRenderPins(m.project, { stripVideoBackend: false }).videoSettings.renderPool).toBeUndefined();
    const remote = { ...m.project, updatedAt: '2026-10-02T00:00:00.000Z' };
    expect(mergeProjectRecord(null, remote).next.videoSettings.renderPool).toBeUndefined();
    const local = { ...m.project, updatedAt: '2026-10-01T00:00:00.000Z' };
    expect(mergeProjectRecord(local, remote).next.videoSettings.renderPool).toEqual(pool);
  });
  // The shot card's Song audio toggle decides for its own render, so a local test never needs the project setting flipped.
  it('lets one render hand its cutaway the song slice, or keep it silent, whatever the project mode', async () => {
    m.project.videoSettings = { backend: 'local', generationMode: 'image' };
    const withSong = { ...body(), musicVideo: { ...body().musicVideo, songAudio: true } };
    expect(await applyProjectRenderPool(withSong)).toMatchObject({ backend: 'local', mode: 'a2v', _suppliedAudio: true });
    m.project.videoSettings = { backend: 'local', generationMode: 'suppliedAudio' };
    const silent = { ...body(), backend: 'fal', musicVideo: { ...body().musicVideo, songAudio: false } };
    expect(await applyProjectRenderPool(silent)).toEqual(silent);
  });
});

// Local load for a Both pool counts only jobs on this Mac's GPU lane. Hosted renders and upscales run at the provider.
describe('render-pool local load counts only GPU-lane jobs', () => {
  const bothWithLocalModel = () => {
    m.project.videoSettings.renderPool.mode = 'both';
    m.project.videoSettings.modelId = 'local-model';
    m.local = ready().capability;
  };
  // Derived from the generation-mode registry so a newly added hosted video backend is covered automatically.
  it.each(CLOUD_VIDEO_GEN_MODES)('keeps this Mac idle for a queued hosted %s render', async (mode) => {
    bothWithLocalModel();
    m.jobs = [{ kind: 'video', status: 'queued', params: { mode } }];
    expect(await applyProjectRenderPool(body())).toMatchObject({ backend: 'local', modelId: 'local-model' });
  });
  it.each(['topaz', 'fal'])('keeps this Mac idle for a queued hosted %s upscale', async (mode) => {
    bothWithLocalModel();
    m.jobs = [{ kind: 'video-upscale', status: 'queued', params: { mode } }];
    expect(await applyProjectRenderPool(body())).toMatchObject({ backend: 'local', modelId: 'local-model' });
  });
  it('keeps a peer-bound render off this Mac\'s load', async () => {
    bothWithLocalModel();
    m.jobs = [{ kind: 'video', status: 'running', params: { mode: 'image', remoteMedia: { peerId: 'peer-a' } } }];
    expect(await applyProjectRenderPool(body())).toMatchObject({ backend: 'local', modelId: 'local-model' });
  });
  it('still counts a queued local render as busy on this Mac', async () => {
    bothWithLocalModel();
    m.jobs = [{ kind: 'video', status: 'queued', params: { mode: 'image' } }];
    expect(await applyProjectRenderPool(body())).toMatchObject({ mediaProviderPeerId: 'peer-a', modelId: 'model-a' });
  });
});

it('preserves a Seedance shot backend when explicitly supplying song audio', async () => {
  m.project.videoSettings = { backend: 'higgsfield' };
  expect(await applyProjectRenderPool({ ...body(), backend: 'higgsfield', musicVideo: { ...body().musicVideo, songAudio: true } }))
    .toMatchObject({ backend: 'higgsfield', mode: 'image', _suppliedAudio: true });
});

// Each refusal a peer pool makes before any node is probed, proven on its own: a case removes only its own rule.
describe('project render pool refusals, one rule per case', () => {
  const refused = (request, message) => expect(applyProjectRenderPool(request))
    .rejects.toMatchObject({ code: 'MUSIC_VIDEO_RENDER_POOL_UNAVAILABLE', message: expect.stringMatching(message) });

  it('refuses a shot whose scene the project no longer has', async () => {
    await refused({ ...body(), musicVideo: { projectId: 'project', sceneId: 'removed-scene' } }, /no longer in this project/);
    expect(m.resolve).not.toHaveBeenCalled();
  });

  it('refuses a cloud backend, since a peer pool renders on local GPU models only', async () => {
    await refused({ ...body(), backend: 'fal' }, /local GPU models only/);
    expect(m.resolve).not.toHaveBeenCalled();
  });

  it('refuses a peer named in the request instead of the saved pool', async () => {
    await refused({ ...body(), mediaProviderPeerId: 'peer-a' }, /saved project pool, not in the individual request/);
    expect(m.resolve).not.toHaveBeenCalled();
  });

  it.each(['audioReactive', 'ltxReferences'])('refuses %s inputs, which cannot cross to peers', async (generationMode) => {
    m.project.videoSettings.generationMode = generationMode;
    await refused(body(), /cannot cross to peers/);
    expect(m.resolve).not.toHaveBeenCalled();
  });

  it('refuses a continuation, which a peer cannot chain', async () => {
    await refused({ ...body(), mode: 'extend', extendFromVideoId: 'prior-clip' }, /do not support video continuation or chain state/);
    expect(m.resolve).not.toHaveBeenCalled();
  });

  it('refuses a Both pool with no local model chosen when no peer is eligible either', async () => {
    m.project.videoSettings.renderPool.mode = 'both';
    m.resolve.mockRejectedValue(new Error('not allowlisted'));
    await expect(applyProjectRenderPool(body())).rejects.toMatchObject({
      code: 'MUSIC_VIDEO_RENDER_POOL_UNAVAILABLE',
      context: { reasons: expect.arrayContaining(['This Mac: select an explicit local model']) },
    });
  });
});
