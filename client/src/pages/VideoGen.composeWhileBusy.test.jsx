import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { findEnabledByRole } from '../test/enabledBarrier.js';
import { lastEventSource } from '../test/mockEventSource';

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

  it('lets a queued LTX render keep its conditioner, decoder and display choices while editing and queuing the next draft', async () => {
    const ltx = videoGenModel('ltx25-example', {
      runtime: 'ltx25',
      name: 'LTX 2.5 example',
      sleepsDisplayDuringRender: true,
      supportedModes: ['text', 'image'],
      textEncoderOptions: [
        { id: 'stock', label: 'Stock', builtIn: true },
        { id: 'alternate', label: 'Alternate', builtIn: false, repo: 'example-org/alternate', sizeBytes: 100 },
      ],
    });
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus([ltx], { displaySleepOnRender: false }));
    state.getVideoGenModelContext.mockResolvedValue(videoGenModelContext([ltx]));
    state.modelStatuses = { [ltx.id]: { cached: true, sizeBytes: 100 } };
    state.modelDownloadExtra = { textEncoder: { cached: true } };
    state.getModelStatus = (id) => ({ id, cached: true, sizeBytes: 100 });
    state.generateVideo.mockResolvedValueOnce({ jobId: 'first-job' }).mockResolvedValueOnce({ jobId: 'second-job', position: 2 });

    await renderVideoGenPage();
    const prompt = await screen.findByLabelText('Prompt');
    fireEvent.change(prompt, { target: { value: 'First paper boat' } });
    const encoder = await screen.findByLabelText('Text encoder');
    const decoder = screen.getByLabelText('Video decoder');
    fireEvent.click(screen.getByText('Options').closest('summary'));
    const sleep = await screen.findByLabelText(/Sleep display during this render/i);
    fireEvent.click(await findEnabledByRole('button', { name: /^Generate$/ }));
    await waitFor(() => expect(lastEventSource()?.url).toContain('first-job'));
    expect(encoder).toBeEnabled();
    expect(decoder).toBeEnabled();
    expect(sleep).toBeEnabled();
    expect(state.generateVideo.mock.calls[0][0]).toMatchObject({
      prompt: 'First paper boat', displaySleep: 'false',
    });

    fireEvent.change(encoder, { target: { value: 'alternate' } });
    fireEvent.change(decoder, { target: { value: 'diffusion' } });
    fireEvent.click(sleep);
    fireEvent.change(prompt, { target: { value: 'Second paper boat' } });
    expect(screen.getByText(/The next queued render will put your display to sleep/)).toBeInTheDocument();
    await act(async () => { lastEventSource().emit({ type: 'started' }); });
    expect(screen.queryByText(/Your display has been put to sleep/)).toBeNull();
    fireEvent.click(await findEnabledByRole('button', { name: 'Add to queue' }));
    await waitFor(() => expect(state.generateVideo).toHaveBeenCalledTimes(2));
    expect(state.generateVideo.mock.calls[1][0]).toMatchObject({
      prompt: 'Second paper boat', textEncoderId: 'alternate',
      ltxVideoDecoder: 'diffusion', displaySleep: 'true',
    });
    const first = state.generateVideo.mock.calls[0][0];
    expect(first.textEncoderId).toBeUndefined();
    expect(first.ltxVideoDecoder).toBeUndefined();
    expect(first.displaySleep).toBe('false');
    expect(first.prompt).toBe('First paper boat');
    await act(async () => { lastEventSource().emit({ type: 'complete', result: { filename: 'first.mp4' } }); });
    expect(screen.getByLabelText('Text encoder')).toHaveValue('alternate');
    expect(screen.getByLabelText('Video decoder')).toHaveValue('diffusion');
    expect(screen.getByLabelText('Prompt')).toHaveValue('Second paper boat');
  });


  it('keeps the resumed job sleep notice independent of the next draft on reload', async () => {
    const sleepModel = videoGenModel('sleep-model', { sleepsDisplayDuringRender: true });
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus([sleepModel]));
    state.getVideoGenModelContext.mockResolvedValue(videoGenModelContext([sleepModel]));
    state.modelStatuses = { [sleepModel.id]: { cached: true, sizeBytes: 100 } };
    state.activeJob = {
      jobId: 'resumed-job', status: 'running',
      params: { modelId: sleepModel.id, mode: 'text', prompt: 'Original draft', displaySleep: true },
    };
    await renderVideoGenPage();
    await waitFor(() => expect(lastEventSource()?.url).toContain('resumed-job'));
    await screen.findByText(/Your display has been put to sleep/);
    fireEvent.click(screen.getByText('Options').closest('summary'));
    const sleep = await screen.findByLabelText(/Sleep display during this render/i);
    await waitFor(() => expect(sleep).toBeChecked());
    fireEvent.click(sleep);
    expect(sleep).not.toBeChecked();
    // Redrafting cannot make an already-running job change its power mode.
    expect(screen.getByText(/Your display has been put to sleep/)).toBeInTheDocument();
  });

});
