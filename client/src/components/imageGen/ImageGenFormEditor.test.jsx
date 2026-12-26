import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { IMAGE_GEN_MODE, RUNWAY_IMAGE_DEFAULT_MODEL, RUNWAY_IMAGE_MODELS } from '../../lib/imageGenBackends';
import { resolveCloudModelPicker } from './cloudModelPicker';
import { localImageInputLimits } from '../../../../server/lib/localImageInputRules.js';
import ImageGenFormEditor from './ImageGenFormEditor';

vi.mock('../media/StylePresetPicker', () => ({ default: () => null }));
vi.mock('../media/UniverseStylePicker', () => ({ default: () => null }));
vi.mock('../media/PromptEnhancer', () => ({ default: () => null }));
vi.mock('../media/PromptFromMedia', () => ({ default: () => null }));
vi.mock('../media/MusicVideoFilingSelect', () => ({ default: () => null }));
vi.mock('../media/FilmShotFilingChip', () => ({ default: () => null }));
vi.mock('../media/MusicVideoShotFilingChip', () => ({ default: () => null }));
vi.mock('../federatedMedia/RemoteMediaTargetPicker', () => ({ default: () => null }));

const MODELS = {
  [IMAGE_GEN_MODE.AGY]: ['gemini-saved', 'gemini-selected'],
  [IMAGE_GEN_MODE.RUNWAY]: RUNWAY_IMAGE_MODELS,
};

function renderEditor({
  mode = IMAGE_GEN_MODE.LOCAL,
  derived = {},
  loraTest = {},
  generation = {},
  override,
  savedModel,
  liveModelsByMode = MODELS,
  setCloudModel = vi.fn(),
} = {}) {
  const form = {
    fields: {
      prompt: 'A test scene',
      negativePrompt: '',
      modelId: '',
      optionsOpen: true,
      setOptionsOpen: vi.fn(),
      selectedLoras: [],
      batchCount: 1,
      width: 1024,
      height: 1024,
    },
    catalogs: { models: [], availableLoras: [] },
    settings: { savedCleanC2PAByMode: {}, savedDenoiseByMode: {} },
    derived: { referenceSlotCount: 0, submitBlock: { disabled: false }, localLimits: localImageInputLimits(null), ...derived },
    images: { initImage: { source: null }, activeReferenceImages: [] },
    actions: { handleResolutionChange: vi.fn() },
    loraTest,
    cloudModelPicker: resolveCloudModelPicker({
      mode,
      cloudModelsByMode: { [mode]: override },
      savedCloudModelsByMode: { [mode]: savedModel },
      liveModelsByMode,
      setCloudModel,
    }),
  };
  return render(
    <ImageGenFormEditor
      form={form}
      backend={{ effectiveMode: mode, isLocalMode: mode === IMAGE_GEN_MODE.LOCAL, isAgyMode: mode === IMAGE_GEN_MODE.AGY, agy: {} }}
      generation={{ modelDownload: { getStatus: () => null }, ...generation }}
    />,
  );
}

describe('ImageGenFormEditor submit guard', () => {
  it('names the batch size control with a visible Batch label and hides its multiplication glyph', () => {
    renderEditor();
    expect(screen.getByRole('spinbutton', { name: 'Batch size' })).toBeInTheDocument();
    expect(screen.getByText('Batch')).toBeInTheDocument();
    expect(screen.getByText('×', { selector: 'span[aria-hidden="true"]' })).toBeInTheDocument();
  });

  it('renders prompt hints in a dedicated secondary row separate from the batch control', () => {
    renderEditor({
      derived: {
        needsPrompt: true,
        promptHint: 'Gemini via Agy text-to-image needs a prompt',
        providerUnavailable: false,
      },
    });
    const validationRow = screen.getByTestId('image-action-validation');
    expect(validationRow).toHaveTextContent('Gemini via Agy text-to-image needs a prompt');
    expect(within(validationRow).queryByRole('spinbutton', { name: 'Batch size' })).toBeNull();
  });

  it('suppresses inline prompt and edit-image hints when the active provider is unavailable', () => {
    renderEditor({
      derived: {
        needsPrompt: true,
        promptHint: 'Grok text-to-image needs a prompt',
        editImageMissing: true,
        providerUnavailable: true,
        submitBlock: { disabled: true, reason: 'Grok is not installed on this machine.' },
      },
    });
    expect(screen.queryByTestId('image-action-validation')).toBeNull();
    expect(screen.queryByText('Grok text-to-image needs a prompt')).toBeNull();
    expect(screen.queryByText(/upload a source image/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Generate' })).toHaveAttribute('title', 'Grok is not installed on this machine.');
  });

  it('allows a ready render and can queue more while generating', () => {
    renderEditor({ generation: { generating: true, canCancel: true } });
    expect(screen.getByRole('button', { name: 'Queue' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel current' })).toBeInTheDocument();
  });

  it('disables Generate and shows the submit block’s reason', () => {
    renderEditor({ derived: { submitBlock: { disabled: true, reason: 'Checking the image backend…' } } });
    expect(screen.getByRole('button', { name: 'Generate' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Generate' })).toHaveAttribute('title', 'Checking the image backend…');
  });
});

describe('ImageGenFormEditor cloud model picker', () => {
  it.each([
    [IMAGE_GEN_MODE.AGY, 'Agent model', 'gemini-selected', 'gemini-saved', /gemini-saved/],
    [IMAGE_GEN_MODE.FAL, 'fal.ai model', 'fal-ai/nano-banana-pro', 'fal-ai/flux-2-pro', /FLUX.2/],
    [IMAGE_GEN_MODE.HIGGSFIELD, 'Higgsfield model', 'ideogram/v4.0', 'z-image/turbo', /Z-Image Turbo/],
    [IMAGE_GEN_MODE.GOOGLE, 'Google model', 'gemini-3-pro-image', 'imagen-4.0-fast-generate-001', /Imagen 4 Fast/],
    [IMAGE_GEN_MODE.RUNWAY, 'Runway model', RUNWAY_IMAGE_MODELS[1].id, RUNWAY_IMAGE_DEFAULT_MODEL, /gen4_image/],
  ])('uses the %s catalog and saved default', (mode, label, override, savedModel, defaultLabel) => {
    const setCloudModel = vi.fn();
    renderEditor({ mode, override, savedModel, setCloudModel });
    const picker = screen.getByRole('combobox', { name: label });
    expect(picker).toHaveValue(override);
    const defaultOption = within(picker).getByRole('option', { name: /Settings default/ });
    expect(defaultOption).toHaveTextContent(defaultLabel);
    fireEvent.change(picker, { target: { value: '' } });
    expect(setCloudModel).toHaveBeenCalledWith(mode, '');
  });

  it('ignores an override outside the provider catalog', () => {
    const { controlProps, resolvedModel } = resolveCloudModelPicker({
      mode: IMAGE_GEN_MODE.AGY,
      cloudModelsByMode: { agy: 'removed-model' },
      savedCloudModelsByMode: { agy: 'gemini-saved' },
      liveModelsByMode: MODELS,
      setCloudModel: vi.fn(),
    });
    expect(controlProps.cloudModel).toBe('');
    expect(resolvedModel).toBe('gemini-saved');
  });

  it('keeps a known but unavailable Runway override visible', () => {
    const override = RUNWAY_IMAGE_MODELS[1].id;
    renderEditor({
      mode: IMAGE_GEN_MODE.RUNWAY,
      override,
      liveModelsByMode: { runway: RUNWAY_IMAGE_MODELS.filter((model) => model.id !== override) },
    });
    const picker = screen.getByRole('combobox', { name: 'Runway model' });
    expect(picker).toHaveValue(override);
    expect(within(picker).getByRole('option', { name: `${override} (unavailable)` })).toBeInTheDocument();
  });
});

describe('ImageGenFormEditor references and errors', () => {
  it.each(['FLUX.2', 'Qwen Image 2.1', 'FLUX.3', 'MiniMax H3-Image'])('names %s in the reference caption', (name) => {
    renderEditor({ derived: { referenceSlotCount: 4, currentModel: { name } } });
    expect(screen.getByText(`(up to 4 images for ${name} multi-reference edit)`)).toBeInTheDocument();
  });

  it.each([1, 2])('warns when %i selected reference images cannot be sent', (count) => {
    renderEditor({ derived: { droppedRefCount: count } });
    expect(screen.getByRole('status')).toHaveTextContent(
      `${count} reference ${count === 1 ? 'image' : 'images'} you picked won't be sent`,
    );
  });

  // #21939 — when the references themselves are refused (e.g. MOSS SFT), the
  // blocking banner with its in-place removal must be the only message: the
  // "won't be sent / stay selected" note contradicts a disabled Generate.
  it('shows the reference refusal banner without the won\'t-be-sent note', () => {
    renderEditor({
      derived: {
        droppedRefCount: 2,
        referenceRefusal: 'MOSS SFT supports text-to-image only; remove LoRAs and input images.',
      },
    });
    expect(screen.getByText(/MOSS SFT supports text-to-image only/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove reference images' })).toBeInTheDocument();
    expect(screen.queryByText(/won't be sent/)).toBeNull();
  });

  it('renders the full error and a link for a gated model', () => {
    renderEditor({
      generation: { error: 'Access denied\nAccept the model terms.', errorMeta: { kind: 'gated_repo', repo: 'example/model' } },
    });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Model access required');
    expect(alert).toHaveTextContent('Access denied Accept the model terms.');
    expect(within(alert).getByRole('link', { name: /Request access to example\/model/ }))
      .toHaveAttribute('href', 'https://huggingface.co/example/model');
  });

  it('offers token guidance only when the provider rejects the token', () => {
    renderEditor({ generation: { error: 'Invalid credentials', errorMeta: { kind: 'hf_unauthorized' } } });
    expect(screen.getByRole('alert')).toHaveTextContent('HuggingFace token rejected');
    expect(screen.getByRole('alert')).toHaveTextContent('Paste a fresh token');
    expect(within(screen.getByRole('alert')).queryByRole('link')).toBeNull();
  });
});
