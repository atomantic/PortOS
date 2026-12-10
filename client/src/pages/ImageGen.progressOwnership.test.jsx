import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { loadImageGenPage, renderImageGenPage, resetImageGenMockState, state } from '../test/imageGenPageMocks.jsx';
import { lastEventSource } from '../test/mockEventSource';
import { cancelImageGen, getActiveImageJob } from '../services/apiImageVideo.js';
import socket from '../services/socket';

await loadImageGenPage();

const renderId = 'submitted-job';
const otherId = 'other-job';
const prompt = 'A lighthouse at dusk';
const path = '/data/images/requested.png';
const frame = 'ZnJhbWU=';
const emit = (event, data) => act(async () => { socket.emit(`image-gen:${event}`, data); });
const preview = () => screen.queryByRole('img', { name: 'Diffusing...' });
const progress = () => screen.queryByRole('progressbar', { name: 'Image generation progress' });
const startExternal = async () => {
  state.settings = { imageGen: { mode: 'external' } };
  state.getImageGenStatus.mockResolvedValue({ connected: true, mode: 'external' });
  await renderImageGenPage();
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: prompt } });
  const generate = screen.getByRole('button', { name: /^Generate$/ });
  await waitFor(() => expect(generate).toBeEnabled());
  fireEvent.click(generate);
};

describe('Image Gen live progress ownership', () => {
  beforeEach(resetImageGenMockState);

  it('shows correlated external progress without offering to cancel an unrelated queued job', async () => {
    cancelImageGen.mockClear();
    state.listMediaJobs.mockResolvedValue([{ id: otherId, status: 'queued' }]);
    let respond;
    state.generateImage.mockReturnValueOnce(new Promise(resolve => { respond = resolve; }));
    await startExternal();
    const [{ correlationId }] = state.generateImage.mock.calls[0];
    expect(correlationId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(screen.queryByRole('button', { name: 'Cancel current' })).not.toBeInTheDocument();

    await emit('started', { generationId: otherId, totalSteps: 10 });
    await emit('progress', { generationId: otherId, progress: 0.3, currentImage: 'b3RoZXI=' });
    await emit('failed', { generationId: otherId, error: 'Other render error' });
    expect(preview()).not.toBeInTheDocument();
    expect(progress()).not.toBeInTheDocument();

    await emit('started', { generationId: renderId, correlationId, totalSteps: 20 });
    expect(progress()).not.toBeInTheDocument();
    expect(screen.queryByText(/step 0\/20/)).not.toBeInTheDocument();
    await emit('progress', { generationId: renderId, progress: 0.25, step: 5, currentImage: frame });
    await emit('started', { generationId: otherId, totalSteps: 10 });
    await emit('progress', { generationId: otherId, progress: 0.9, currentImage: 'b3RoZXI=' });
    await emit('completed', { generationId: otherId, path: '/data/images/other.png' });
    expect(preview()).toHaveAttribute('src', `data:image/png;base64,${frame}`);
    expect(progress()).toHaveAttribute('aria-valuenow', '25');
    expect(screen.queryByRole('button', { name: 'Cancel current' })).not.toBeInTheDocument();

    await emit('completed', { generationId: renderId, path });
    await emit('progress', { generationId: renderId, progress: 0.95, currentImage: frame });
    expect(preview()).not.toBeInTheDocument();
    await act(async () => { respond({ generationId: renderId, path, filename: 'requested.png' }); });
    expect(screen.getByRole('img', { name: prompt })).toHaveAttribute('src', path);
    expect(cancelImageGen).not.toHaveBeenCalled();
  });

  it('does not adopt a stale resume snapshot during a new external POST', async () => {
    let resolveActive;
    getActiveImageJob.mockReturnValueOnce(new Promise(resolve => { resolveActive = resolve; }));
    let reject;
    state.generateImage.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    await startExternal();
    await act(async () => { resolveActive({ activeJob: { generationId: otherId, progress: 0.9, currentImage: frame } }); });
    expect(lastEventSource()).toBeUndefined();
    expect(preview()).not.toBeInTheDocument();
    const [{ correlationId }] = state.generateImage.mock.calls[0];
    await emit('started', { generationId: renderId, correlationId, totalSteps: 20 });
    expect(progress()).not.toBeInTheDocument();
    expect(screen.queryByText(/step 0\/20/)).not.toBeInTheDocument();
    await emit('progress', { generationId: renderId, progress: 0.25, currentImage: frame });
    expect(preview()).toBeInTheDocument();
    expect(progress()).toHaveAttribute('aria-valuenow', '25');
    expect(screen.queryByText(/step 0\/20/)).not.toBeInTheDocument();
    await emit('failed', { generationId: renderId, error: 'External render failed' });
    expect(preview()).not.toBeInTheDocument();
    await act(async () => { reject(new Error('External render failed')); });
    expect(screen.getByRole('status')).toHaveTextContent('External render failed');
  });

  it('keeps queued progress on the stream for the acknowledged job', async () => {
    let acknowledge;
    state.generateImage.mockReturnValueOnce(new Promise(resolve => { acknowledge = resolve; }));
    await renderImageGenPage();
    fireEvent.click(screen.getByRole('button', { name: /^Generate$/ }));
    await emit('started', { generationId: otherId, totalSteps: 10 });
    await emit('progress', { generationId: otherId, progress: 0.9, currentImage: 'b3RoZXI=' });
    expect(preview()).not.toBeInTheDocument();

    await act(async () => { acknowledge({ jobId: renderId }); });
    const stream = lastEventSource();
    expect(stream.url).toBe(`/api/image-gen/${renderId}/events`);
    await act(async () => { stream.emit({ type: 'progress', progress: 0.25, step: 5, totalSteps: 20 }); });
    await act(async () => { stream.emit({ type: 'preview', currentImage: frame }); });
    await emit('failed', { generationId: otherId, error: 'Other render error' });
    expect(preview()).toHaveAttribute('src', `data:image/png;base64,${frame}`);
    expect(progress()).toHaveAttribute('aria-valuenow', '25');

    await act(async () => { stream.emit({ type: 'complete', result: { path } }); });
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('href', path);
    expect(preview()).not.toBeInTheDocument();
  });

  it('keeps a resumed preview bound to the known render ID', async () => {
    state.activeJob = { generationId: renderId, progress: 0.25, step: 5, totalSteps: 20, currentImage: frame };
    await renderImageGenPage();
    await waitFor(() => expect(lastEventSource()?.url).toBe(`/api/image-gen/${renderId}/events`));
    await emit('started', { generationId: otherId, totalSteps: 10 });
    await emit('progress', { generationId: otherId, progress: 0.9, currentImage: 'b3RoZXI=' });
    await emit('completed', { generationId: otherId });
    expect(preview()).toHaveAttribute('src', `data:image/png;base64,${frame}`);
    expect(progress()).toHaveAttribute('aria-valuenow', '25');

    await emit('progress', { generationId: renderId, progress: 0.5, step: 10 });
    expect(progress()).toHaveAttribute('aria-valuenow', '50');
    await act(async () => { lastEventSource().emit({ type: 'error', error: 'Render failed' }); });
    expect(preview()).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Generate$/ })).toBeInTheDocument();
  });
});
