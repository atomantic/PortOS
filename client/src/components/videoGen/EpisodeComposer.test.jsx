import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../meatspace/post/RenderPracticeOffer.jsx';
import EpisodeComposer from './EpisodeComposer';
import { MockEventSource, lastEventSource } from '../../test/mockEventSource';
import { awaitEnabled } from '../../test/enabledBarrier.js';

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));

vi.mock('../../services/apiContinuousVideo.js', () => ({
  lintContinuousVideoEpisode: vi.fn(),
  generateContinuousVideoEpisode: vi.fn(),
  continuousVideoEpisodeEventsUrl: (jobId) => `/api/continuous-video/${jobId}/events`,
  getActiveContinuousVideoEpisodes: vi.fn(),
  cancelContinuousVideoEpisode: vi.fn(),
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));
vi.mock('../ui/Toast');

import {
  lintContinuousVideoEpisode,
  generateContinuousVideoEpisode,
  getActiveContinuousVideoEpisodes,
  cancelContinuousVideoEpisode,
} from '../../services/apiContinuousVideo.js';
import toast from '../ui/Toast';

const FAILING_PREVIEW = {
  clips: [{
    cutType: 'fresh', speakers: ['mara'], prompt: 'Mara paces.', references: [{ kind: 'cast', id: 'mara' }],
  }],
  lint: { pass: false, results: [{ index: 0, pass: false, reasons: ['no bible descriptor found for cast/mara'] }] },
};

const PASSING_PREVIEW = {
  clips: [{
    cutType: 'fresh', speakers: ['mara'], prompt: 'gritty noir. a cell. Mara paces.', references: [{ kind: 'cast', id: 'mara' }],
  }],
  lint: { pass: true, results: [{ index: 0, pass: true, reasons: [] }] },
};

async function writeScene() {
  const [textInput] = screen.getAllByPlaceholderText('what happens');
  fireEvent.change(textInput, { target: { value: 'Mara paces the cell.' } });
}

describe('EpisodeComposer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    postMock.getInstanceFeatures.mockResolvedValue({ features: [] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
    MockEventSource.reset();
    vi.stubGlobal('EventSource', MockEventSource);
    getActiveContinuousVideoEpisodes.mockResolvedValue({ activeEpisodes: [], activeEpisode: null });
    cancelContinuousVideoEpisode.mockResolvedValue({ ok: true, status: 'canceling' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders a beat preview with camera-cut and slot-lock info once scenes have content', async () => {
    lintContinuousVideoEpisode.mockResolvedValue(PASSING_PREVIEW);
    render(<EpisodeComposer />);
    await writeScene();
    await waitFor(() => expect(lintContinuousVideoEpisode).toHaveBeenCalled(), { timeout: 2000 });
    expect(await screen.findByText('fresh cut')).toBeTruthy();
    expect(screen.getByText('mara')).toBeTruthy();
    expect(screen.getByText('cast/mara')).toBeTruthy();
  });

  it('shows lint failure reasons for a failing beat and keeps Queue disabled', async () => {
    lintContinuousVideoEpisode.mockResolvedValue(FAILING_PREVIEW);
    render(<EpisodeComposer />);
    await writeScene();
    await waitFor(() => expect(lintContinuousVideoEpisode).toHaveBeenCalled(), { timeout: 2000 });
    expect(await screen.findByText(/no bible descriptor found for cast\/mara/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Queue episode/i })).toBeDisabled();
  });

  it('gates Queue episode on a passing lint, then streams progress and disables the form while queuing', async () => {
    lintContinuousVideoEpisode.mockResolvedValue(PASSING_PREVIEW);
    generateContinuousVideoEpisode.mockResolvedValue({ jobId: 'job-1', generationId: 'job-1', status: 'running' });
    render(<EpisodeComposer />);
    await writeScene();
    await waitFor(() => expect(lintContinuousVideoEpisode).toHaveBeenCalled(), { timeout: 2000 });

    const queueButton = await screen.findByRole('button', { name: /Queue episode/i });
    await awaitEnabled(queueButton);
    fireEvent.click(queueButton);

    await waitFor(() => expect(generateContinuousVideoEpisode).toHaveBeenCalled());
    await waitFor(() => expect(lastEventSource()).toBeTruthy());

    // Streaming — the scene text input is disabled (save-gating: no editing mid-generation).
    await waitFor(() => {
      const [textInput] = screen.getAllByPlaceholderText('what happens');
      expect(textInput.disabled).toBe(true);
    });

    act(() => lastEventSource().emit({ type: 'progress', progress: 0.5, message: 'Rendering clip 1/1' }));
    expect(await screen.findByText('Rendering clip 1/1')).toBeTruthy();

    act(() => lastEventSource().emit({ type: 'complete', result: { jobId: 'job-1' } }));
    expect(await screen.findByText(/Compose another episode/i)).toBeTruthy();
    expect(screen.getByText('Episode generation finished')).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith('Episode generated');
  });

  it('renders an explicit error banner and toasts on an SSE error frame', async () => {
    lintContinuousVideoEpisode.mockResolvedValue(PASSING_PREVIEW);
    generateContinuousVideoEpisode.mockResolvedValue({ jobId: 'job-err', generationId: 'job-err', status: 'running' });
    render(<EpisodeComposer />);
    await writeScene();
    await waitFor(() => expect(lintContinuousVideoEpisode).toHaveBeenCalled(), { timeout: 2000 });

    const queueButton = await screen.findByRole('button', { name: /Queue episode/i });
    await awaitEnabled(queueButton);
    fireEvent.click(queueButton);
    await waitFor(() => expect(lastEventSource()).toBeTruthy());

    act(() => lastEventSource().emit({ type: 'error', error: 'Backend crashed during setup' }));
    expect(await screen.findByText('Backend crashed during setup')).toBeTruthy();
    expect(screen.queryByText('Episode generation finished')).toBeNull();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Backend crashed during setup');
    expect(screen.getByText(/Compose another episode/i)).toBeTruthy();
  });

  it('renders an explicit error state and error toast when the stream closes without a complete frame', async () => {
    lintContinuousVideoEpisode.mockResolvedValue(PASSING_PREVIEW);
    generateContinuousVideoEpisode.mockResolvedValue({ jobId: 'job-404', generationId: 'job-404', status: 'running' });
    render(<EpisodeComposer />);
    await writeScene();
    await waitFor(() => expect(lintContinuousVideoEpisode).toHaveBeenCalled(), { timeout: 2000 });

    const queueButton = await screen.findByRole('button', { name: /Queue episode/i });
    await awaitEnabled(queueButton);
    fireEvent.click(queueButton);
    await waitFor(() => expect(lastEventSource()).toBeTruthy());

    act(() => lastEventSource().fail());
    expect(await screen.findByText('Episode progress stream closed unexpectedly')).toBeTruthy();
    expect(screen.queryByText('Episode generation finished')).toBeNull();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Episode progress stream closed unexpectedly');
    expect(screen.getByText(/Compose another episode/i)).toBeTruthy();
  });

  it('reattaches to an active episode on mount and cancels it cleanly while streaming', async () => {
    getActiveContinuousVideoEpisodes.mockResolvedValueOnce({
      activeEpisodes: [{ jobId: 'job-reattach', backend: 'fal', status: 'running' }],
      activeEpisode: { jobId: 'job-reattach', backend: 'fal', status: 'running' },
    });
    render(<EpisodeComposer />);

    await waitFor(() => expect(lastEventSource()?.url).toBe('/api/continuous-video/job-reattach/events'));
    act(() => lastEventSource().emit({ type: 'progress', progress: 0.5, message: 'Clip 2/2 — continuing' }));
    expect(await screen.findByText('Clip 2/2 — continuing')).toBeTruthy();

    const cancelButton = screen.getByRole('button', { name: /Cancel/i });
    fireEvent.click(cancelButton);
    await waitFor(() => expect(cancelContinuousVideoEpisode).toHaveBeenCalledExactlyOnceWith('job-reattach', { silent: true }));

    act(() => lastEventSource().emit({ type: 'canceled', jobId: 'job-reattach', message: 'Episode canceled' }));
    expect(await screen.findByText('Episode generation canceled')).toBeTruthy();
    expect(screen.queryByText('Episode generation finished')).toBeNull();
    expect(toast.info).toHaveBeenCalledExactlyOnceWith('Episode generation canceled');
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByText(/Compose another episode/i)).toBeTruthy();
  });

  it('applies a FableLoom import that arrives after mount (async loom fetch)', async () => {
    lintContinuousVideoEpisode.mockResolvedValue(PASSING_PREVIEW);
    // VideoGen mounts EpisodeComposer before its getLoom() fetch resolves —
    // initialScenes starts null/undefined and updates on a later render.
    const { rerender } = render(<EpisodeComposer initialScenes={null} />);
    expect(screen.queryByDisplayValue('Imported scene')).toBeNull();

    rerender(<EpisodeComposer initialScenes={[{ sceneId: 's1', location: '', lines: [{ type: 'action', text: 'Imported scene' }] }]} />);
    expect(await screen.findByDisplayValue('Imported scene')).toBeTruthy();
  });

  describe('preview lint lifetimes', () => {
    // Deferred lint settles on demand so the test controls out-of-order arrival.
    function deferLint() {
      const pending = [];
      lintContinuousVideoEpisode.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
      return pending;
    }
    const flush = () => act(async () => { await Promise.resolve(); });

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('drops a pending lint response once the script is cleared', async () => {
      const pending = deferLint();
      render(<EpisodeComposer />);
      const [textInput] = screen.getAllByPlaceholderText('what happens');
      fireEvent.change(textInput, { target: { value: 'Mara paces the cell.' } });
      act(() => { vi.advanceTimersByTime(1000); });
      expect(lintContinuousVideoEpisode).toHaveBeenCalledTimes(1);

      // Clear the only line while that lint is still in flight.
      fireEvent.change(textInput, { target: { value: '' } });
      await act(async () => { pending[0](PASSING_PREVIEW); });
      await flush();

      expect(screen.queryByText('fresh cut')).toBeNull();
      expect(screen.getByRole('button', { name: /Queue episode/i })).toBeDisabled();
    });

    it('lets the newest edit win when an earlier lint resolves last', async () => {
      const pending = deferLint();
      render(<EpisodeComposer />);
      const [textInput] = screen.getAllByPlaceholderText('what happens');
      fireEvent.change(textInput, { target: { value: 'Mara paces the cell.' } });
      act(() => { vi.advanceTimersByTime(1000); });
      fireEvent.change(textInput, { target: { value: 'Mara stops.' } });
      act(() => { vi.advanceTimersByTime(1000); });
      expect(lintContinuousVideoEpisode).toHaveBeenCalledTimes(2);

      await act(async () => { pending[1](FAILING_PREVIEW); });
      await act(async () => { pending[0](PASSING_PREVIEW); });
      await flush();

      expect(screen.getByText(/no bible descriptor found for cast\/mara/)).toBeTruthy();
      expect(screen.getByRole('button', { name: /Queue episode/i })).toBeDisabled();
    });
  });

  it('does not replay episode 1\'s terminal frame when episode 2 is queued', async () => {
    lintContinuousVideoEpisode.mockResolvedValue(PASSING_PREVIEW);
    generateContinuousVideoEpisode
      .mockResolvedValueOnce({ jobId: 'job-a', status: 'running' })
      .mockResolvedValueOnce({ jobId: 'job-b', status: 'running' });
    const onQueued = vi.fn();
    render(<EpisodeComposer onQueued={onQueued} />);
    await writeScene();
    await awaitEnabled(await screen.findByRole('button', { name: /Queue episode/i }));
    fireEvent.click(screen.getByRole('button', { name: /Queue episode/i }));
    await waitFor(() => expect(lastEventSource()).toBeTruthy());
    act(() => lastEventSource().emit({ type: 'complete', result: { jobId: 'job-a' } }));
    fireEvent.click(await screen.findByText(/Compose another episode/i));

    await writeScene();
    await awaitEnabled(await screen.findByRole('button', { name: /Queue episode/i }));
    fireEvent.click(screen.getByRole('button', { name: /Queue episode/i }));
    await waitFor(() => expect(lastEventSource().url).toContain('job-b'));
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(onQueued).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByText('Generating…')).toBeTruthy();
  });

  it('shows an inline error with Retry when the lint preview request fails', async () => {
    lintContinuousVideoEpisode.mockRejectedValueOnce(new Error('lint offline')).mockResolvedValue(PASSING_PREVIEW);
    render(<EpisodeComposer />);
    await writeScene();
    expect(await screen.findByText(/Beat preview failed: lint offline/, {}, { timeout: 2000 })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Beat preview failed/)).toBeNull(), { timeout: 2000 });
    await awaitEnabled(await screen.findByRole('button', { name: /Queue episode/i }));
  });

  it('shows RenderPracticeOffer while streaming an episode and hides it once complete', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    getActiveContinuousVideoEpisodes.mockResolvedValueOnce({
      activeEpisodes: [{ jobId: 'job-offer', backend: 'fal', status: 'running' }],
      activeEpisode: { jobId: 'job-offer', backend: 'fal', status: 'running' },
    });
    render(<EpisodeComposer />);

    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(link).toHaveAttribute('href', '/post/launcher?start=one&from=render');
    await waitFor(() => expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render'));

    act(() => lastEventSource().emit({ type: 'complete', result: { jobId: 'job-offer' } }));
    await screen.findByText('Episode generation finished');
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });
});
