import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  selectLocalImageModelFromSettings: vi.fn(),
  enqueueJob: vi.fn(),
  loraCompatKey: vi.fn(),
  resolveCharacterLoras: vi.fn(),
}));

vi.mock('../imageGen/prepareParams.js', () => ({
  selectLocalImageModelFromSettings: (...args) => mocks.selectLocalImageModelFromSettings(...args),
  resolveLocalImageModel: (settings, { modelId }) => ({ pythonPath: settings.imageGen.local.pythonPath, selectedModel: modelId ? { id: modelId } : undefined }),
}));
vi.mock('../mediaJobQueue/index.js', () => ({
  enqueueJob: (...args) => mocks.enqueueJob(...args),
  cancelJob: vi.fn(),
}));
vi.mock('../../lib/runners.js', async (importOriginal) => ({
  ...await importOriginal(),
  loraCompatKey: mocks.loraCompatKey,
}));
vi.mock('../characterLoraResolver.js', () => ({
  resolveCharacterLoras: (...args) => mocks.resolveCharacterLoras(...args),
}));
vi.mock('../../lib/image/imageCleanDefaults.js', () => ({
  resolveImageCleaners: vi.fn(() => ({ cleanC2PA: false, denoise: false })),
}));

import { applyCharacterLorasToRender, enqueueImageJob, loraRenderOptions } from './visualStageHelpers.js';
import { IMAGE_GEN_MODE } from '../imageGen/modes.js';

const settings = { imageGen: { local: { pythonPath: '/python', modelId: 'install-pin' } } };
const selectedModel = { id: 'resolved-model' };
const characterLora = {
  filename: 'character.safetensors',
  scale: 0.8,
  triggerWord: 'sampleword',
  character: { entryId: 'entry-1' },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.selectLocalImageModelFromSettings.mockReturnValue(selectedModel);
  mocks.enqueueJob.mockReturnValue({ jobId: 'job-1' });
  mocks.loraCompatKey.mockReturnValue('compat:resolved-model');
  mocks.resolveCharacterLoras.mockResolvedValue([characterLora]);
});

describe('pipeline local model selection', () => {
  it('uses one resolved model for LoRA compatibility and the queued job', async () => {
    const settingsInUse = { ...settings };
    const options = {};
    const loraResult = await applyCharacterLorasToRender({
      matchedCharacters: [{ entryId: 'entry-1' }],
      mode: IMAGE_GEN_MODE.LOCAL,
      options,
      settings: settingsInUse,
    });

    await enqueueImageJob({
      prompt: 'pipeline render',
      world: null,
      settings: settingsInUse,
      options: { ...options, ...loraRenderOptions(loraResult.loras) },
      mode: IMAGE_GEN_MODE.LOCAL,
      owner: 'pipeline-test',
      logLine: 'pipeline test',
      selectedModel: loraResult.selectedModel,
    });

    expect(mocks.selectLocalImageModelFromSettings).toHaveBeenCalledOnce();
    expect(mocks.selectLocalImageModelFromSettings).toHaveBeenCalledWith(settingsInUse, undefined);
    expect(mocks.loraCompatKey).toHaveBeenCalledWith(selectedModel);
    expect(mocks.resolveCharacterLoras).toHaveBeenCalledWith(
      [{ entryId: 'entry-1' }],
      { compatKey: 'compat:resolved-model' },
    );
    expect(mocks.enqueueJob.mock.calls[0][0].params).toMatchObject({
      modelId: 'resolved-model',
      loraFilenames: ['character.safetensors'],
      loraScales: [0.8],
    });
  });
});

describe('pipeline prompt length and scene additions', () => {
  const render = (extra) => enqueueImageJob({
    world: null, settings, options: {}, mode: IMAGE_GEN_MODE.LOCAL,
    owner: 'pipeline-test', logLine: 'pipeline test', selectedModel, ...extra,
  });

  it('refuses when no local model is registered and enqueues nothing', async () => {
    mocks.selectLocalImageModelFromSettings.mockReturnValue(undefined);
    await expect(render({ prompt: 'a scene', selectedModel: null })).rejects.toMatchObject({
      status: 400, code: 'IMAGE_GEN_UNKNOWN_MODEL', message: 'No local image-gen models are registered.',
    });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it('refuses a prompt over the image-gen ceiling with a count and enqueues nothing', async () => {
    await expect(render({ prompt: 'x'.repeat(32001) })).rejects.toMatchObject({ status: 400, code: 'IMAGE_PROMPT_TOO_LONG' });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it('sends a long prompt whole and carries the scene additions as chips', async () => {
    const prompt = `Setting block. ${'y'.repeat(5000)}`;
    await render({ prompt, sceneAdditions: [{ id: 'scene-setting', label: 'Setting', text: 'Setting block.' }] });
    const { params } = mocks.enqueueJob.mock.calls[0][0];
    expect(params.prompt).toBe(prompt);
    expect(params.promptAdditions).toEqual([{ id: 'scene-setting', label: 'Setting', text: 'Setting block.' }]);
  });
});
