import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation, useNavigate } from '../lib/router/index.js';
import {
  loadVideoGenPage,
  resetVideoGenMockState,
  state,
  videoGenModel,
  videoGenModelContext,
  videoGenStatus,
} from '../test/videoGenPageMocks.jsx';

const runwayApi = vi.hoisted(() => ({
  status: vi.fn(),
  connect: vi.fn(),
  callback: vi.fn(),
  disconnect: vi.fn(),
  models: vi.fn(),
  generate: vi.fn(),
  preview: vi.fn(),
  task: vi.fn(),
  importTask: vi.fn(),
}));

const mediaDetailMock = vi.hoisted(() => ({
  fetchMediaRecord: vi.fn(),
}));

const lazyGate = vi.hoisted(() => ({
  gate: null,
}));

vi.mock('../lib/lazyWithReload', async () => {
  const React = await import('react');
  return {
    lazyWithReload: (loader) => React.lazy(async () => {
      if (lazyGate.gate) await lazyGate.gate;
      return loader();
    }),
  };
});

vi.mock('../services/apiRunwayCreative.js', () => ({
  runwayCreativeStatus: (...args) => runwayApi.status(...args),
  runwayCreativeConnect: (...args) => runwayApi.connect(...args),
  runwayCreativeCallback: (...args) => runwayApi.callback(...args),
  runwayCreativeDisconnect: (...args) => runwayApi.disconnect(...args),
  runwayCreativeModels: (...args) => runwayApi.models(...args),
  runwayCreativeGenerate: (...args) => runwayApi.generate(...args),
  runwayCreativePreview: (...args) => runwayApi.preview(...args),
  runwayCreativeTask: (...args) => runwayApi.task(...args),
  runwayCreativeImport: (...args) => runwayApi.importTask(...args),
}));

vi.mock('../components/media/mediaDetail.js', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchMediaRecord: (...args) => mediaDetailMock.fetchMediaRecord(...args),
}));

vi.mock('../services/apiRunwayCatalog.js', async (importOriginal) => ({
  ...(await importOriginal()),
  loadRunwayCatalog: vi.fn().mockResolvedValue(undefined),
}));

const MODEL = videoGenModel('local-model');
const PRIME = {
  id: 'wan-3.0-prime',
  label: 'WAN 3.0 Prime',
  ratios: ['16:9'],
  durations: [5],
  resolutions: [{ value: '720p', durations: [5, 6] }],
  frames: { end: true, ratios: ['16:9', '9:16'], mimeTypes: ['image/png'] },
  audio: true,
};
const STILL = {
  id: 'gen4_image',
  label: 'Gen-4 Image',
  ratios: ['16:9', '1:1'],
  references: { min: 1, max: 3 },
};
const CLIP_RECORD = {
  id: 'upload-ab12cd34',
  modelId: `runway-creative:${PRIME.id}`,
  prompt: 'Dawn over the platform',
  aspectRatio: '16:9',
  duration: 6,
  resolution: '720p',
  generatedAudio: true,
  sourceImageFile: 'previz.png',
  lastImageFile: 'cast.png',
};
const IMAGE_RECORD = {
  filename: 'upload-ef56ab78.png',
  model: STILL.id,
  modelId: `runway-creative:${STILL.id}`,
  prompt: 'Morning sun over harbor',
  aspectRatio: '1:1',
  referenceImageFilenames: ['previz.png'],
};

const VideoGen = await loadVideoGenPage();

let currentLocation = null;
function RouterProbe() {
  state.navigate = useNavigate();
  currentLocation = useLocation();
  return null;
}

async function renderEmbedded(entry) {
  let view;
  await act(async () => {
    view = render(
      <MemoryRouter initialEntries={[entry]}>
        <RouterProbe />
        <VideoGen />
      </MemoryRouter>,
    );
  });
  return view;
}

describe('VideoGen embedded Runway Creative remix handoff', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/media/video');
    resetVideoGenMockState();
    lazyGate.gate = null;
    currentLocation = null;
    state.getVideoGenModelContext.mockResolvedValue(videoGenModelContext([MODEL]));
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus([MODEL], { runwayEnabled: true }));
    state.listVideoHistory.mockResolvedValue([]);
    for (const fn of Object.values(runwayApi)) fn.mockReset();
    runwayApi.status.mockResolvedValue({ connected: true });
    runwayApi.models.mockResolvedValue({
      catalog: { status: 'ready' },
      models: { video: [PRIME], image: [STILL] },
    });
    mediaDetailMock.fetchMediaRecord.mockReset();
    mediaDetailMock.fetchMediaRecord.mockImplementation(async (kind, ref) => {
      if (kind === 'video' && ref === CLIP_RECORD.id) return CLIP_RECORD;
      if (kind === 'image' && ref === IMAGE_RECORD.filename) return IMAGE_RECORD;
      return null;
    });
  });

  it('gives Creative exclusive ownership of prefixed remix even when VideoGen history finishes before lazy RunwayCreative mounts', async () => {
    let releaseLazy;
    lazyGate.gate = new Promise((resolve) => { releaseLazy = resolve; });

    await renderEmbedded(`/media/video?backend=runway&remix=image:${IMAGE_RECORD.filename}`);

    // VideoGen's history fetch has already settled while RunwayCreative is still suspended.
    // useVideoGenRemixHandoff must not treat `image:...` as a normal VideoGen id,
    // must not call getVideoHistoryItem, must not show an error, and must not strip `remix`.
    await waitFor(() => expect(state.listVideoHistory).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(state.getVideoHistoryItem).not.toHaveBeenCalled();
    expect(screen.queryByText(/no longer in your history/i)).toBeNull();
    expect(screen.queryByText(/Restoring this render's settings/i)).toBeNull();
    expect(currentLocation.search).toContain(`remix=image:${IMAGE_RECORD.filename}`);

    // Now let the lazy RunwayCreative chunk finish loading.
    await act(async () => { releaseLazy(); });

    const creative = await screen.findByRole('region', { name: 'Runway Creative workspace' });
    expect(await within(creative).findByRole('textbox', { name: 'Prompt' })).toHaveValue(IMAGE_RECORD.prompt);
    expect(within(creative).getByRole('combobox', { name: 'Output' })).toHaveValue('image');
    expect(within(creative).getByRole('combobox', { name: 'Model' })).toHaveValue(STILL.id);
    expect(within(creative).getByRole('combobox', { name: 'Aspect ratio' })).toHaveValue('1:1');
    expect(within(creative).getByText('previz.png')).toBeInTheDocument();

    // `remix` is stripped from router state while `backend=runway` stays intact.
    await waitFor(() => expect(currentLocation.search).toBe('?backend=runway'));
    expect(state.getVideoHistoryItem).not.toHaveBeenCalled();
    expect(screen.queryByText(/no longer in your history/i)).toBeNull();
    expect(state.generateVideo).not.toHaveBeenCalled();
    expect(runwayApi.generate).not.toHaveBeenCalled();
  });

  it('handles two successive Creative remix links on the same mounted page and preserves user edits across background refreshes', async () => {
    await renderEmbedded(`/media/video?backend=runway&remix=video:${CLIP_RECORD.id}`);

    const creative = await screen.findByRole('region', { name: 'Runway Creative workspace' });
    const promptBox = await within(creative).findByRole('textbox', { name: 'Prompt' });
    expect(promptBox).toHaveValue(CLIP_RECORD.prompt);
    expect(within(creative).getByRole('combobox', { name: 'Output' })).toHaveValue('video');
    expect(within(creative).getByRole('combobox', { name: 'Duration' })).toHaveValue('6');
    await waitFor(() => expect(currentLocation.search).toBe('?backend=runway'));

    // User edits the prompt, then background refreshes fire (VideoGen completion + storage).
    fireEvent.change(promptBox, { target: { value: 'Edited prompt before refresh' } });
    await act(async () => {
      await state.completionRefresh?.onVideoCompleted?.();
      window.dispatchEvent(new StorageEvent('storage', { key: 'portos-runway-creative-tasks' }));
    });
    expect(within(creative).getByRole('textbox', { name: 'Prompt' })).toHaveValue('Edited prompt before refresh');

    // Second cross-page Creative remix arrives on the SAME mounted VideoGen / RunwayCreative instance.
    await act(async () => {
      state.navigate(`/media/video?backend=runway&remix=image:${IMAGE_RECORD.filename}`);
    });

    await waitFor(() => expect(within(creative).getByRole('textbox', { name: 'Prompt' })).toHaveValue(IMAGE_RECORD.prompt));
    expect(within(creative).getByRole('combobox', { name: 'Output' })).toHaveValue('image');
    expect(within(creative).getByRole('combobox', { name: 'Model' })).toHaveValue(STILL.id);
    expect(within(creative).getByRole('combobox', { name: 'Aspect ratio' })).toHaveValue('1:1');
    await waitFor(() => expect(currentLocation.search).toBe('?backend=runway'));

    // Zero VideoGen history lookups with prefixed ids, zero spurious errors, zero renders submitted.
    expect(state.getVideoHistoryItem).not.toHaveBeenCalled();
    expect(screen.queryByText(/no longer in your history/i)).toBeNull();
    expect(state.generateVideo).not.toHaveBeenCalled();
    expect(runwayApi.generate).not.toHaveBeenCalled();
  });
  it('opens the Creative connection without a Runway Dev API and returns to Local without submitting a render', async () => {
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus([MODEL], { runwayEnabled: false }));
    runwayApi.status.mockResolvedValue({ connected: false });
    await renderEmbedded('/media/video');
    await screen.findByTestId('video-primary-actions');
    fireEvent.click(screen.getByRole('button', { name: 'Runway', exact: true }));
    const creative = await screen.findByRole('region', { name: 'Runway Creative workspace' });
    expect(await within(creative).findByRole('button', { name: 'Connect Runway Creative' })).toBeEnabled();
    expect(screen.queryByTestId('video-primary-actions')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Local', exact: true }));
    expect(await screen.findByTestId('video-primary-actions')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Runway Creative workspace' })).toBeNull();
    expect(runwayApi.generate).not.toHaveBeenCalled();
    expect(state.generateVideo).not.toHaveBeenCalled();
  });
});
