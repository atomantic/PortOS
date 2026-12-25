import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assertCreativePlayRender, evaluateMindMediaDraft, assertMindMediaDispatch, queueMindMediaDraft } from './mindMediaDrafts.js';
import { describeMindMediaBackends, mergeMindMediaPolicy } from '../../lib/persistent/mindMediaPolicy.js';

const deps = vi.hoisted(() => ({ config: vi.fn(), image: vi.fn(), video: vi.fn(), propose: vi.fn() }));
vi.mock('./mindRenderProposals.js', () => ({ proposeMindRender: deps.propose }));
vi.mock('../cos/cosState.js', () => ({ getConfig: deps.config }));
vi.mock('../imageGen/submitJob.js', () => ({ executeImageGenerate: deps.image }));
vi.mock('../videoGen/submitJob.js', () => ({ submitVideoGenJob: deps.video }));
vi.mock('../videoGen/modelSelection.js', () => ({ resolveVideoModelSelection: async () => ({ model: { frameOptions: [107, 124], fpsOptions: [24] } }) }));
const configure = mediaPolicy => deps.config.mockResolvedValue({ persistentMindWakeSignals: { mediaPolicy } });

describe('Mind media draft admission', () => {
  beforeEach(() => { vi.resetAllMocks(); configure(undefined); });

  it('keeps local X drafts but makes standalone and each hosted kind opt-in', () => {
    expect(evaluateMindMediaDraft(undefined, { kind: 'image', backend: 'local' })).toBeNull();
    expect(evaluateMindMediaDraft(undefined, { kind: 'image', backend: 'local', standalone: true })).toMatch(/Standalone/);
    expect(evaluateMindMediaDraft(undefined, { kind: 'video', backend: 'fal' })).toMatch(/off/);
    const policy = mergeMindMediaPolicy({ image: { fal: 'allow' } }, { standalone: true });
    expect(evaluateMindMediaDraft(policy, { kind: 'image', backend: 'fal', standalone: true })).toBeNull();
    expect(evaluateMindMediaDraft(policy, { kind: 'video', backend: 'fal', standalone: true })).toMatch(/off/);
  });

  it('fails closed on mismatched media kinds, unknown quotas, and malformed policy', async () => {
    configure({ video: { grok: 'allow', fal: 'quota' } });
    await expect(queueMindMediaDraft({ kind: 'video', backend: 'codex', prompt: 'A landscape', standalone: true })).rejects.toMatchObject({ code: 'MIND_MEDIA_HELD' });
    await expect(queueMindMediaDraft({ kind: 'video', backend: 'fal', prompt: 'A landscape' })).rejects.toMatchObject({ code: 'MIND_MEDIA_HELD' });
    expect(deps.video).not.toHaveBeenCalled();
    expect(evaluateMindMediaDraft({ video: { local: 'typo' } }, { kind: 'video', backend: 'local' })).toMatch(/off/);
  });

  it('offers Grok by default and explicit hosted proposals without dispatching or spending', async () => {
    configure({ standalone: true });
    deps.propose.mockResolvedValue({ status: 'proposed', proposalId: 'review-draft' });
    for (const input of [{ backend: 'grok' }, { backend: 'fal', review: true }]) {
      await expect(queueMindMediaDraft({ ...input, kind: 'video', prompt: 'A landscape', standalone: true }))
        .resolves.toMatchObject({ status: 'proposed' });
    }
    expect(deps.propose).toHaveBeenCalledTimes(2);
    expect(deps.video).not.toHaveBeenCalled();
    expect(deps.image).not.toHaveBeenCalled();
    await expect(assertMindMediaDispatch({ kind: 'video' }, { mode: 'grok', mindResearch: true, mindMediaOrigin: { standalone: true } }))
      .rejects.toMatchObject({ code: 'MIND_MEDIA_HELD' });
  });

  it('offers the shared catalog by kind and lets any compatible provider propose or run unattended when allowed', async () => {
    const rows = describeMindMediaBackends();
    const { QUEUEABLE_IMAGE_MODES, VIDEO_GEN_MODES } = await import('../../lib/generationModes.js');
    expect(rows.filter(row => row.kind === 'image').map(row => row.backend)).toEqual(QUEUEABLE_IMAGE_MODES);
    expect(rows.filter(row => row.kind === 'video').map(row => row.backend)).toEqual(VIDEO_GEN_MODES);
    expect(rows.every(row => row.available === true)).toBe(true);
    for (const { kind, backend } of rows) {
      if (backend === 'local') continue;
      configure({ standalone: true, [kind]: { [backend]: 'review' } });
      deps.propose.mockResolvedValue({ status: 'proposed', kind, backend });
      await expect(queueMindMediaDraft({ kind, backend, accountId: 'x', remoteId: 'post', prompt: 'An original sketch' }))
        .resolves.toMatchObject({ status: 'proposed', kind, backend });
      await expect(assertMindMediaDispatch({ kind }, { mode: backend, mindResearch: true, mindMediaOrigin: { standalone: true } }))
        .rejects.toMatchObject({ code: 'MIND_MEDIA_HELD' });

      configure({ standalone: true, [kind]: { [backend]: 'allow' } });
      if (kind === 'image') deps.image.mockResolvedValueOnce({ body: { jobId: `img-${backend}` } });
      else deps.video.mockResolvedValueOnce({ jobId: `vid-${backend}` });
      await expect(queueMindMediaDraft({ kind, backend, prompt: 'An original sketch', standalone: true }))
        .resolves.toMatchObject({ status: 'queued', kind, backend, mediaJobId: `${kind === 'image' ? 'img' : 'vid'}-${backend}` });
      await expect(assertMindMediaDispatch({ kind }, { mode: backend, mindResearch: true, mindMediaOrigin: { standalone: true } }))
        .resolves.toBeUndefined();
    }
    expect(deps.image).toHaveBeenCalledTimes(QUEUEABLE_IMAGE_MODES.length - 1);
    expect(deps.video).toHaveBeenCalledTimes(VIDEO_GEN_MODES.length - 1);
  });

  it('does not propose a disabled provider, mismatched media kind, or malformed rule', async () => {
    const input = { kind: 'video', backend: 'grok', prompt: 'An original sketch', accountId: 'x', remoteId: 'post', allowHosted: true };
    for (const [policy, params] of [
      [{ video: { grok: 'off' } }, { ...input, review: true }],
      [{ video: { grok: 'suggest' } }, input],
      [{ video: { grok: 'invalid' } }, input],
      [undefined, { ...input, backend: 'codex', review: true }],
      [undefined, { ...input, backend: 'runway' }],
    ]) {
      configure(policy);
      await expect(queueMindMediaDraft(params)).rejects.toMatchObject({ code: 'MIND_MEDIA_HELD' });
    }
    expect(deps.propose).not.toHaveBeenCalled();
  });

  it('renders a creative-play sketch on this machine only, while its own switch and the local rule allow it', async () => {
    const creativeSketch = { sketchId: 'sketch-1' };
    const settings = (enabled, mediaPolicy) => deps.config.mockResolvedValue({ persistentMindWakeSignals: { mediaPolicy, signals: { 'creative-play': { enabled } } } });
    const draft = { kind: 'image', prompt: 'A kiln at dawn', standalone: true };
    const held = { code: 'MIND_MEDIA_HELD' };
    deps.image.mockResolvedValue({ body: { jobId: 'image-job' } });
    deps.video.mockResolvedValue({ jobId: 'clip-job' });

    // The switch for other standalone drafts stays off, and stays closed to them.
    settings(true);
    await expect(queueMindMediaDraft({ ...draft, creativeSketch })).resolves.toMatchObject({ mediaJobId: 'image-job', backend: 'local' });
    expect(deps.image).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'local' }), {}, { mindResearch: true, mindMediaOrigin: { standalone: true }, creativeSketch });
    await expect(queueMindMediaDraft({ ...draft, kind: 'video', creativeSketch })).resolves.toMatchObject({ mediaJobId: 'clip-job' });
    expect(deps.video).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ backend: 'local', numFrames: 107, fps: 24, creativeSketch }), {}, { mindResearch: true, mindMediaOrigin: { standalone: true } });
    await expect(queueMindMediaDraft(draft)).rejects.toMatchObject(held);

    // A hosted provider the user allowed for other drafts is still closed to play.
    settings(true, { standalone: true, image: { fal: 'allow' }, video: { fal: 'allow' } });
    for (const kind of ['image', 'video']) {
      await expect(queueMindMediaDraft({ ...draft, kind, backend: 'fal', creativeSketch })).rejects.toMatchObject(held);
      await expect(assertMindMediaDispatch({ kind }, { mode: 'fal', mindResearch: true, mindMediaOrigin: { standalone: true }, creativeSketch })).rejects.toMatchObject(held);
    }

    // Off again before the render starts, or the local rule off: nothing renders, and nothing is proposed instead.
    const job = [{ kind: 'image' }, { mode: 'local', mindResearch: true, mindMediaOrigin: { standalone: true }, creativeSketch }];
    settings(true);
    await expect(assertMindMediaDispatch(...job)).resolves.toBeUndefined();
    await expect(assertCreativePlayRender('image')).resolves.toBeUndefined();
    for (const off of [() => settings(false), () => settings(true, { image: { local: 'off' } }), () => settings(true, { image: { local: 'review' } })]) {
      off();
      await expect(assertMindMediaDispatch(...job)).rejects.toMatchObject(held);
      await expect(assertCreativePlayRender('image')).rejects.toMatchObject(held);
      await expect(queueMindMediaDraft({ ...draft, creativeSketch })).rejects.toMatchObject(held);
    }
    expect(deps.image).toHaveBeenCalledOnce();
    expect(deps.propose).not.toHaveBeenCalled();
  });

  it('pins one hosted provider without falling back and rechecks permission at dispatch', async () => {
    configure({ standalone: true, video: { fal: 'allow' } });
    deps.video.mockResolvedValue({ jobId: 'test-job' });
    const render = { kind: 'video', backend: 'fal', prompt: 'A landscape', standalone: true };
    await expect(queueMindMediaDraft(render)).resolves.toMatchObject({ backend: 'fal', mediaJobId: 'test-job' });
    expect(deps.video).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      backend: 'fal', mode: 'text', falDuration: 6,
    }), {}, { mindResearch: true, mindMediaOrigin: { standalone: true } });
    await expect(assertMindMediaDispatch({ kind: 'video' }, { mode: 'fal', mindResearch: true, mindMediaOrigin: { standalone: true } })).resolves.toBeUndefined();
    configure({ standalone: true, video: { fal: 'off' } });
    await expect(assertMindMediaDispatch({ kind: 'video' }, { mode: 'fal', mindResearch: true, mindMediaOrigin: { standalone: true } })).rejects.toMatchObject({ code: 'MIND_MEDIA_HELD' });
    // Manual Media Gen uses its existing authorization, not this policy.
    await expect(assertMindMediaDispatch({ kind: 'video' }, { mode: 'fal' })).resolves.toBeUndefined();
    await expect(assertMindMediaDispatch({ kind: 'video' }, { mode: 'text', mindResearch: true, remoteMedia: {} })).rejects.toMatchObject({ code: 'MIND_MEDIA_HELD' });
  });
});
