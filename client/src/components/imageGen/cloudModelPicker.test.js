import { describe, expect, it } from 'vitest';
import { resolveCloudModelPicker } from './cloudModelPicker';
import { AGY_IMAGEGEN_DEFAULT_MODEL, IMAGE_GEN_MODE } from '../../lib/imageGenBackends';

const pick = (extra) => resolveCloudModelPicker({
  mode: IMAGE_GEN_MODE.AGY, cloudModelsByMode: {}, savedCloudModelsByMode: {},
  liveModelsByMode: { [IMAGE_GEN_MODE.AGY]: ['gemini-a', 'gemini-b'] }, setCloudModel: () => {}, ...extra,
});

describe('resolveCloudModelPicker — Agy default', () => {
  it('names the preset default model when nothing is saved', () => {
    const picker = pick({ presetDefaultsByMode: { [IMAGE_GEN_MODE.AGY]: 'gemini-b' } });
    expect(picker.resolvedModel).toBe('gemini-b');
    expect(picker.controlProps.cloudModelDefaultLabel).toBe('gemini-b');
  });

  it('prefers the model saved in Settings over the preset default', () => {
    const picker = pick({ savedCloudModelsByMode: { [IMAGE_GEN_MODE.AGY]: 'gemini-a' }, presetDefaultsByMode: { [IMAGE_GEN_MODE.AGY]: 'gemini-b' } });
    expect(picker.resolvedModel).toBe('gemini-a');
  });

  it('falls back to the shipped pin before the preset default is known', () => {
    expect(pick().resolvedModel).toBe(AGY_IMAGEGEN_DEFAULT_MODEL);
  });
});
