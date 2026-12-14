import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { findEnabledByRole } from '../test/enabledBarrier.js';

import {
  loadVideoGenPage,
  renderVideoGenPage,
  resetVideoGenMockState,
  state,
  videoGenModel,
  videoGenModelContext,
  videoGenStatus,
} from '../test/videoGenPageMocks.jsx';

const MODEL = videoGenModel('h3-one');

await loadVideoGenPage();

describe('VideoGen compose-while-busy', () => {
  beforeEach(() => {
    resetVideoGenMockState();
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus([MODEL]));
    state.getVideoGenModelContext.mockResolvedValue(videoGenModelContext([MODEL]));
    state.modelStatuses = { [MODEL.id]: { id: MODEL.id, repo: MODEL.repo, cached: true, sizeBytes: 100 } };
    state.generateVideo.mockReturnValue(new Promise(() => {}));
    vi.stubGlobal('open', vi.fn());
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    });
  });

  it('toasts one queue failure and allows a retry', async () => {
    const { default: toast } = await import('../components/ui/Toast');
    const { generateVideo } = await vi.importActual('../services/apiImageVideo.js');
    state.generateVideo.mockImplementation(generateVideo);
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: 'Video service unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ jobId: 'retry-job', position: 1 }))
      .mockRejectedValue(new Error('Unexpected extra POST'));
    try {
      vi.mocked(toast.error).mockClear();
      await renderVideoGenPage();
      fireEvent.change(await screen.findByLabelText('Prompt'), { target: { value: 'A paper boat' } });
      const queueButton = screen.getByRole('button', { name: 'Add to queue' });
      await waitFor(() => expect(queueButton).toBeEnabled());
      fireEvent.click(queueButton);

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Video service unavailable'));
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith('/api/video-gen', expect.objectContaining({ method: 'POST' }));
      expect(queueButton).toBeEnabled();

      fireEvent.click(queueButton);
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Queued (position 1)'));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(toast.error).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('starts runtime installation through the non-idempotent POST stream', async () => {
    await renderVideoGenPage();

    expect(screen.getByTestId('runtime-install-modal')).toHaveAttribute('data-stream-method', 'POST');
  });

  it('leaves Enhance with AI usable so the next clip can be queued', async () => {
    await renderVideoGenPage();

    const prompt = await screen.findByLabelText('Prompt');
    fireEvent.change(prompt, { target: { value: 'a fox watches the rain' } });
    await findEnabledByRole('button', { name: /^Generate$/ });

    fireEvent.click(screen.getByRole('button', { name: /^Generate$/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Cancel/i })).toBeInTheDocument());

    expect(screen.getByTestId('prompt-enhancer')).toHaveAttribute('data-disabled', '0');
    expect(screen.getByRole('button', { name: /Add to queue/ })).toBeEnabled();
  });

  it('includes the selected universe style in the submitted video prompt', async () => {
    await renderVideoGenPage();

    fireEvent.click(screen.getByRole('button', { name: 'Use universe style' }));
    fireEvent.change(await screen.findByLabelText('Prompt'), { target: { value: 'a fox watches the rain' } });
    fireEvent.click(screen.getByRole('button', { name: /^Generate$/ }));

    await waitFor(() => expect(state.generateVideo).toHaveBeenCalled());
    expect(state.generateVideo.mock.calls[0][0].prompt).toBe('inky linework. a fox watches the rain');
  });

  it('submits an additional render to the server queue while another render is active', async () => {
    await renderVideoGenPage();

    const prompt = await screen.findByLabelText('Prompt');
    fireEvent.change(prompt, { target: { value: 'a fox watches the rain' } });
    await findEnabledByRole('button', { name: /^Generate$/ });

    fireEvent.click(screen.getByRole('button', { name: /^Generate$/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Cancel/i })).toBeInTheDocument());

    const queueButton = screen.getByRole('button', { name: /Add to queue/ });
    act(() => {
      fireEvent.click(queueButton);
      fireEvent.click(queueButton);
      fireEvent.submit(queueButton.form);
    });
    expect(queueButton).toBeDisabled();
    expect(state.generateVideo).toHaveBeenCalledTimes(2);
    expect(state.generateVideo.mock.calls[1][0]).toMatchObject({
      mode: 'text',
      prompt: 'a fox watches the rain',
    });
  });
});
