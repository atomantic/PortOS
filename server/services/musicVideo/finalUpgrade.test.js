import { beforeEach, describe, expect, it, vi } from 'vitest';
import { finalApprovalPatch } from '../../lib/musicVideo/musicVideoFinalApproval.js';
import { planLtxAlignment } from '../videoGen/upscalePlan.js';

const state = { project: null };
const mutateProjectRecord = vi.fn(async (_id, transform) => {
  const outcome = await transform(state.project);
  state.project = outcome.project;
  return outcome;
});
const appendSceneTakes = vi.fn();
const planUpscaleHistoryItem = vi.fn();
const enqueueFalSeedvr2Upscale = vi.fn();
const enqueueTopazUpscale = vi.fn();
const enqueueRealesrganUpscale = vi.fn();
const enqueueLtxUpscale = vi.fn();
const listInFlightSceneJobs = vi.fn(() => []);
vi.mock('./sceneJobs.js', () => ({ listInFlightSceneJobs }));
vi.mock('../videoGen/falUpscaleJob.js', () => ({ enqueueFalSeedvr2Upscale }));
vi.mock('../videoGen/topazJob.js', () => ({ enqueueTopazUpscale }));
vi.mock('../videoGen/realesrganUpscaleJob.js', () => ({ enqueueRealesrganUpscale }));
vi.mock('../videoGen/upscaleJob.js', () => ({ enqueueLtxUpscale }));
const renderSceneClips = vi.fn();
const upscaleHistoryItem = vi.fn();
vi.mock('./projects/projects.js', () => ({ mutateProjectRecord, appendSceneTakes: (...a) => appendSceneTakes(...a) }));
vi.mock('./requireProject.js', () => ({ requireProject: async () => state.project }));
vi.mock('./sceneCardRender.js', () => ({ renderSceneClips: (...a) => renderSceneClips(...a) }));
vi.mock('../videoGen/upscaleVideo.js', () => ({ upscaleHistoryItem, planUpscaleHistoryItem }));

const { approveFinal, upgradeApproved } = await import('./finalUpgrade.js');

const draftShot = (sceneId, approved) => {
  const scene = { sceneId, prompt: `prompt ${sceneId}`, referenceImageId: `img-${sceneId}`, videoHistoryId: `vid-${sceneId}`, takes: [{ takeId: `t-${sceneId}`, kind: 'video', assetId: `vid-${sceneId}`, tier: 'draft' }] };
  return approved ? { ...scene, ...finalApprovalPatch(scene, true).patch } : scene;
};

const source = { width: 768, height: 512, fps: 24, frameCount: 121 };
const ltxPlan = {
  method: 'ltx', source, alignment: planLtxAlignment(source),
  runtime: { supported: true, installed: true },
  adapter: { cached: true, label: 'Spatial Upscaler' },
  baseModel: { cached: true, path: '/cache/base-model' },
};

beforeEach(() => {
  vi.clearAllMocks();
  listInFlightSceneJobs.mockReturnValue([]);
  state.project = { id: 'p1', videoSettings: { backend: 'local', upscaleMethod: 'lanczos' }, scenes: [draftShot('a', true), draftShot('b', false)] };
});

describe('final upgrade', () => {
  it('uses the selected take in the locked record', async () => {
    mutateProjectRecord.mockImplementationOnce(async (_id, transform) => {
      const replacement = { ...draftShot('b', false), videoHistoryId: 'replacement', takes: [
        { kind: 'video', assetId: 'replacement', takeId: 't-replacement', tier: 'draft' },
      ] };
      return transform({ ...state.project, scenes: [state.project.scenes[0], replacement] });
    });
    const out = await approveFinal('p1', { sceneIds: ['b', 'a'], approved: true });
    expect(mutateProjectRecord).toHaveBeenCalledTimes(1);
    expect(out.scenes.map(scene => scene.finalApproval.takeId)).toEqual(['t-replacement', 't-a']);
    expect(out.counts).toMatchObject({ draft: 2, approved: 2 });
  });

  it('dry-run plans only approved shots and renders nothing', async () => {
    const out = await upgradeApproved('p1', { method: 'upscale', dryRun: true });
    expect(out.shots).toEqual([{ sceneId: 'a', status: 'ready', method: 'upscale', upscaleMethod: 'lanczos', upscaleTargetResolution: '1080p', costUsd: 0 }]);
    expect(out.totalCostUsd).toBe(0);
    expect(planUpscaleHistoryItem).not.toHaveBeenCalled();
    expect(upscaleHistoryItem).not.toHaveBeenCalled();
    expect(renderSceneClips).not.toHaveBeenCalled();
  });

  it('refuses an unapproved shot named explicitly', async () => {
    const out = await upgradeApproved('p1', { sceneIds: ['b'], method: 'upscale' });
    expect(out.results).toEqual([{ sceneId: 'b', ok: false, status: 'not-approved' }]);
    expect(upscaleHistoryItem).not.toHaveBeenCalled();
  });

  it('upscale records a final take and selects it', async () => {
    upscaleHistoryItem.mockResolvedValue({ id: 'vid-up' });
    appendSceneTakes.mockResolvedValue({ scene: { videoHistoryId: 'vid-up', takes: [] }, appended: [{ takeId: 't-up' }] });
    const out = await upgradeApproved('p1', { method: 'upscale' });
    expect(appendSceneTakes).toHaveBeenCalledWith('p1', 'a', [expect.objectContaining({ kind: 'video', assetId: 'vid-up', tier: 'final' })]);
    expect(appendSceneTakes.mock.calls[0][2][0].upscaledFrom).toBe('vid-a');
    expect(out.results[0]).toMatchObject({ ok: true, takeId: 't-up' });
  });

  it('prices SeedVR2 per source and forwards the configured target and scene when queued', async () => {
    state.project.videoSettings = { upscaleMethod: 'fal-seedvr2', upscaleTargetResolution: '1440p' };
    planUpscaleHistoryItem.mockResolvedValue({ method: 'fal-seedvr2', runtime: { installed: true }, estimatedCostUsd: 0.4128 });
    enqueueFalSeedvr2Upscale.mockResolvedValue({ jobId: 'upscale-a', status: 'queued' });
    const plan = await upgradeApproved('p1', { method: 'upscale', dryRun: true });
    expect(plan).toMatchObject({ upscaleMethod: 'fal-seedvr2', upscaleTargetResolution: '1440p', totalCostUsd: 0.4128 });
    expect(planUpscaleHistoryItem).toHaveBeenCalledWith('vid-a', { method: 'fal-seedvr2', targetResolution: '1440p' });
    expect(enqueueFalSeedvr2Upscale).not.toHaveBeenCalled();

    const result = await upgradeApproved('p1', { method: 'upscale', upscaleTargetResolution: '1080p' });
    expect(result.results).toEqual([{ sceneId: 'a', ok: true, method: 'upscale', jobId: 'upscale-a', status: 'queued' }]);
    expect(enqueueFalSeedvr2Upscale).toHaveBeenCalledWith('vid-a', {
      targetResolution: '1080p',
      musicVideo: { projectId: 'p1', sceneId: 'a', tier: 'final', selectOnComplete: true },
    });
    expect(appendSceneTakes).not.toHaveBeenCalled();
  });

  describe('a paid upscale', () => {
    beforeEach(() => {
      state.project.videoSettings = { upscaleMethod: 'fal-seedvr2', upscaleTargetResolution: '1080p' };
      planUpscaleHistoryItem.mockResolvedValue({ method: 'fal-seedvr2', runtime: { installed: true }, estimatedCostUsd: 0.4 });
    });
    const upscale = async () => (await upgradeApproved('p1', { method: 'upscale' })).results;
    const pending = [{ sceneId: 'a', ok: false, error: 'An upscale is already in progress for this shot.', code: 'UPSCALE_PENDING' }];

    it('is bought once for two clicks, and not while an earlier one of the shot still runs', async () => {
      let accept;
      enqueueFalSeedvr2Upscale.mockReturnValue(new Promise((resolve) => { accept = resolve; }));
      const first = upscale();
      await vi.waitFor(() => expect(enqueueFalSeedvr2Upscale).toHaveBeenCalledOnce());
      // A second purchase would wait for the queue here, as the first one does.
      const second = await Promise.race([upscale(), new Promise((resolve) => { setTimeout(resolve, 200, 'bought again'); })]);
      accept({ jobId: 'upscale-a', status: 'queued' });
      expect(second).toEqual(pending);
      expect(await first).toMatchObject([{ ok: true, jobId: 'upscale-a' }]);

      listInFlightSceneJobs.mockReturnValueOnce([{ jobId: 'upscale-a', lane: 'upscale', sceneId: 'a', status: 'running' }]);
      expect(await upscale()).toEqual(pending);
      expect(enqueueFalSeedvr2Upscale).toHaveBeenCalledOnce();
    });

    it.each([
      ['another clip was selected and approved', () => {
        const scene = { sceneId: 'a', prompt: 'prompt a', videoHistoryId: 'vid-new', takes: [{ takeId: 't-new', kind: 'video', assetId: 'vid-new', tier: 'draft' }] };
        return { ...scene, ...finalApprovalPatch(scene, true).patch };
      }],
      ['the approval was cleared', () => draftShot('a', false)],
    ])('is not bought when %s after the price was read', async (_label, changed) => {
      planUpscaleHistoryItem.mockImplementationOnce(async () => {
        state.project = { ...state.project, scenes: [changed()] };
        return { method: 'fal-seedvr2', runtime: { installed: true }, estimatedCostUsd: 0.4 };
      });
      expect(await upscale()).toMatchObject([{ sceneId: 'a', ok: false, code: 'UPSCALE_SHOT_CHANGED' }]);
      expect(enqueueFalSeedvr2Upscale).not.toHaveBeenCalled();
    });
  });

  it('requires a Topaz quote per shot before submitting a paid upgrade', async () => {
    state.project.videoSettings.upscaleMethod = 'fal-topaz';
    const plan = await upgradeApproved('p1', { method: 'upscale', dryRun: true });
    expect(plan).toMatchObject({ totalCostUsd: null, shots: [{ sceneId: 'a', historyId: 'vid-a', status: 'ready' }] });
    expect(planUpscaleHistoryItem).not.toHaveBeenCalled();
    const refused = await upgradeApproved('p1', { method: 'upscale' });
    expect(refused.results[0]).toMatchObject({ ok: false, code: 'TOPAZ_QUOTE_REQUIRED' });
    expect(enqueueTopazUpscale).not.toHaveBeenCalled();
    enqueueTopazUpscale.mockResolvedValue({ jobId: 'topaz-upscale', status: 'queued' });
    const queued = await upgradeApproved('p1', { method: 'upscale', topazQuotes: { a: 'confirmed-quote' } });
    expect(queued.results[0]).toMatchObject({ ok: true, jobId: 'topaz-upscale', status: 'queued' });
    expect(enqueueTopazUpscale).toHaveBeenCalledWith('vid-a', 'confirmed-quote', {
      musicVideo: { projectId: 'p1', sceneId: 'a', tier: 'final', selectOnComplete: true },
    });
  });

  it('plans Real-ESRGAN readiness read-only and queues attributed jobs once installed', async () => {
    state.project.videoSettings.upscaleMethod = 'realesrgan';
    planUpscaleHistoryItem.mockResolvedValueOnce({
      method: 'realesrgan',
      runtime: { supported: true, installed: false, reason: 'Real-ESRGAN (ncnn Vulkan) is not installed on this machine.', installTarget: { version: 'v0.2.5.0', sizeBytes: 51_817_124 } },
    });
    const blocked = await upgradeApproved('p1', { method: 'upscale', dryRun: true });
    expect(blocked.shots).toEqual([expect.objectContaining({
      sceneId: 'a', status: 'upscale-blocked', upscaleMethod: 'realesrgan', upscalerSupported: true,
      upscalerInstallTarget: { version: 'v0.2.5.0', sizeBytes: 51_817_124 },
      reason: expect.stringMatching(/not installed/),
    })]);
    expect(enqueueRealesrganUpscale).not.toHaveBeenCalled();

    planUpscaleHistoryItem.mockResolvedValue({ method: 'realesrgan', runtime: { supported: true, installed: true, reason: null }, source });
    enqueueRealesrganUpscale.mockResolvedValue({ jobId: 'realesrgan-a', status: 'queued' });
    const ready = await upgradeApproved('p1', { method: 'upscale', dryRun: true });
    expect(ready.shots).toEqual([expect.objectContaining({ sceneId: 'a', status: 'ready', upscaleMethod: 'realesrgan', costUsd: 0 })]);
    const queued = await upgradeApproved('p1', { method: 'upscale' });
    expect(queued.results).toEqual([{ sceneId: 'a', ok: true, method: 'upscale', jobId: 'realesrgan-a', status: 'queued' }]);
    expect(enqueueRealesrganUpscale).toHaveBeenCalledWith('vid-a', {
      realesrganModel: undefined,
      musicVideo: { projectId: 'p1', sceneId: 'a', tier: 'final', selectOnComplete: true },
    });
  });

  it('blocks Real-ESRGAN if the source cadence cannot be measured', async () => {
    planUpscaleHistoryItem.mockResolvedValueOnce({
      method: 'realesrgan',
      runtime: { supported: true, installed: true, installTarget: { version: 'v0.2.5.0', sizeBytes: 51_817_124 } },
      source: { ...source, fps: null },
    });
    const plan = await upgradeApproved('p1', { method: 'upscale', upscaleMethod: 'realesrgan', dryRun: true });
    expect(plan.shots).toMatchObject([{
      sceneId: 'a', status: 'upscale-blocked', reason: expect.stringContaining('frame rate could not be measured'),
      upscalerSupported: true, upscalerInstallTarget: null,
    }]);
  });

  it('blocks SeedVR2 without a cost estimate', async () => {
    planUpscaleHistoryItem.mockResolvedValueOnce({
      method: 'fal-seedvr2', runtime: { installed: true }, estimatedCostUsd: null,
    });
    const plan = await upgradeApproved('p1', { method: 'upscale', upscaleMethod: 'fal-seedvr2', dryRun: true });
    expect(plan.shots).toMatchObject([{
      sceneId: 'a', status: 'upscale-blocked', reason: expect.stringContaining('cost estimate'),
    }]);
  });

  it.each([
    ['runtime', { runtime: { supported: true, installed: false, reason: 'LTX runtime is missing.' } }, 'LTX runtime is missing'],
    ['hardware', { baseModel: { ...ltxPlan.baseModel, hardwareCompatibility: { state: 'unavailable', reasons: ['Insufficient memory'] } } }, 'Insufficient memory'],
    ['adapter', { adapter: { ...ltxPlan.adapter, cached: false } }, 'Spatial Upscaler is not downloaded'],
    ['base model', { baseModel: { cached: false, path: null } }, 'model pack for this backend is not downloaded'],
    ['alignment', { alignment: { ...ltxPlan.alignment, padWidth: null } }, 'cannot be aligned to the model grid'],
    ['prior upscale', { alreadyUpscaled: true }, 'Cannot upscale an already-upscaled video'],
  ])('blocks a local LTX dry run for %s', async (_axis, patch, reason) => {
    planUpscaleHistoryItem.mockResolvedValueOnce({ ...ltxPlan, ...patch });
    const plan = await upgradeApproved('p1', { method: 'upscale', upscaleMethod: 'local-ltx25', dryRun: true });
    expect(planUpscaleHistoryItem).toHaveBeenCalledWith('vid-a', { method: 'ltx' });
    expect(plan.shots).toMatchObject([{
      sceneId: 'a', status: 'upscale-blocked', upscaleMethod: 'local-ltx25', reason: expect.stringContaining(reason),
    }]);
    expect(enqueueLtxUpscale).not.toHaveBeenCalled();
  });

  it('marks a ready local LTX clip as ready at zero cost', async () => {
    planUpscaleHistoryItem.mockResolvedValueOnce(ltxPlan);
    const plan = await upgradeApproved('p1', { method: 'upscale', upscaleMethod: 'local-ltx25', dryRun: true });
    expect(plan).toMatchObject({
      shots: [{ sceneId: 'a', status: 'ready', upscaleMethod: 'local-ltx25', costUsd: 0 }], totalCostUsd: 0,
    });
    expect(enqueueLtxUpscale).not.toHaveBeenCalled();
  });

  it('surfaces a failed source probe as blocked and leaves the remaining shots plannable', async () => {
    state.project.scenes[1] = draftShot('b', true);
    planUpscaleHistoryItem.mockRejectedValueOnce(new Error('Video not found')).mockResolvedValueOnce(ltxPlan);
    const plan = await upgradeApproved('p1', { method: 'upscale', upscaleMethod: 'local-ltx25', dryRun: true });
    expect(plan.shots).toMatchObject([
      { sceneId: 'a', status: 'upscale-blocked', reason: 'Video not found' },
      { sceneId: 'b', status: 'ready' },
    ]);
  });

  it('re-render submits a final-tier clip and leaves the selection alone', async () => {
    state.project.videoSettings = { backend: 'fal' };
    renderSceneClips.mockResolvedValue({ jobId: 'j1' });
    const plan = await upgradeApproved('p1', { method: 'rerender', dryRun: true });
    expect(plan.shots[0]).toMatchObject({ status: 'ready', method: 'rerender' });
    const out = await upgradeApproved('p1', { method: 'rerender' });
    expect(renderSceneClips).toHaveBeenCalledWith(expect.anything(), { sceneId: 'a', tier: 'final' });
    expect(appendSceneTakes).not.toHaveBeenCalled();
    expect(out.results[0].ok).toBe(true);
  });

  describe('a paid re-render', () => {
    const rerender = (options = {}) => upgradeApproved('p1', { method: 'rerender', ...options });
    beforeEach(() => { state.project.videoSettings = { backend: 'fal' }; });

    it('is bought once while the first one is queued or running, and again when that has ended', async () => {
      renderSceneClips.mockResolvedValue({ jobId: 'j1' });
      expect((await rerender({ dryRun: true })).totalCostUsd).toBeGreaterThan(0);

      listInFlightSceneJobs.mockReturnValue([{ jobId: 'j1', lane: 'video', sceneId: 'a', status: 'queued', tier: 'final' }]);
      expect(await rerender({ dryRun: true })).toMatchObject({ totalCostUsd: 0, shots: [{ sceneId: 'a', status: 'rendering' }] });
      expect((await rerender()).results).toEqual([{ sceneId: 'a', ok: false, status: 'rendering' }]);
      expect(renderSceneClips).not.toHaveBeenCalled();

      // A draft of the shot, and a final clip of another one, are no reason to wait.
      listInFlightSceneJobs.mockReturnValue([
        { jobId: 'd', lane: 'video', sceneId: 'a', status: 'running', tier: 'draft' }, { jobId: 'b', lane: 'video', sceneId: 'b', status: 'running', tier: 'final' },
      ]);
      expect((await rerender()).results).toMatchObject([{ ok: true, jobId: 'j1' }]);
      expect(renderSceneClips).toHaveBeenCalledOnce();
    });

    it('is bought once for two requests at the same time', async () => {
      let accept;
      renderSceneClips.mockReturnValueOnce(new Promise((resolve) => { accept = resolve; })).mockResolvedValue({ jobId: 'j2' });
      const first = rerender();
      await vi.waitFor(() => expect(renderSceneClips).toHaveBeenCalledOnce());
      expect((await rerender()).results).toEqual([{ sceneId: 'a', ok: false, status: 'rendering' }]);
      accept({ jobId: 'j1' });
      expect((await first).results).toMatchObject([{ ok: true, jobId: 'j1' }]);
      expect(renderSceneClips).toHaveBeenCalledOnce();
    });
  });
});
