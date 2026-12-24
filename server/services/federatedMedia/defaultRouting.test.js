import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ServerError } from '../../lib/errorHandler.js';

const getSettings = vi.fn();
const prepareRemoteMediaJob = vi.fn();

vi.mock('../settings.js', () => ({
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
vi.mock('./remoteSubmission.js', async () => {
  const actual = await vi.importActual('./remoteSubmission.js');
  return {
    ...actual,
    prepareRemoteMediaJob: (...args) => prepareRemoteMediaJob(...args),
  };
});

const { negotiateVideoConstraints } = await import('./remoteSubmission.js');

const enqueueJob = vi.fn(() => ({ jobId: 'mj-test' }));
vi.mock('../mediaJobQueue/index.js', () => ({ enqueueJob: (...args) => enqueueJob(...args) }));

const {
  normalizeMediaRoutingConfig, resolveDefaultMediaRoute, routedJobParams,
  enqueueUnattendedMediaJob, hasConfiguredMediaRoute,
} = await import('./defaultRouting.js');

const route = { peerId: 'peer-1', engine: 'comfy', modelId: 'sdxl-remote' };
const withRoute = (mediaRouting) => ({ federation: { mediaRouting } });

beforeEach(() => {
  getSettings.mockReset();
  enqueueJob.mockClear();
  prepareRemoteMediaJob.mockReset();
  prepareRemoteMediaJob.mockImplementation(async ({ peerId, kind, request }) => {
    const capability = {
      kind,
      engine: request.engine,
      modelId: request.modelId,
      ready: true,
      frameStride: null,
      maxNumFrames: null,
      resolutionOptions: null,
    };
    const effectiveRequest = kind === 'video'
      ? negotiateVideoConstraints(request, capability)
      : request;
    return {
      peer: { id: peerId, name: 'Render Box', host: 'render-box.tailnet-example.ts.net' },
      capability,
      request: effectiveRequest,
      remoteMedia: { wireVersion: 1, peerId, reconcile: false, cancelRequested: false, request: effectiveRequest },
    };
  });
});

describe('normalizeMediaRoutingConfig', () => {
  it('reads nothing as no routes', () => {
    expect(normalizeMediaRoutingConfig(undefined)).toEqual({ image: null, video: null });
    expect(normalizeMediaRoutingConfig({ federation: {} })).toEqual({ image: null, video: null });
  });

  it('keeps a fully specified route and trims it', () => {
    expect(normalizeMediaRoutingConfig(withRoute({ image: { peerId: ' p ', engine: ' e ', modelId: ' m ' } })).image)
      .toEqual({ peerId: 'p', engine: 'e', modelId: 'm' });
  });

  it('treats a half-written route as no route rather than peer-plus-any-model', () => {
    for (const partial of [{ peerId: 'p' }, { peerId: 'p', engine: 'e' }, { engine: 'e', modelId: 'm' }, { peerId: 'p', engine: '  ', modelId: 'm' }]) {
      expect(normalizeMediaRoutingConfig(withRoute({ image: partial })).image).toBeNull();
    }
  });

  it('drops a kind this build cannot execute so it stays local', () => {
    const config = normalizeMediaRoutingConfig(withRoute({ audio: route, image: route }));
    expect(config).not.toHaveProperty('audio');
    expect(config.image).toEqual(route);
  });
});

describe('resolveDefaultMediaRoute', () => {
  it('returns null for an unroutable kind without reading settings', async () => {
    await expect(resolveDefaultMediaRoute({ kind: 'audio', params: { prompt: 'p' } })).resolves.toBeNull();
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('returns null when the kind has no configured route', async () => {
    getSettings.mockResolvedValue(withRoute({ video: route }));
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p', modelId: 'local-sdxl' } }))
      .resolves.toBeNull();
    expect(prepareRemoteMediaJob).not.toHaveBeenCalled();
  });

  it('routes to the configured peer and overrides the planner model with the route model', async () => {
    getSettings.mockResolvedValue(withRoute({ image: route }));
    const resolved = await resolveDefaultMediaRoute({
      kind: 'image',
      params: { prompt: 'a lighthouse', modelId: 'local-sdxl', width: 512, height: 512 },
    });
    expect(prepareRemoteMediaJob).toHaveBeenCalledWith(expect.objectContaining({ peerId: 'peer-1', kind: 'image' }));
    expect(resolved.request).toMatchObject({ engine: 'comfy', modelId: 'sdxl-remote', prompt: 'a lighthouse' });
    expect(resolved.peer.id).toBe('peer-1');
  });

  it('fails closed instead of rendering locally when the provider rejects the preflight', async () => {
    getSettings.mockResolvedValue(withRoute({ video: route }));
    prepareRemoteMediaJob.mockRejectedValue(Object.assign(new Error('Media provider is at capacity'), { code: 'MEDIA_PROVIDER_BUSY' }));
    await expect(resolveDefaultMediaRoute({ kind: 'video', params: { prompt: 'a balloon' } }))
      .rejects.toThrow('Media provider is at capacity');
  });

  it('reports a reserved standing route without starting a local or paid fallback', async () => {
    getSettings.mockResolvedValue(withRoute({ image: route }));
    const nextEligibleAt = '2026-11-01T12:00:00.000Z';
    prepareRemoteMediaJob.mockRejectedValue(new ServerError('The peer GPU is reserved', {
      status: 429, code: 'MEDIA_PROVIDER_GPU_RESERVED', context: { nextEligibleAt },
    }));
    await expect(enqueueUnattendedMediaJob({ kind: 'image', params: { prompt: 'example' } }))
      .rejects.toMatchObject({ code: 'MEDIA_PROVIDER_GPU_RESERVED', context: { nextEligibleAt } });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('rejects a promptless routed job with a typed error', async () => {
    getSettings.mockResolvedValue(withRoute({ image: route }));
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: '   ' } }))
      .rejects.toMatchObject({ code: 'MEDIA_PROVIDER_PROMPT_REQUIRED' });
    expect(prepareRemoteMediaJob).not.toHaveBeenCalled();
  });
});

describe('routedJobParams', () => {
  const resolved = {
    request: { modelId: 'sdxl-remote' },
    remoteMedia: { peerId: 'peer-1' },
  };

  it('blanks the prompt so a build that cannot read the marker fails closed', () => {
    expect(routedJobParams({ prompt: 'a lighthouse' }, resolved).prompt).toBe('');
  });

  it('drops local-only dispatch params that no local backend will run', () => {
    const params = routedJobParams({
      prompt: 'p', mode: 'local', backend: 'comfy', pythonPath: '/x/py',
      cloudModel: 'grok', mediaProviderPeerId: 'other', mediaProviderEngine: 'local',
    }, resolved);
    for (const key of ['mode', 'backend', 'pythonPath', 'cloudModel', 'mediaProviderPeerId', 'mediaProviderEngine']) {
      expect(params).not.toHaveProperty(key);
    }
  });

  it('preserves destination tags so completion hooks still fire', () => {
    const params = routedJobParams({
      prompt: 'p',
      creativeDirectorSceneImage: { projectId: 'proj-1', sceneId: 'scene-2' },
      catalogAttach: { id: 'ing-1' },
    }, resolved);
    expect(params.creativeDirectorSceneImage).toEqual({ projectId: 'proj-1', sceneId: 'scene-2' });
    expect(params.catalogAttach).toEqual({ id: 'ing-1' });
    expect(params.remoteMedia).toEqual({ peerId: 'peer-1' });
    expect(params.modelId).toBe('sdxl-remote');
  });
});

// #4348 review follow-ups.
describe('routed conditioning guard', () => {
  const route = { peerId: 'peer-1', engine: 'comfy', modelId: 'sdxl-remote' };

  beforeEach(() => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { image: route, video: route } } });
  });

  // What still cannot cross, and why each one is a DECISION rather than a gap
  // (ADR docs/decisions/2026-08-22-federated-media-input-assets.md): a LoRA is
  // a model, not conditioning (rule 3); keyframes, a video to extend, and
  // IC-LoRA references are multi-step chain state this machine sequences
  // (rule 4). Refusing beats dropping — a render that silently ignores its
  // conditioning comes back plausible and wrong, and unattended work has nobody
  // watching to notice.
  it.each([
    ['loraFilenames', { loraFilenames: ['style.safetensors'] }, 'LoRA weights'],
    ['keyframes', { keyframes: [{ at: 0 }] }, 'keyframes'],
    ['extendFromVideoId', { extendFromVideoId: 'clip-1' }, 'a source video to extend'],
    ['icReferenceVideoIds', { icReferenceVideoIds: ['clip-1'] }, 'IC-LoRA references'],
  ])('refuses a routed image job carrying %s', async (_name, extra, label) => {
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p', ...extra } }))
      .rejects.toMatchObject({ code: 'MEDIA_PROVIDER_INPUT_UNSUPPORTED' });
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p', ...extra } }))
      .rejects.toThrow(new RegExp(label));
    expect(prepareRemoteMediaJob).not.toHaveBeenCalled();
  });

  // Single-render conditioning DOES cross now (rule 1), and the unattended lane
  // must send it the same way the interactive routes do — same marker shape,
  // same capability gate inside prepareRemoteMediaJob. A route that kept
  // refusing these would leave every conditioned Creative Director shot local.
  it.each([
    ['image', { initImagePath: 'a.png' }, [{ role: 'initImage', path: 'a.png' }]],
    ['image', { referenceImagePaths: ['a.png', 'b.png'] }, [
      { role: 'referenceImages', path: 'a.png' },
      { role: 'referenceImages', path: 'b.png' },
    ]],
    ['video', { sourceImagePath: 'a.png' }, [{ role: 'sourceImage', path: 'a.png' }]],
    ['video', { sourceImageFile: 'a.png', lastImageFile: 'b.png' }, [
      { role: 'sourceImage', path: 'a.png' },
      { role: 'lastImage', path: 'b.png' },
    ]],
  ])('routes a %s job carrying conditioning, handing its local paths to the submitter', async (kind, extra, expected) => {
    await expect(resolveDefaultMediaRoute({ kind, params: { prompt: 'p', ...extra } }))
      .resolves.toMatchObject({ peer: { id: 'peer-1' } });
    expect(prepareRemoteMediaJob).toHaveBeenCalledWith(
      expect.objectContaining({ inputAssets: expected }),
    );
  });

  it('refuses a chained multi-chunk video, which the provider cannot continue', async () => {
    await expect(resolveDefaultMediaRoute({ kind: 'video', params: { prompt: 'p', chunks: 3 } }))
      .rejects.toThrow(/chained chunks/);
  });

  it('allows an empty or single-chunk value through', async () => {
    await expect(resolveDefaultMediaRoute({
      kind: 'video',
      params: { prompt: 'p', chunks: 1, referenceImagePaths: [], loraFilenames: [] },
    })).resolves.toMatchObject({ peer: { id: 'peer-1' } });
  });
});

describe('enqueueUnattendedMediaJob', () => {
  const route = { peerId: 'peer-1', engine: 'comfy', modelId: 'sdxl-remote' };

  // Every autonomous render path funnels through this helper. If one call site
  // kept calling enqueueJob directly, a configured route would apply to some of
  // a project's shots and not others, with no indication why they don't match.
  it('enqueues locally, untouched, when the kind has no route', async () => {
    getSettings.mockResolvedValue({});
    await enqueueUnattendedMediaJob({ kind: 'image', params: { prompt: 'p' }, owner: 'cd:1' });
    expect(enqueueJob).toHaveBeenCalledWith({ kind: 'image', params: { prompt: 'p' }, owner: 'cd:1' });
  });

  it('enqueues the routed marker when the kind has a route', async () => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { image: route } } });
    await enqueueUnattendedMediaJob({ kind: 'image', params: { prompt: 'p' }, owner: 'cd:1' });
    const { params } = enqueueJob.mock.calls.at(-1)[0];
    expect(params.prompt).toBe('');
    expect(params.remoteMedia.request.prompt).toBe('p');
  });

  it('omits owner entirely when the caller passed none', async () => {
    getSettings.mockResolvedValue({});
    await enqueueUnattendedMediaJob({ kind: 'audio', params: { prompt: 'p' } });
    expect(enqueueJob.mock.calls.at(-1)[0]).not.toHaveProperty('owner');
  });

  it('propagates a provider rejection instead of falling back to a local enqueue', async () => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { video: route } } });
    prepareRemoteMediaJob.mockRejectedValue(new Error('Media provider is at capacity'));
    await expect(enqueueUnattendedMediaJob({ kind: 'video', params: { prompt: 'p' } }))
      .rejects.toThrow('Media provider is at capacity');
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

describe('semantic controls the wire cannot carry', () => {
  const route = { peerId: 'peer-1', engine: 'comfy', modelId: 'wan-remote' };

  beforeEach(() => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { video: route, image: route } } });
  });

  // Not conditioning, but still the opposite of what was asked for: the wire
  // can't say "no audio", so the provider renders a clip WITH audio.
  it('refuses a routed video that asked for a silent render', async () => {
    await expect(resolveDefaultMediaRoute({ kind: 'video', params: { prompt: 'p', disableAudio: true } }))
      .rejects.toMatchObject({ code: 'MEDIA_PROVIDER_INPUT_UNSUPPORTED' });
  });

  it('allows the common disableAudio:false, which matches the provider default anyway', async () => {
    await expect(resolveDefaultMediaRoute({ kind: 'video', params: { prompt: 'p', disableAudio: false } }))
      .resolves.toMatchObject({ peer: { id: 'peer-1' } });
  });

  // Post-processing over the produced FILE, not the render: dropping it still
  // returns the requested image, so it is logged rather than refused.
  it('drops post-processing passes the remote executor will not run', () => {
    const params = routedJobParams(
      { prompt: 'p', cleanC2PA: true, denoise: true },
      { request: { modelId: 'm' }, remoteMedia: {} },
    );
    expect(params).not.toHaveProperty('cleanC2PA');
    expect(params).not.toHaveProperty('denoise');
  });
});

describe('hasConfiguredMediaRoute', () => {
  // Local readiness gates ("no Python, skip the render") run BEFORE the enqueue.
  // On a machine that routes because it CAN'T render locally, that gate would
  // skip exactly the work the peer was going to do.
  it('reports a configured kind without probing the peer', async () => {
    getSettings.mockResolvedValue({
      federation: { mediaRouting: { image: { peerId: 'p', engine: 'e', modelId: 'm' } } },
    });
    await expect(hasConfiguredMediaRoute('image')).resolves.toBe(true);
    await expect(hasConfiguredMediaRoute('video')).resolves.toBe(false);
    expect(prepareRemoteMediaJob).not.toHaveBeenCalled();
  });

  it('reports false for an unroutable kind', async () => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { audio: { peerId: 'p', engine: 'e', modelId: 'm' } } } });
    await expect(hasConfiguredMediaRoute('audio')).resolves.toBe(false);
  });
});

describe('non-text video pipelines', () => {
  const route = { peerId: 'peer-1', engine: 'comfy', modelId: 'wan-remote' };

  beforeEach(() => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { video: route } } });
  });

  // routedJobParams DROPS `mode`, so an unguarded first-last-frame or
  // audio-to-video job would come back as a plain text-to-video clip — a
  // valid-looking render of an entirely different pipeline.
  it.each(['fflf', 'a2v', 'image'])('refuses a routed video in %s mode', async (mode) => {
    await expect(resolveDefaultMediaRoute({ kind: 'video', params: { prompt: 'p', mode } }))
      .rejects.toMatchObject({ code: 'MEDIA_PROVIDER_INPUT_UNSUPPORTED' });
  });

  it('allows an explicit text mode and an absent one', async () => {
    await expect(resolveDefaultMediaRoute({ kind: 'video', params: { prompt: 'p', mode: 'text' } }))
      .resolves.toMatchObject({ peer: { id: 'peer-1' } });
    await expect(resolveDefaultMediaRoute({ kind: 'video', params: { prompt: 'p' } }))
      .resolves.toMatchObject({ peer: { id: 'peer-1' } });
  });

  // For images `mode` names the BACKEND (local/codex/grok), not a pipeline, so
  // it is dropped rather than refused — same as the interactive image route.
  it('does not apply the video mode guard to images', async () => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { image: route } } });
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p', mode: 'codex' } }))
      .resolves.toMatchObject({ peer: { id: 'peer-1' } });
  });
});

// `params.mode` on a video job is overloaded — a backend token OR a pipeline
// semantic — and the two need opposite treatment.
describe('overloaded video mode token', () => {
  const route = { peerId: 'peer-1', engine: 'comfy', modelId: 'wan-remote' };

  beforeEach(() => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { video: route } } });
  });

  it('routes a job carrying the local backend token, which states where it would have run', async () => {
    await expect(resolveDefaultMediaRoute({ kind: 'video', params: { prompt: 'p', mode: 'local' } }))
      .resolves.toMatchObject({ peer: { id: 'peer-1' } });
  });

  it('refuses a grok-pinned job rather than substituting the peer model for the cloud render', async () => {
    await expect(resolveDefaultMediaRoute({ kind: 'video', params: { prompt: 'p', mode: 'grok' } }))
      .rejects.toThrow(/grok backend/);
  });

  it('still refuses a genuine non-text pipeline semantic', async () => {
    await expect(resolveDefaultMediaRoute({ kind: 'video', params: { prompt: 'p', mode: 'fflf' } }))
      .rejects.toThrow(/non-text render mode/);
  });
});

// The project's sentinel rule: absent / failed-to-fetch / invalid must never
// collapse into the same value as fetched-and-legitimately-empty.
describe('unreadable settings are not "no route"', () => {
  it('fails the routed enqueue instead of quietly rendering locally', async () => {
    getSettings.mockRejectedValue(new Error('EACCES'));
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p' } }))
      .rejects.toMatchObject({ code: 'MEDIA_ROUTING_UNREADABLE' });
  });

  it('still treats a parsed settings object with no routing as local', async () => {
    getSettings.mockResolvedValue({});
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p' } }))
      .resolves.toBeNull();
  });

  // Callers use this to decide whether a local-readiness verdict may SKIP the
  // render. Skipping is the outcome that silently discards work, so an
  // unreadable read must defer to resolveDefaultMediaRoute's loud failure.
  it('reports routed on an unreadable read, so no caller skips the render', async () => {
    getSettings.mockRejectedValue(new Error('EACCES'));
    await expect(hasConfiguredMediaRoute('image')).resolves.toBe(true);
  });

  it('propagates the unreadable failure through the shared enqueue helper', async () => {
    getSettings.mockRejectedValue(new Error('EACCES'));
    await expect(enqueueUnattendedMediaJob({ kind: 'image', params: { prompt: 'p' } }))
      .rejects.toMatchObject({ code: 'MEDIA_ROUTING_UNREADABLE' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

// ADR docs/decisions/2026-08-20-federated-visual-prompts.md rule 5: a STANDING
// route exports every future prompt of its kind with nobody reviewing, and
// peerFetch's rejectUnauthorized:false leaves a non-tailnet hop unauthenticated.
describe('standing routes are gated on a tailnet peer', () => {
  const route = { peerId: 'peer-1', engine: 'comfy', modelId: 'sdxl-remote' };

  beforeEach(() => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { image: route } } });
  });

  it('refuses a route whose peer is reachable outside the tailnet', async () => {
    prepareRemoteMediaJob.mockImplementation(async ({ peerId, request }) => ({
      peer: { id: peerId, name: 'LAN Box', address: '192.0.2.10' },
      remoteMedia: { peerId, request },
    }));
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p' } }))
      .rejects.toMatchObject({ code: 'MEDIA_ROUTING_PEER_NOT_TAILNET', status: 403 });
  });

  it('names the peer and the reason so the refusal is actionable', async () => {
    prepareRemoteMediaJob.mockImplementation(async ({ peerId, request }) => ({
      peer: { id: peerId, name: 'LAN Box', address: '192.0.2.10' },
      remoteMedia: { peerId, request },
    }));
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p' } }))
      .rejects.toThrow(/LAN Box.*outside the tailnet/s);
  });

  it('allows a MagicDNS peer', async () => {
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p' } }))
      .resolves.toMatchObject({ peer: { id: 'peer-1' } });
  });

  it('allows a CGNAT-addressed peer', async () => {
    prepareRemoteMediaJob.mockImplementation(async ({ peerId, request }) => ({
      peer: { id: peerId, address: '100.64.0.5' },
      remoteMedia: { peerId, request },
    }));
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p' } }))
      .resolves.toMatchObject({ peer: { id: 'peer-1' } });
  });
});

describe('a corrupt settings.json is not "no route"', () => {
  // getSettings() hands back {} for a corrupt file rather than rejecting, which
  // is why this reads through getSettingsWithStatus. A .catch() would never fire.
  it('fails the enqueue when the settings read reports corruption', async () => {
    getSettings.mockRejectedValue(new Error('malformed JSON'));
    await expect(resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p' } }))
      .rejects.toMatchObject({ code: 'MEDIA_ROUTING_UNREADABLE' });
  });

  it('stamps the standing-route bit so the boundary survives the enqueue', async () => {
    getSettings.mockResolvedValue({
      federation: { mediaRouting: { image: { peerId: 'peer-1', engine: 'comfy', modelId: 'sdxl-remote' } } },
    });
    const resolved = await resolveDefaultMediaRoute({ kind: 'image', params: { prompt: 'p' } });
    expect(resolved.remoteMedia.standingRoute).toBe(true);
    expect(routedJobParams({ prompt: 'p' }, resolved).remoteMedia.standingRoute).toBe(true);
  });
});

describe('frame constraint negotiation (issue #4681)', () => {
  const videoRoute = { peerId: 'peer-1', engine: 'local', modelId: 'wan22_t2v_a14b' };

  beforeEach(() => {
    getSettings.mockResolvedValue({ federation: { mediaRouting: { video: videoRoute } } });
  });

  it('snaps a Wan-2.2-shaped capability frame count (33 -> 33 and 40 -> 33 with stride 8)', async () => {
    prepareRemoteMediaJob.mockImplementation(async ({ peerId, kind, request }) => {
      const capability = {
        kind,
        engine: request.engine,
        modelId: request.modelId,
        ready: true,
        frameStride: 8,
      };
      const effectiveRequest = negotiateVideoConstraints(request, capability);
      return {
        peer: { id: peerId, name: 'Render Box', host: 'render-box.tailnet-example.ts.net' },
        capability,
        request: effectiveRequest,
        remoteMedia: { wireVersion: 1, peerId, reconcile: false, cancelRequested: false, request: effectiveRequest },
      };
    });

    const exact = await resolveDefaultMediaRoute({
      kind: 'video',
      params: { prompt: 'a balloon', numFrames: 33 },
    });
    expect(exact.request.numFrames).toBe(33);
    expect(exact.remoteMedia.request.numFrames).toBe(33);

    const snapped = await resolveDefaultMediaRoute({
      kind: 'video',
      params: { prompt: 'a balloon', numFrames: 40 },
    });
    expect(snapped.request.numFrames).toBe(33);
    expect(snapped.remoteMedia.request.numFrames).toBe(33);
  });

  it('snaps frame count down with stride 4 and maxNumFrames', async () => {
    prepareRemoteMediaJob.mockImplementation(async ({ peerId, kind, request }) => {
      const capability = {
        kind,
        engine: request.engine,
        modelId: request.modelId,
        ready: true,
        frameStride: 4,
        maxNumFrames: 33,
      };
      const effectiveRequest = negotiateVideoConstraints(request, capability);
      return {
        peer: { id: peerId, name: 'Render Box', host: 'render-box.tailnet-example.ts.net' },
        capability,
        request: effectiveRequest,
        remoteMedia: { wireVersion: 1, peerId, reconcile: false, cancelRequested: false, request: effectiveRequest },
      };
    });

    const result = await resolveDefaultMediaRoute({
      kind: 'video',
      params: { prompt: 'a balloon', numFrames: 40 },
    });
    expect(result.request.numFrames).toBe(33);
    expect(result.remoteMedia.request.numFrames).toBe(33);
  });

  it('leaves frame count untouched when capability has no frameStride', async () => {
    prepareRemoteMediaJob.mockImplementation(async ({ peerId, kind, request }) => {
      const capability = {
        kind,
        engine: request.engine,
        modelId: request.modelId,
        ready: true,
        frameStride: null,
      };
      const effectiveRequest = negotiateVideoConstraints(request, capability);
      return {
        peer: { id: peerId, name: 'Render Box', host: 'render-box.tailnet-example.ts.net' },
        capability,
        request: effectiveRequest,
        remoteMedia: { wireVersion: 1, peerId, reconcile: false, cancelRequested: false, request: effectiveRequest },
      };
    });

    const result = await resolveDefaultMediaRoute({
      kind: 'video',
      params: { prompt: 'a balloon', numFrames: 40 },
    });
    expect(result.request.numFrames).toBe(40);
    expect(result.remoteMedia.request.numFrames).toBe(40);
  });

  it('validates an older provider payload without the fields and leaves numFrames untouched', async () => {
    prepareRemoteMediaJob.mockImplementation(async ({ peerId, kind, request }) => {
      const capability = {
        kind,
        engine: request.engine,
        modelId: request.modelId,
        ready: true,
      };
      const effectiveRequest = negotiateVideoConstraints(request, capability);
      return {
        peer: { id: peerId, name: 'Render Box', host: 'render-box.tailnet-example.ts.net' },
        capability,
        request: effectiveRequest,
        remoteMedia: { wireVersion: 1, peerId, reconcile: false, cancelRequested: false, request: effectiveRequest },
      };
    });

    const result = await resolveDefaultMediaRoute({
      kind: 'video',
      params: { prompt: 'a balloon', numFrames: 40 },
    });
    expect(result.request.numFrames).toBe(40);
    expect(result.remoteMedia.request.numFrames).toBe(40);
  });

  it('propagates provider constraint rejections', async () => {
    prepareRemoteMediaJob.mockRejectedValue(new ServerError(
      'Requested frame count is invalid',
      { status: 400, code: 'MEDIA_PROVIDER_INPUT_UNSUPPORTED' },
    ));

    await expect(resolveDefaultMediaRoute({
      kind: 'video',
      params: { prompt: 'a balloon', numFrames: 25 },
    })).rejects.toMatchObject({ code: 'MEDIA_PROVIDER_INPUT_UNSUPPORTED', status: 400 });
  });

  it('logs the adjustment when numFrames is snapped', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    prepareRemoteMediaJob.mockImplementation(async ({ peerId, kind, request }) => {
      const capability = {
        kind,
        engine: request.engine,
        modelId: 'wan22_t2v_a14b',
        modelName: 'Wan 2.2 T2V A14B',
        ready: true,
        frameStride: 8,
      };
      const effectiveRequest = negotiateVideoConstraints(request, capability);
      return {
        peer: { id: peerId, name: 'Render Box', host: 'render-box.tailnet-example.ts.net' },
        capability,
        request: effectiveRequest,
        remoteMedia: { wireVersion: 1, peerId, reconcile: false, cancelRequested: false, request: effectiveRequest },
      };
    });

    await resolveDefaultMediaRoute({
      kind: 'video',
      params: { prompt: 'a balloon', numFrames: 40 },
    });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('adjusted numFrames from 40 to 33'));
    logSpy.mockRestore();
  });

  it('propagates negotiated numFrames, fps, width, and height in routedJobParams', () => {
    const jobParams = routedJobParams(
      { prompt: 'a balloon', width: 1280, height: 720, numFrames: 40, fps: 16, durationSeconds: 2.5, mode: 'local' },
      {
        request: { modelId: 'wan22', numFrames: 33, fps: 24, width: 1344, height: 768 },
        remoteMedia: { wireVersion: 1, peerId: 'peer-1' },
      },
    );

    expect(jobParams).toMatchObject({
      prompt: '',
      modelId: 'wan22',
      numFrames: 33,
      fps: 24,
      durationSeconds: 33 / 24,
      width: 1344,
      height: 768,
      remoteMedia: { wireVersion: 1, peerId: 'peer-1' },
    });
    expect(jobParams.mode).toBeUndefined();
  });
});
