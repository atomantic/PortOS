import { describe, it, expect } from 'vitest';
import { findImageEditChoice, imageEditChoices } from './imageEditChoices.js';

const ids = (backends) => backends.map((id) => ({ id }));

describe('imageEditChoices', () => {
  it('lists only enabled, edit-capable backends, plan backends first and this machine last', () => {
    const groups = imageEditChoices({
      backends: ids(['local', 'codex', 'grok', 'agy', 'gemini', 'external']),
      localModels: [{ id: 'flux2-klein', name: 'FLUX.2 Klein', runner: 'flux2' }],
    });
    expect(groups.map((group) => group.mode)).toEqual(['codex', 'grok', 'agy', 'gemini', 'local']);
    expect(groups.find((group) => group.mode === 'agy').label).toBe('Gemini via Agy');
    expect(groups.find((group) => group.mode === 'grok')).toMatchObject({ single: true, options: [{ value: 'grok', request: { mode: 'grok' } }] });
  });

  it('routes a local choice by model id and leaves out local models that take no reference image', () => {
    const [local] = imageEditChoices({
      backends: ids(['local']),
      localModels: [
        { id: 'flux2-klein', name: 'FLUX.2 Klein', runner: 'flux2' },
        { id: 'text-only', name: 'Text only', maxReferenceImages: 0 },
      ],
    });
    expect(local.options).toEqual([{ value: 'local::flux2-klein', label: 'FLUX.2 Klein', request: { mode: 'local', modelId: 'flux2-klein' } }]);
    expect(imageEditChoices({ backends: ids(['local']), localModels: [] })).toEqual([]);
  });

  it('offers each metered catalog model that takes an input image', () => {
    const groups = imageEditChoices({
      backends: ids(['fal', 'google', 'higgsfield', 'runway']),
      runwayModels: [{ id: 'gpt_image_2', label: 'GPT Image 2', maxReferences: 16 }, { id: 'text', label: 'Text', maxReferences: 0 }],
    });
    const byMode = Object.fromEntries(groups.map((group) => [group.mode, group.options]));
    expect(byMode.fal.map((option) => option.request.cloudModel)).toContain('fal-ai/nano-banana-pro/edit');
    expect(byMode.fal.every((option) => option.request.cloudModel.endsWith('/edit'))).toBe(true);
    expect(byMode.google.map((option) => option.request.cloudModel)).toContain('gemini-3-pro-image');
    expect(byMode.google.some((option) => option.request.cloudModel.startsWith('imagen'))).toBe(false);
    expect(byMode.higgsfield.length).toBeGreaterThan(0);
    expect(byMode.runway).toEqual([{ value: 'runway::gpt_image_2', label: 'GPT Image 2 (up to 16 refs)', request: { mode: 'runway', cloudModel: 'gpt_image_2' } }]);
  });

  it('finds a choice by its value and reads blank as the current render', () => {
    const groups = imageEditChoices({ backends: ids(['codex']) });
    expect(findImageEditChoice(groups, 'codex').request).toEqual({ mode: 'codex' });
    expect(findImageEditChoice(groups, '')).toBeNull();
    expect(findImageEditChoice(groups, 'fal::gone')).toBeNull();
  });
});
