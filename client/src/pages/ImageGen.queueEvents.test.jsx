import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';
import { loadImageGenPage, renderImageGenPage, resetImageGenMockState, state } from '../test/imageGenPageMocks.jsx';
import socket from '../services/socket';

const emit = (event) => act(async () => { socket.emit(event, {}); });
await loadImageGenPage();

describe('Image Gen queue events', () => {
  beforeEach(() => {
    resetImageGenMockState();
    window.matchMedia = vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('applies enqueue acknowledgements without double-counting an earlier queue event', async () => {
    await renderImageGenPage();
    fireEvent.click(screen.getByRole('button', { name: /^generate$/i }));
    await act(async () => {});
    expect(screen.getByRole('button', { name: /^queue$/i })).toBeInTheDocument();
    let acknowledge;
    state.generateImage.mockReturnValueOnce(new Promise((resolve) => { acknowledge = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: /^queue$/i }));
    state.listQueueMediaJobs.mockResolvedValue([
      { id: 'job-1', status: 'running' }, { id: 'job-2', status: 'queued' },
    ]);
    await emit('media-jobs:changed');
    expect(screen.getByText('+1 queued')).toBeInTheDocument();
    await act(async () => { acknowledge({ jobId: 'job-2', status: 'queued' }); });
    expect(screen.getByText('+1 queued')).toBeInTheDocument();
    expect(screen.queryByText('+2 queued')).not.toBeInTheDocument();

    // A subsequent acknowledgement must also update immediately without an event.
    state.generateImage.mockResolvedValueOnce({ jobId: 'job-3', status: 'queued' });
    fireEvent.click(screen.getByRole('button', { name: /^queue$/i }));
    await act(async () => {});
    expect(screen.getByText('+2 queued')).toBeInTheDocument();
  });

  it('reads only the active queue, never the full image archive list', async () => {
    state.listQueueMediaJobs.mockResolvedValue([{ id: 'image-job', status: 'running' }]);
    await renderImageGenPage();
    expect(state.listQueueMediaJobs).toHaveBeenCalledWith({ kind: 'image' });
    await emit('media-jobs:changed');
    await emit('connect');
    expect(state.listMediaJobs).not.toHaveBeenCalled();
  });

  it('counts two waiting jobs behind this page\'s running render', async () => {
    let acknowledge;
    state.generateImage.mockReturnValueOnce(new Promise((resolve) => { acknowledge = resolve; }));
    await renderImageGenPage();
    fireEvent.click(screen.getByRole('button', { name: /^generate$/i }));
    await act(async () => {});
    state.listQueueMediaJobs.mockResolvedValue([
      { id: 'job-1', status: 'running' }, { id: 'job-2', status: 'queued' }, { id: 'job-3', status: 'queued' },
    ]);
    await emit('media-jobs:changed');
    expect(screen.getByText('+2 queued')).toBeInTheDocument();
    await act(async () => { acknowledge({ jobId: 'job-1', status: 'running' }); });
  });

  it('refreshes recent images on reconnect when a job finished while offline', async () => {
    state.listQueueMediaJobs.mockResolvedValue([{ id: 'offline-job', status: 'running' }]);
    await renderImageGenPage();
    const galleryReads = state.listImageGalleryPage.mock.calls.length;
    // The page missed the terminal event: the next queue answer no longer lists the job.
    state.listQueueMediaJobs.mockResolvedValue([]);
    await emit('connect');
    expect(state.listImageGalleryPage.mock.calls.length).toBeGreaterThan(galleryReads);
    expect(screen.queryByText('+1 queued')).not.toBeInTheDocument();
  });

  it('keeps the last queue state and does not refresh recent images when a queue read fails', async () => {
    state.listQueueMediaJobs.mockResolvedValue([
      { id: 'job-1', status: 'running' }, { id: 'job-2', status: 'queued' },
    ]);
    await renderImageGenPage();
    expect(screen.getByText('+2 queued')).toBeInTheDocument();
    const galleryReads = state.listImageGalleryPage.mock.calls.length;
    state.listQueueMediaJobs.mockRejectedValue(new Error('network down'));
    await emit('media-jobs:changed');
    expect(screen.getByText('+2 queued')).toBeInTheDocument();
    expect(state.listImageGalleryPage.mock.calls.length).toBe(galleryReads);
  });

  it('updates queue counts from events and reconciles once on reconnect and tab show without polling', async () => {
    await renderImageGenPage();
    expect(state.listQueueMediaJobs).toHaveBeenCalledTimes(1);
    state.listQueueMediaJobs.mockResolvedValue([{ id: 'image-job', status: 'queued' }]);
    await emit('media-jobs:changed');
    expect(screen.getByText('+1 queued')).toBeInTheDocument();
    vi.useFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(state.listQueueMediaJobs).toHaveBeenCalledTimes(2);
    state.listQueueMediaJobs.mockResolvedValue([]);
    const galleryReads = state.listImageGalleryPage.mock.calls.length;
    await emit('connect');
    expect(state.listQueueMediaJobs).toHaveBeenCalledTimes(3);
    expect(state.listImageGalleryPage.mock.calls.length).toBeGreaterThan(galleryReads);
    expect(screen.queryByText('+1 queued')).not.toBeInTheDocument();

    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    state.listQueueMediaJobs.mockResolvedValue([{ id: 'new-image-job', status: 'running' }]);
    await emit('media-jobs:changed');
    expect(state.listQueueMediaJobs).toHaveBeenCalledTimes(3);
    visibility.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(state.listQueueMediaJobs).toHaveBeenCalledTimes(4);
    expect(screen.getByText('+1 queued')).toBeInTheDocument();
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(state.listQueueMediaJobs).toHaveBeenCalledTimes(4);
  });
});
