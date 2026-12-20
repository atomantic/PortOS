// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { buildSceneRenderPayload, readWrImageSettings, WR_IMAGE_DEFAULTS } from './wrImageDefaults';

describe('readWrImageSettings', () => {
  it('falls through a stored mode whose backend was disabled', () => {
    expect(readWrImageSettings({
      imageGen: { grok: { enabled: true } },
      writersRoom: { imageGen: { mode: 'codex' } },
    }).mode).toBe('grok');
  });

  it('defaults to a non-legacy enabled cloud backend or the saved install mode', () => {
    expect(readWrImageSettings({ imageGen: { fal: { enabled: true } } }).mode).toBe('fal');
    expect(readWrImageSettings({ imageGen: { mode: 'gemini', gemini: { enabled: true }, codex: { enabled: true } } }).mode)
      .toBe('gemini');
  });

  it('preserves a saved External pin so missing setup is reported by dispatch', () => {
    const imageCfg = readWrImageSettings({ writersRoom: { imageGen: { mode: 'external' } } }, [{ id: 'local' }]);
    const writersRoom = { workId: 'w1', analysisId: 'analysis-1', sceneId: 's1' };
    const payload = buildSceneRenderPayload({ prompt: 'A quiet alley', imageCfg, writersRoom });
    expect(payload).toMatchObject({ mode: 'external', writersRoom });
    expect(payload).not.toHaveProperty('modelId');
  });

  it('uses the install-wide local image model unless the Writers Room has its own choice', () => {
    expect(readWrImageSettings({ imageGen: { local: { modelId: 'qwen-image-2.1' } } }).modelId)
      .toBe('qwen-image-2.1');
    expect(readWrImageSettings({
      imageGen: { local: { modelId: 'qwen-image-2.1' } },
      writersRoom: { imageGen: { modelId: 'scene-model' } },
    }).modelId).toBe('scene-model');
  });
});

describe('buildSceneRenderPayload', () => {
  it('folds prompt + imageCfg into the generate payload, dropping empty steps/seed', () => {
    const payload = buildSceneRenderPayload({ prompt: 'a quiet alley', negativePrompt: 'blurry' });
    expect(payload).toEqual({
      prompt: 'a quiet alley',
      negativePrompt: 'blurry',
      modelId: WR_IMAGE_DEFAULTS.modelId,
      mode: WR_IMAGE_DEFAULTS.mode,
      width: WR_IMAGE_DEFAULTS.width,
      height: WR_IMAGE_DEFAULTS.height,
    });
    expect(payload).not.toHaveProperty('writersRoom');
  });

  it('carries the added prompt blocks as promptAdditions, omitting an empty list', () => {
    const promptAdditions = [{ id: 'scene-style', label: 'Image style', text: 'film noir.' }];
    expect(buildSceneRenderPayload({ prompt: 'p', promptAdditions }).promptAdditions).toEqual(promptAdditions);
    expect(buildSceneRenderPayload({ prompt: 'p', promptAdditions: [] })).not.toHaveProperty('promptAdditions');
  });

  it('parses string steps/seed to numbers', () => {
    const payload = buildSceneRenderPayload({
      prompt: 'p',
      imageCfg: { ...WR_IMAGE_DEFAULTS, steps: '20', seed: '7' },
    });
    expect(payload.steps).toBe(20);
    expect(payload.seed).toBe(7);
  });

  it('includes the writersRoom destination tag when provided', () => {
    const writersRoom = { workId: 'w1', analysisId: 'script', sceneId: 's1' };
    const payload = buildSceneRenderPayload({ prompt: 'p', writersRoom });
    expect(payload.writersRoom).toEqual(writersRoom);
  });

  it('omits the writersRoom tag when null (synchronous lane / missing ids)', () => {
    const payload = buildSceneRenderPayload({ prompt: 'p', writersRoom: null });
    expect(payload).not.toHaveProperty('writersRoom');
  });
});
// @vitest-environment node
