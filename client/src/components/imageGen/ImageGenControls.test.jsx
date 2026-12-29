import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import ImageGenControls from './ImageGenControls';
import { FAL_FEATURED_EDIT_MODEL_IDS, FAL_IMAGE_MODEL_OPTIONS, IMAGE_GEN_MODE } from '../../lib/imageGenBackends';

const MODELS = [{ id: 'z-image-turbo', name: 'Z-Image-Turbo', runner: 'z_image' }];

// Minimal shared props — every consumer routes resolution through onResolutionChange.
const baseProps = (overrides = {}) => ({
  mode: IMAGE_GEN_MODE.LOCAL,
  models: MODELS,
  modelId: 'z-image-turbo',
  onResolutionChange: vi.fn(),
  ...overrides,
});

describe('ImageGenControls — fal edit highlight', () => {
  it('leads with the featured edit endpoints only while editing', () => {
    const props = {
      ...baseProps({ mode: IMAGE_GEN_MODE.FAL, models: [], modelId: '', showModel: false }),
      cloudModels: FAL_IMAGE_MODEL_OPTIONS,
      cloudModel: '',
      onCloudModelChange: vi.fn(),
      cloudModelLabel: 'fal.ai model',
    };
    const { container, rerender } = render(<ImageGenControls {...props} />);
    expect(container.querySelector('optgroup[label="Edit / refine"]')).toBeNull();
    expect([...container.querySelectorAll('optgroup[label="Featured"] option')].map((option) => option.value).slice(0, 2))
      .toEqual(['fal-ai/bytedance/seedream/v4.5/text-to-image', 'fal-ai/nano-banana-pro']);
    rerender(<ImageGenControls {...props} cloudModelEditing />);
    expect([...container.querySelectorAll('optgroup[label="Edit / refine"] option')].map((option) => option.value))
      .toEqual([...FAL_FEATURED_EDIT_MODEL_IDS]);
    expect([...container.querySelectorAll('optgroup[label="Featured"] option')].map((option) => option.value))
      .not.toContain(FAL_FEATURED_EDIT_MODEL_IDS[0]);
  });
});

it('spans the custom grid for catalog messages and lets the seed input shrink', () => {
  const props = baseProps({ models: [], showSeed: true, className: 'grid grid-cols-2 sm:grid-cols-4' });
  const { rerender } = render(<ImageGenControls {...props} modelsState="error" modelsError="Unavailable" />);
  expect(screen.getByRole('alert')).toHaveClass('col-span-full');
  rerender(<ImageGenControls {...props} modelsState="ready" />);
  expect(screen.getByRole('status')).toHaveClass('col-span-full');
  expect(screen.getByLabelText('Seed')).toHaveClass('min-w-0');
});

describe('ImageGenControls — custom dimensions', () => {

  it('renders before the caller supplies a model or runtime status', () => {
    render(<ImageGenControls {...baseProps({ modelId: undefined, width: 1024, height: 1024 })} />);
    expect(screen.getByLabelText('Model')).toBeInTheDocument();
  });

  it('shows FLUX.3 license terms without an acceptance gate and hides baked-in controls', () => {
    render(<ImageGenControls {...baseProps({ models: [{ id: 'flux3-klein-q4', runner: 'flux3', cfgDisabled: true,
      disclosure: 'Community weights are ungated; access does not verify upstream acceptance.', licenseUrl: 'https://huggingface.co/black-forest-labs/flux-3-image-klein/blob/main/LICENSE.md' }],
      modelId: 'flux3-klein-q4', width: 1024, height: 1024, showQuantize: true })} />);
    expect(screen.queryByLabelText(/Quantiz/i)).toBeNull();
    expect(screen.queryByLabelText(/Guidance/i)).toBeNull();
    expect(screen.getByRole('link', { name: 'Read the FLUX Kommunity License' })).toHaveAttribute('href', expect.stringContaining('LICENSE.md'));
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('option', { name: /1536/ })).toBeNull();
  });
  it('offers the Omni download with its license, fixed FP8 format and adjustable guidance', () => {
    const model = { id: 'qwen-image-2.1-omni-fp8', name: 'Qwen-Image 2.1 Uncensored Omni v0.2 (FP8)',
      runner: 'qwen', quantization: 'fp8', license: 'qwen-research', licenseUrl: 'https://example.test/LICENSE',
      disclosure: 'FP8 weights expand to BF16 on GPU.' };
    const onModelDownload = vi.fn();
    render(<ImageGenControls {...baseProps({ models: [model], modelId: model.id, width: 1024, height: 1024,
      guidance: 5, onGuidanceChange: vi.fn(), modelStatus: { id: model.id, cached: false }, onModelDownload })} />);
    expect(screen.getByLabelText('Model')).toHaveValue(model.id);
    expect(screen.getByText(/FP8 weights expand/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Read the Qwen Research License' })).toHaveAttribute('href', model.licenseUrl);
    expect(screen.queryByLabelText(/Quantiz/i)).toBeNull();
    expect(screen.getByLabelText(/Guidance/i)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(onModelDownload).toHaveBeenCalledWith(model.id);
  });

  it('does not offer unvalidated MOSS quantization choices', () => {
    render(<ImageGenControls {...baseProps({ models: [{ id: 'moss', runner: 'moss-swift' }], modelId: 'moss', width: 1024, height: 1024, showQuantize: true })} />);
    expect(screen.queryByLabelText(/Quantiz/i)).toBeNull();
  });
  it('hides the width/height inputs when the size matches a preset', () => {
    render(<ImageGenControls {...baseProps({ width: 1024, height: 1024 })} />);
    expect(screen.queryByLabelText('Width')).toBeNull();
    expect(screen.queryByLabelText('Height')).toBeNull();
  });

  it('reveals width/height inputs when "Custom…" is selected', () => {
    render(<ImageGenControls {...baseProps({ width: 1024, height: 1024 })} />);
    fireEvent.change(screen.getByLabelText('Resolution'), { target: { value: '__custom__' } });
    expect(screen.getByLabelText('Width')).toBeTruthy();
    expect(screen.getByLabelText('Height')).toBeTruthy();
  });

  it('auto-shows the inputs when the current size matches no preset (e.g. 704×1280)', () => {
    render(<ImageGenControls {...baseProps({ width: 704, height: 1280 })} />);
    expect(screen.getByLabelText('Width').value).toBe('704');
    expect(screen.getByLabelText('Height').value).toBe('1280');
  });

  it.each(['flux3', 'moss-swift'])('shows aligned custom dimension bounds for %s', (runner) => {
    const model = { id: runner, name: runner, runner };
    render(<ImageGenControls {...baseProps({ models: [model], modelId: model.id, width: 705, height: 1280 })} />);
    for (const label of ['Width', 'Height']) {
      const input = screen.getByLabelText(label);
      expect(input).toHaveAttribute('min', '256');
      expect(input).toHaveAttribute('max', '1024');
      expect(input).toHaveAttribute('step', '16');
    }
    expect(screen.getByText('Each edge must be 256–1024px, in multiples of 16.')).toBeVisible();
  });

  it('emits the new width while preserving height', () => {
    const onResolutionChange = vi.fn();
    render(<ImageGenControls {...baseProps({ width: 704, height: 1280, onResolutionChange })} />);
    fireEvent.change(screen.getByLabelText('Width'), { target: { value: '832' } });
    expect(onResolutionChange).toHaveBeenLastCalledWith(832, 1280);
  });

  it('clamps a below-minimum edge up to 64 on blur', () => {
    const onResolutionChange = vi.fn();
    render(<ImageGenControls {...baseProps({ width: 10, height: 1280, onResolutionChange })} />);
    fireEvent.blur(screen.getByLabelText('Width'));
    expect(onResolutionChange).toHaveBeenLastCalledWith(64, 1280);
  });

  it('warns when the total pixel count exceeds the cap', () => {
    render(<ImageGenControls {...baseProps({ width: 3840, height: 3840 })} />);
    expect(screen.getByText(/exceeds the .* px cap/i)).toBeTruthy();
  });

  // Regression: an auto-engaged (non-preset) size must stay in custom mode when a
  // field is cleared to a transient 0 mid-edit — otherwise the inputs unmount
  // mid-keystroke and the blur-snap never fires. Uses a stateful harness so the
  // cleared value actually re-renders the component.
  it('keeps the custom inputs mounted when a dimension is cleared mid-edit', () => {
    function Harness() {
      const [dims, setDims] = useState({ width: 704, height: 1280 });
      return (
        <ImageGenControls
          {...baseProps({
            width: dims.width,
            height: dims.height,
            onResolutionChange: (w, h) => setDims({ width: w, height: h }),
          })}
        />
      );
    }
    render(<Harness />);
    // Auto-engaged (704×1280 matches no preset) → inputs visible.
    expect(screen.getByLabelText('Height')).toBeTruthy();
    // Clear Height → emits 0 → re-render with height=0.
    fireEvent.change(screen.getByLabelText('Height'), { target: { value: '' } });
    // Sticky latch keeps both inputs mounted despite height=0.
    expect(screen.getByLabelText('Width')).toBeTruthy();
    expect(screen.getByLabelText('Height')).toBeTruthy();
  });
});

// The per-render cloud-CLI model picker. Gated on BOTH a non-empty catalog and
// an `onCloudModelChange` handler — rendering a select whose value the host
// would silently drop is worse than not offering the knob at all.
describe('ImageGenControls — per-render cloud model override', () => {
  const agyProps = (overrides = {}) => baseProps({
    mode: IMAGE_GEN_MODE.AGY,
    cloudModels: ['gemini-3.6-flash-high', 'gemini-3.1-pro-high'],
    cloudModelLabel: 'Agent model',
    onCloudModelChange: vi.fn(),
    ...overrides,
  });

  it('hides the picker when the probe returned no models', () => {
    render(<ImageGenControls {...agyProps({ cloudModels: [] })} />);
    expect(screen.queryByLabelText('Agent model')).toBeNull();
  });

  it('hides the picker when the host wired no change handler', () => {
    render(<ImageGenControls {...agyProps({ onCloudModelChange: undefined })} />);
    expect(screen.queryByLabelText('Agent model')).toBeNull();
  });

  it('lists every probed model plus a blank "Settings default" option', () => {
    render(<ImageGenControls {...agyProps({ cloudModelDefaultLabel: 'gemini-3.5-flash-high' })} />);
    const select = screen.getByLabelText('Agent model');
    expect([...select.options].map((o) => o.value))
      .toEqual(['', 'gemini-3.6-flash-high', 'gemini-3.1-pro-high']);
    // Naming what blank resolves to is the point — "Settings default" alone
    // leaves the user guessing which model a blank select actually runs.
    expect(select.options[0].textContent).toBe('Settings default (gemini-3.5-flash-high)');
  });

  it('emits the picked id, and emits blank when cleared back to the default', () => {
    const onCloudModelChange = vi.fn();
    render(<ImageGenControls {...agyProps({ cloudModel: '', onCloudModelChange })} />);
    const select = screen.getByLabelText('Agent model');
    fireEvent.change(select, { target: { value: 'gemini-3.1-pro-high' } });
    expect(onCloudModelChange).toHaveBeenLastCalledWith('gemini-3.1-pro-high');
    fireEvent.change(select, { target: { value: '' } });
    expect(onCloudModelChange).toHaveBeenLastCalledWith('');
  });

  it('hides the local-only model/steps/seed knobs on a cloud backend', () => {
    render(<ImageGenControls {...agyProps()} />);
    expect(screen.getByLabelText('Agent model')).toBeTruthy();
    expect(screen.queryByLabelText('Model')).toBeNull();
  });
});
