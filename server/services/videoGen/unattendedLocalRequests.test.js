/** Every local text-to-video model accepts the clips PortOS sizes itself: sketches, Mind drafts, Creative Director scenes and storyboard scenes. */
import { describe, expect, it, vi } from 'vitest';
import { getShippedMediaRegistry } from '../../lib/mediaModels/catalogDefaults.js';
import { ASPECT_RATIOS, QUALITIES, presetToRenderParams } from '../../lib/creative/creativeDirectorPresets.js';
import { fitVideoParamsToModel } from '../../lib/video/fitVideoParams.js';
import { isValidFrameCountForModel } from '../../lib/video/videoFrameOptions.js';
import { generateBodySchema } from '../../lib/video/videoGenValidation.js';
import { localDraftClip } from './localDraftClip.js';
import { validateVideoRetryParams } from './validateVideoContract.js';

const catalog = vi.hoisted(() => ({ models: [], defaultId: null }));
vi.mock('../../lib/mediaModels.js', async (importOriginal) => ({
  ...await importOriginal(), getVideoModels: () => catalog.models, getDefaultVideoModelId: () => catalog.defaultId,
}));
vi.mock('../settings.js', async (importOriginal) => ({ ...await importOriginal(), getSettings: async () => ({}) }));

const { mlx, cuda } = getShippedMediaRegistry().video;
// This machine's GPU is not under test.
catalog.models = [...mlx, ...cuda].map(({ hardwareRequirements: _hardware, ...model }) => model);
const textModels = catalog.models.filter(({ supportedModes }) => !supportedModes || supportedModes.includes('text'));
const byRuntime = (runtime) => textModels.find((model) => model.runtime === runtime);

const expectAccepted = async (model, params) => {
  await expect(validateVideoRetryParams({ ...params, modelId: model.id })).resolves.toMatchObject({ id: model.id });
  if (params.numFrames && (model.frameOptions || model.frameStride)) expect(isValidFrameCountForModel(params.numFrames, model), `${params.numFrames} frames`).toBe(true);
};

describe('clips that PortOS sizes itself', () => {
  it.each(textModels.map((model) => [model.id, model]))('%s accepts them', async (_id, model) => {
    catalog.defaultId = model.id;
    const draft = generateBodySchema.parse({ backend: 'local', mode: 'text', prompt: 'A kiln at dawn', width: 768, height: 432, ...await localDraftClip() });
    await expectAccepted(model, draft);
    expect(draft.numFrames / draft.fps).toBeGreaterThanOrEqual(4);

    const controls = { mode: 'text', prompt: 'A kiln at dawn', negativePrompt: 'blur', disableAudio: true, tiling: 'auto' };
    await expectAccepted(model, fitVideoParamsToModel({ ...controls, width: 768, height: 432, chunks: 1 }, model));
    for (const aspectRatio of ASPECT_RATIOS) for (const quality of QUALITIES) for (const durationSeconds of [2, 4.8, 10]) {
      const scene = fitVideoParamsToModel({ ...controls, ...presetToRenderParams({ aspectRatio, quality, durationSeconds }) }, model, { coverSeconds: durationSeconds });
      await expectAccepted(model, scene);
      // The cut takes the shot's length out of the clip. Models with no fixed lengths keep the preset's own rounding.
      if (model.frameOptions || model.frameStride) expect(scene.numFrames / scene.fps).toBeGreaterThanOrEqual(durationSeconds);
    }
  });

  it('is 4 seconds where the model can make that, and its next length where it cannot', async () => {
    const lengths = {};
    for (const runtime of ['ltx2', 'minimax_h3', 'minimax_h3_cuda']) {
      catalog.defaultId = byRuntime(runtime).id;
      lengths[runtime] = await localDraftClip();
    }
    expect(lengths).toEqual({
      ltx2: { numFrames: 97, fps: 24 }, minimax_h3: { numFrames: 107, fps: 24 }, minimax_h3_cuda: { numFrames: 124, fps: 24 },
    });
  });
});
