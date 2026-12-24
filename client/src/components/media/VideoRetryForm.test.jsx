import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import VideoRetryForm from './VideoRetryForm';
import { VIDEO_GEN_MODE, CLOUD_VIDEO_GEN_MODES } from '../../../../server/lib/generationModes.js';

const api = vi.hoisted(() => ({
  getVideoGenModelContext: vi.fn(),
  listLorasFull: vi.fn(),
}));
const preview = vi.hoisted(() => ({ value: { preview: null, error: null } }));

vi.mock('../../services/apiImageVideo.js', () => api);
vi.mock('../../services/apiMediaJobs', () => ({ previewMediaJobRetry: vi.fn() }));
vi.mock('../../hooks/useModelInputPreview', () => ({ useModelInputPreview: () => preview.value }));

const MODELS = [
  { id: 'example-ltx25', name: 'Example LTX 2.5', runtime: 'ltx25', defaultFrames: 121 },
  { id: 'example-pinned', name: 'Example Pinned', runtime: 'mlx_video', defaultFrames: 97 },
  { id: 'example-fixed', name: 'Example Fixed', runtime: 'minimax_h3', defaultFrames: 124, frameOptions: [107, 124], fpsOptions: [24] },
];

const localJob = (params = {}) => ({
  id: 'job-1',
  params: { mode: VIDEO_GEN_MODE.LOCAL, modelId: 'example-ltx25', prompt: 'a cat', negativePrompt: 'blurry', ...params },
});

const setup = (job, handlers = {}) => {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  render(<VideoRetryForm job={job} retrying={false} onSubmit={onSubmit} onCancel={onCancel} {...handlers} />);
  return { onSubmit, onCancel };
};

const submit = () => fireEvent.click(screen.getByRole('button', { name: /Retry with changes/ }));

describe('VideoRetryForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    preview.value = { preview: null, error: null };
    api.getVideoGenModelContext.mockResolvedValue({ models: MODELS });
    api.listLorasFull.mockResolvedValue([]);
  });

  it('submits only the edited fields for a local job once the catalog loads', async () => {
    const { onSubmit } = setup(localJob());
    await screen.findByRole('combobox', { name: 'Model' });
    expect(api.getVideoGenModelContext).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'a dog' } });
    submit();

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toEqual({ prompt: 'a dog' });
  });

  it('submits null overrides when nothing was edited', async () => {
    const { onSubmit } = setup(localJob());
    await screen.findByRole('combobox', { name: 'Model' });
    submit();
    expect(onSubmit).toHaveBeenCalledWith(null);
  });

  it('submits a model switch as a modelId override', async () => {
    const { onSubmit } = setup(localJob());
    const select = await screen.findByRole('combobox', { name: 'Model' });
    fireEvent.change(select, { target: { value: 'example-pinned' } });
    submit();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ modelId: 'example-pinned' });
  });

  it('takes the nearest length of a model with fixed ones, for a switch and for a job that asked it for another', async () => {
    const { onSubmit } = setup(localJob({ numFrames: 97, fps: 24 }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Model' }), { target: { value: 'example-fixed' } });
    submit();
    expect(onSubmit.mock.lastCall[0]).toMatchObject({ modelId: 'example-fixed', numFrames: 107 });
    cleanup();

    const refused = setup(localJob({ modelId: 'example-fixed', numFrames: 97, fps: 30 }));
    await screen.findByRole('combobox', { name: 'Model' });
    // The list renders first, and an effect then fits the draft to the model.
    await screen.findByRole('option', { name: /^107 .* @ 24fps/ });
    submit();
    expect(refused.onSubmit).toHaveBeenCalledWith({ numFrames: 107, fps: 24 });
  });

  it('reconciles a recorded Inspire reference mode onto a model whose runtime cannot honor it', async () => {
    const { onSubmit } = setup(localJob({ modelId: 'example-pinned', i2vReferenceMode: 'inspire' }));
    await screen.findByRole('combobox', { name: 'Model' });
    // The reconcile effect runs after the async catalog resolves and resets the
    // stranded mode; a null override clears the persisted value on the retry.
    await waitFor(() => {
      onSubmit.mockClear();
      submit();
      expect(onSubmit.mock.calls[0][0]).toEqual({ i2vReferenceMode: null });
    });
  });

  it('keeps a recorded Inspire reference mode on a model that supports it', async () => {
    const { onSubmit } = setup(localJob({ i2vReferenceMode: 'inspire' }));
    await screen.findByRole('combobox', { name: 'Model' });
    submit();
    expect(onSubmit).toHaveBeenCalledWith(null);
  });

  it('shows a load error and a plain model field when the catalog fails', async () => {
    api.getVideoGenModelContext.mockRejectedValue(new Error('catalog down'));
    setup(localJob());
    expect(await screen.findByText(/video models/i)).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
  });

  it('hosted jobs skip the local catalog and offer no model or advanced controls', () => {
    const hosted = CLOUD_VIDEO_GEN_MODES.find((mode) => mode !== VIDEO_GEN_MODE.REACTOR);
    const { onSubmit } = setup(localJob({ mode: hosted }));
    expect(api.getVideoGenModelContext).not.toHaveBeenCalled();
    expect(api.listLorasFull).not.toHaveBeenCalled();
    expect(screen.queryByText('Model')).toBeNull();

    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'hosted edit' } });
    submit();
    expect(onSubmit.mock.calls[0][0]).toEqual({ prompt: 'hosted edit' });
  });

  it('Reactor replaces the negative prompt field with an explanation and never submits one', () => {
    const { onSubmit } = setup(localJob({ mode: VIDEO_GEN_MODE.REACTOR }));
    expect(screen.queryByLabelText('Negative Prompt')).toBeNull();
    expect(screen.getByText(/Reactor does not support a negative prompt/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'reactor edit' } });
    submit();
    const payload = onSubmit.mock.calls[0][0];
    expect(payload).toEqual({ prompt: 'reactor edit' });
  });

  it('refuses to submit a blank prompt edit', async () => {
    const { onSubmit } = setup(localJob());
    await screen.findByRole('combobox', { name: 'Model' });
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: '   ' } });
    submit();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('disables submit while the server preview refuses the retry', async () => {
    preview.value = { preview: null, error: 'Prompt too long' };
    const { onSubmit } = setup(localJob());
    await screen.findByRole('combobox', { name: 'Model' });
    const button = screen.getByRole('button', { name: /Retry with changes/ });
    expect(button.disabled).toBe(true);
    fireEvent.submit(button.closest('form'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('Cancel calls onCancel without submitting', async () => {
    const { onSubmit, onCancel } = setup(localJob());
    await screen.findByRole('combobox', { name: 'Model' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
