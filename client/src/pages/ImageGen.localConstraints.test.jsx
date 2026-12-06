import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  imageGenModel,
  loadImageGenPage,
  renderImageGenPage,
  resetImageGenMockState,
  state,
} from '../test/imageGenPageMocks.jsx';

await loadImageGenPage();

const openModel = imageGenModel('dev');
const restrictedInputs = { supportsLoras: false, supportsImg2Img: false, supportsNegativePrompt: false, cfgDisabled: true };
const flux3 = imageGenModel('flux3-klein-q4', { ...restrictedInputs, runner: 'flux3' });
const minimax = imageGenModel('minimax-h3-image', {
  ...restrictedInputs, runner: 'minimax-h3-image', steps: 6, samplerLocked: true, maxReferenceImages: 16,
});
const lora = { filename: 'example-style.safetensors', name: 'Example Style' };
const prompt = 'A lighthouse at dusk';

describe('Image Gen local model constraints', () => {
  beforeEach(() => {
    resetImageGenMockState();
    state.models = [openModel, flux3, minimax];
  });

  afterEach(() => vi.useRealTimers());

  async function expectBlockedRender(button) {
    expect(button).toBeDisabled();
    state.previewImagePrompt.mockClear();
    await act(async () => {
      fireEvent.submit(button.form);
      vi.advanceTimersByTime(600);
    });
    expect(state.generateImage).not.toHaveBeenCalled();
    expect(state.generateImageMultipart).not.toHaveBeenCalled();
    expect(state.previewImagePrompt).not.toHaveBeenCalled();
  }

  const unsupportedInputs = [
    { name: 'negative prompt', refusal: /negative prompt/, record: { negative_prompt: 'fog' }, clear: () => fireEvent.change(screen.getByLabelText('Negative Prompt'), { target: { value: '' } }) },
    { name: 'LoRA', refusal: /LoRAs/, record: { loraFilenames: [lora.filename] }, clear: () => fireEvent.click(screen.getByRole('button', { name: 'Remove selected LoRAs' })) },
    { name: 'init image', refusal: /init image/, record: { initImageFilename: 'source.png' }, clear: () => fireEvent.click(screen.getByRole('button', { name: 'Remove input image' })) },
  ];

  const unsupportedCases = [flux3, minimax].flatMap((model) => unsupportedInputs.map((input) => ({ model, ...input })));

  it.each(unsupportedCases)('blocks $name for $model.id and resumes after clearing it', async ({ model, record, refusal, clear }) => {
    state.availableLoras = [lora];
    state.getGalleryImages.mockResolvedValue([{
      filename: 'remix.png', prompt, modelId: openModel.id, ...record,
    }]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['image'], { type: 'image/png' }) })));
    try {
      await renderImageGenPage('/media/image?remix=remix.png');
      await waitFor(() => expect(screen.getByLabelText('Prompt')).toHaveValue(prompt));
      await waitFor(() => expect(state.locationSearch).toBe(''));
      const button = screen.getByRole('button', { name: 'Generate' });
      expect(button).toBeEnabled();

      vi.useFakeTimers();
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: model.id } });
      await act(async () => {});
      await expectBlockedRender(button);
      expect(button.title).toMatch(refusal);
      clear();
      expect(button).toBeEnabled();
      await act(async () => { vi.advanceTimersByTime(600); });
      expect(state.previewImagePrompt).toHaveBeenCalledWith(expect.objectContaining({ modelId: model.id, prompt }), { silent: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('blocks a negative prompt supplied by the selected universe style', async () => {
    await renderImageGenPage(`/media/image?modelId=${flux3.id}&prompt=lighthouse`);
    vi.useFakeTimers();
    const button = screen.getByRole('button', { name: 'Generate' });
    expect(button).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Use universe style' }));
    await expectBlockedRender(button);
    expect(button.title).toMatch(/universe style/);
  });

  it('blocks an invalid FLUX.3 custom size and resumes after correction', async () => {
    await renderImageGenPage(`/media/image?modelId=${flux3.id}&width=705&height=1280&prompt=lighthouse`);
    vi.useFakeTimers();
    const button = screen.getByRole('button', { name: 'Generate' });
    await expectBlockedRender(button);
    expect(button.title).toBe('FLUX.3 dimensions must be multiples of 16 between 256 and 1024.');

    act(() => { state.resolutionFieldProps.onChange(704, 1024); });
    expect(button).toBeEnabled();
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(state.previewImagePrompt).toHaveBeenCalledWith(expect.objectContaining({ width: 704, height: 1024 }), { silent: true });
  });

  const flux2 = imageGenModel('flux2-klein-9b-bf16', { runner: 'flux2', quantization: 'none' });
  const quantizedFlux2 = imageGenModel('flux2-klein-4b', { runner: 'flux2', quantization: 'sdnq' });

  it.each([
    { model: flux2, record: { initImageFilename: 'source.png' }, refusal: /cannot combine an init image with reference images/ },
    { model: quantizedFlux2, record: { loraFilenames: [lora.filename] }, refusal: /quantized FLUX\.2 model cannot combine LoRAs with reference images/ },
  ])('blocks $model.id with the server refusal until the references are removed', async ({ model, record, refusal }) => {
    state.models = [model];
    state.availableLoras = [lora];
    state.getGalleryImages.mockResolvedValue([{
      filename: 'remix.png', prompt, modelId: model.id, referenceImageFilenames: ['guide.png'], ...record,
    }]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['image'], { type: 'image/png' }) })));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await renderImageGenPage('/media/image?remix=remix.png');
      const button = await screen.findByRole('button', { name: 'Generate' });
      await waitFor(() => expect(button.title).toMatch(refusal));
      // The slots stay offered, so the user can see what to remove.
      expect(state.referenceImagePickerProps.referenceImages).toHaveLength(4);
      await expectBlockedRender(button);

      fireEvent.click(screen.getByRole('button', { name: 'Remove reference images' }));
      expect(button).toBeEnabled();
      await act(async () => { vi.advanceTimersByTime(600); });
      expect(state.previewImagePrompt).toHaveBeenCalledWith(expect.objectContaining({ modelId: model.id }), { silent: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // #21939 — MOSS SFT reports ONE combined refusal for LoRAs, init images and
  // references, so zeroing only the reference count (with another input still
  // present) returned the identical message and collapsed the reference
  // refusal to null: the in-place Remove button vanished while the
  // contradictory "won't be sent / stay selected" note showed beside the block.
  const moss = imageGenModel('moss-image-sft-bf16', { name: 'MOSS SFT', runner: 'moss-swift', supportsImg2Img: false, supportsLoras: false });

  it.each([
    { label: 'with references alone', record: {}, otherControl: null, stillBlocked: false },
    { label: 'with references and an init image', record: { initImageFilename: 'source.png' }, otherControl: 'Remove input image', stillBlocked: true },
    { label: 'with references and a LoRA', record: { loraFilenames: [lora.filename] }, otherControl: 'Remove selected LoRAs', stillBlocked: true },
  ])('keeps the MOSS reference refusal active $label', async ({ record, otherControl, stillBlocked }) => {
    state.models = [moss];
    state.availableLoras = [lora];
    state.getGalleryImages.mockResolvedValue([{
      filename: 'remix.png', prompt, modelId: moss.id, referenceImageFilenames: ['guide.png'], ...record,
    }]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['image'], { type: 'image/png' }) })));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await renderImageGenPage('/media/image?remix=remix.png');
      const button = await screen.findByRole('button', { name: 'Generate' });
      await waitFor(() => expect(button.title).toMatch(/MOSS SFT supports text-to-image only/));
      // The blocking banner keeps its in-place removal control available...
      expect(screen.getByRole('button', { name: 'Remove reference images' })).toBeInTheDocument();
      // ...and the contradictory "won't be sent / stay selected" note is gone.
      expect(screen.queryByText(/won't be sent/)).toBeNull();
      await expectBlockedRender(button);

      fireEvent.click(screen.getByRole('button', { name: 'Remove reference images' }));
      if (stillBlocked) {
        // The other input keeps the render blocked, with its own removal control.
        await waitFor(() => expect(button.title).toMatch(/MOSS SFT supports text-to-image only/));
        expect(screen.getByRole('button', { name: otherControl })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Remove reference images' })).toBeNull();
        await expectBlockedRender(button);
      } else {
        await waitFor(() => expect(button).toBeEnabled());
        await act(async () => { vi.advanceTimersByTime(600); });
        expect(state.previewImagePrompt).toHaveBeenCalledWith(expect.objectContaining({ modelId: moss.id, prompt }), { silent: true });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // A model that silently ignores extra references keeps the informative
  // "won't be sent" note without blocking submission (#21939).
  it('keeps the won\'t-be-sent note for a model that ignores dropped references', async () => {
    state.getGalleryImages.mockResolvedValue([{
      filename: 'remix.png', prompt, modelId: openModel.id, referenceImageFilenames: ['guide.png'],
    }]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['image'], { type: 'image/png' }) })));
    try {
      await renderImageGenPage('/media/image?remix=remix.png');
      const button = await screen.findByRole('button', { name: 'Generate' });
      await waitFor(() => expect(screen.getByText(/won't be sent/)).toBeInTheDocument());
      expect(screen.queryByText(/remove LoRAs and input images/i)).toBeNull();
      expect(button).toBeEnabled();
      await act(async () => { fireEvent.click(button); });
      expect(state.generateImage).toHaveBeenCalledWith(expect.objectContaining({ modelId: openModel.id, prompt }), { silent: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([flux3, minimax])('only sends remixed steps if the $id sampler is adjustable', async (model) => {
    state.getGalleryImages.mockResolvedValue([{ filename: 'remix.png', modelId: model.id, prompt, steps: 12 }]);
    await renderImageGenPage('/media/image?remix=remix.png');
    await waitFor(() => expect(screen.getByLabelText('Prompt')).toHaveValue(prompt));
    expect(Boolean(screen.queryByLabelText(/Steps/))).toBe(!model.samplerLocked);
    await waitFor(() => expect(state.previewImagePrompt).toHaveBeenCalledWith(expect.objectContaining({ modelId: model.id, prompt }), { silent: true }));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate' })); });
    expect(state.generateImage).toHaveBeenCalledWith(expect.objectContaining({ modelId: model.id, prompt }), { silent: true });
    for (const payload of [state.previewImagePrompt.mock.calls.at(-1)[0], state.generateImage.mock.calls[0][0]]) {
      if (model.samplerLocked) expect(payload).not.toHaveProperty('steps');
      else expect(payload.steps).toBe(12);
    }
  });
});
