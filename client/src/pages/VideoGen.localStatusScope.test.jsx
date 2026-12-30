import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import {
  loadVideoGenPage,
  renderVideoGenPage,
  resetVideoGenMockState,
  state,
  videoGenModel,
  videoGenModelContext,
  videoGenStatus,
} from '../test/videoGenPageMocks.jsx';

const MODEL = videoGenModel('local-model');

const DISCONNECTED_STATUS = (overrides = {}) => videoGenStatus([MODEL], {
  connected: false,
  pythonPath: '',
  pythonVersion: '3.12.0',
  runtime: { host: { chip: 'Apple M4', os: 'macOS' }, runtimes: {} },
  ...overrides,
});

const PEER = {
  id: 'peer-example',
  name: 'Example GPU',
  status: 'online',
  enabled: true,
  mediaProvider: { enabled: true, videoModels: [{ engine: 'local', modelId: 'peer-wan' }] },
  mediaProviderStatus: {
    state: 'ready',
    checkedAt: new Date().toISOString(),
    freshUntil: new Date(Date.now() + 60_000).toISOString(),
    snapshot: {
      queue: { accepting: true, running: 0, queued: 0, totalActive: 0, maxQueuedJobs: 4 },
      capabilities: [{
        kind: 'video', engine: 'local', engineName: 'Local video', modelId: 'peer-wan',
        modelName: 'Wan 2.2 T2V', ready: true, unavailableReason: null,
        runtimeReady: true, platformSupported: true, cudaRequired: false, cudaState: 'available',
      }],
    },
  },
};

vi.mock('../services/apiRunwayCreative.js', async (importOriginal) => ({
  ...await importOriginal(),
  runwayCreativeStatus: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../services/apiRunwayCatalog.js', async (importOriginal) => ({
  ...await importOriginal(),
  loadRunwayCatalog: vi.fn().mockResolvedValue(undefined),
}));

await loadVideoGenPage();

/**
 * Controlled POST SSE fetch stream fixture for exercising LocalSetupPanel's
 * real useInstallStream lifecycle across backend and peer switches.
 */
function createControllableInstallStream() {
  const encoder = new TextEncoder();
  const queue = [];
  let waitingResolve = null;
  let closed = false;
  let capturedSignal = null;
  let capturedUrl = null;
  const cancel = vi.fn(async () => { closed = true; });

  const pushFrame = async (frame) => {
    const chunk = { done: false, value: encoder.encode(`data: ${JSON.stringify(frame)}\n\n`) };
    await act(async () => {
      if (waitingResolve) {
        const resolve = waitingResolve;
        waitingResolve = null;
        resolve(chunk);
      } else {
        queue.push(chunk);
      }
    });
  };

  const endStream = async () => {
    closed = true;
    await act(async () => {
      if (waitingResolve) {
        const resolve = waitingResolve;
        waitingResolve = null;
        resolve({ done: true });
      }
    });
  };

  const fetchMock = vi.fn(async (url, init = {}) => {
    capturedUrl = url;
    capturedSignal = init.signal ?? null;
    if (capturedSignal) {
      capturedSignal.addEventListener('abort', () => {
        closed = true;
        if (waitingResolve) {
          const resolve = waitingResolve;
          waitingResolve = null;
          resolve({ done: true });
        }
      });
    }
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: () => {
            if (queue.length > 0) return Promise.resolve(queue.shift());
            if (closed) return Promise.resolve({ done: true });
            return new Promise((resolve) => { waitingResolve = resolve; });
          },
          cancel,
        }),
      },
    };
  });

  return {
    fetchMock,
    pushFrame,
    endStream,
    cancel,
    get signal() { return capturedSignal; },
    get url() { return capturedUrl; },
  };
}

describe('VideoGen local Python status scoping', () => {
  beforeEach(() => {
    localStorage.clear();
    resetVideoGenMockState();
    state.renderLocalSetupPanel = true;
    state.getVideoGenModelContext.mockResolvedValue(videoGenModelContext([MODEL], {
      geminiEnabled: true,
      runwayEnabled: false,
    }));
    state.getVideoGenStatus.mockResolvedValue(DISCONNECTED_STATUS({
      geminiEnabled: true,
      runwayEnabled: false,
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not mount LocalSetupPanel or probe setup on initial /media/video?backend=runway without Dev API key', async () => {
    state.getVideoGenStatus.mockResolvedValue(DISCONNECTED_STATUS({
      pythonPath: '/opt/example/python3',
      missingPackages: ['torch'],
      geminiEnabled: true,
      runwayEnabled: false,
    }));

    await renderVideoGenPage('/media/video?backend=runway');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Runway', pressed: true })).toBeInTheDocument());
    // Wait past LocalSetupPanel's 400ms check debounce to confirm it never mounted or probed.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });

    expect(state.checkImageGenSetup).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Episode/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Settings/i })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Local runtime status' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Local Python not configured/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Diagnostics')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refresh status' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Set up Local Python|Install missing Python packages/ })).not.toBeInTheDocument();
  });

  it('renders local Python status and setup panel below the backend switcher when Local is selected', async () => {
    await renderVideoGenPage('/media/video?backend=runway');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Runway', pressed: true })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Local' }));

    const switcher = screen.getByRole('group', { name: 'Video generation backend' });
    const localStatus = await screen.findByRole('group', { name: 'Local runtime status' });
    const setupHeading = screen.getByRole('heading', { name: 'Set up Local Python' });

    expect(screen.getByRole('alert')).toHaveTextContent('Local Python not configured');
    expect(screen.getByText('Diagnostics')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh status' })).toBeInTheDocument();
    expect(switcher.compareDocumentPosition(localStatus) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(switcher.compareDocumentPosition(setupHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('hides local Python alerts and setup panel when switching to Gemini Omni 1.2 Flash', async () => {
    await renderVideoGenPage('/media/video');
    expect(await screen.findByRole('heading', { name: 'Set up Local Python' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Gemini Omni/i }));

    expect(screen.getByRole('button', { name: /Episode/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Settings/i })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Local runtime status' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refresh status' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Set up Local Python' })).not.toBeInTheDocument();
    expect(screen.getByText(/Local Python not configured/i)).not.toBeVisible();
    expect(screen.getByText('Diagnostics')).not.toBeVisible();
  });

  it('hides local Python alerts and setup panel when a federated remote peer is selected on Local', async () => {
    state.peers = [PEER];
    await renderVideoGenPage('/media/video');
    expect(await screen.findByRole('heading', { name: 'Set up Local Python' })).toBeInTheDocument();

    fireEvent.change(await screen.findByRole('combobox', { name: /generation target/i }), {
      target: { value: 'peer-example' },
    });

    expect(screen.queryByRole('group', { name: 'Local runtime status' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Set up Local Python' })).not.toBeInTheDocument();
    expect(screen.getByText(/Local Python not configured/i)).not.toBeVisible();
  });

  it('keeps an active pip install stream alive and preserves logs when switching to a hosted backend mid-install', async () => {
    const stream = createControllableInstallStream();
    vi.stubGlobal('fetch', stream.fetchMock);
    state.getVideoGenStatus.mockResolvedValue(DISCONNECTED_STATUS({
      pythonPath: '/opt/example/python3',
      missingPackages: ['torch'],
      geminiEnabled: true,
      runwayEnabled: false,
    }));
    state.checkImageGenSetup.mockResolvedValue({
      required: ['torch'],
      installed: [],
      missing: ['torch'],
      missingPip: ['torch'],
    });

    await renderVideoGenPage('/media/video');

    const installBtn = await screen.findByRole('button', { name: /Install 1 missing package/i }, { timeout: 2000 });
    fireEvent.click(installBtn);

    await waitFor(() => expect(stream.fetchMock).toHaveBeenCalledTimes(1));
    expect(stream.url).toContain('/api/image-gen/setup/install');
    expect(stream.signal?.aborted).toBe(false);

    await stream.pushFrame({ type: 'log', message: 'Collecting torch...' });
    expect(await screen.findByText('Collecting torch...')).toBeVisible();

    // Switch to hosted backend mid-install: panel hides visually, stream stays alive.
    fireEvent.click(screen.getByRole('button', { name: /Gemini Omni/i }));
    expect(screen.queryByRole('heading', { name: 'Install missing Python packages' })).not.toBeInTheDocument();
    expect(stream.signal?.aborted).toBe(false);

    // Stream continues receiving log frames while visually hidden.
    await stream.pushFrame({ type: 'log', message: 'Installing collected packages: torch' });
    expect(stream.signal?.aborted).toBe(false);

    // Switch back to Local: install is still active and both log lines are visible.
    fireEvent.click(screen.getByRole('button', { name: 'Local' }));
    expect(await screen.findByRole('heading', { name: 'Install missing Python packages' })).toBeVisible();
    expect(screen.getByRole('button', { name: /Installing/i })).toBeDisabled();
    expect(screen.getByText('Collecting torch...')).toBeVisible();
    expect(screen.getByText('Installing collected packages: torch')).toBeVisible();

    // Finish cleanly so no pending reader promises leak across tests.
    await stream.pushFrame({ type: 'complete', message: 'Installed torch' });
    await stream.endStream();
    await waitFor(() => expect(screen.getByText('Installed torch')).toBeVisible());
  });

  it('keeps an active pip install stream alive and preserves logs when switching to a remote peer mid-install', async () => {
    const stream = createControllableInstallStream();
    vi.stubGlobal('fetch', stream.fetchMock);
    state.peers = [PEER];
    state.getVideoGenStatus.mockResolvedValue(DISCONNECTED_STATUS({
      pythonPath: '/opt/example/python3',
      missingPackages: ['torch'],
      geminiEnabled: true,
      runwayEnabled: false,
    }));
    state.checkImageGenSetup.mockResolvedValue({
      required: ['torch'],
      installed: [],
      missing: ['torch'],
      missingPip: ['torch'],
    });

    await renderVideoGenPage('/media/video');

    const installBtn = await screen.findByRole('button', { name: /Install 1 missing package/i }, { timeout: 2000 });
    fireEvent.click(installBtn);

    await waitFor(() => expect(stream.fetchMock).toHaveBeenCalledTimes(1));
    await stream.pushFrame({ type: 'log', message: 'Downloading torch wheel...' });
    expect(await screen.findByText('Downloading torch wheel...')).toBeVisible();

    // Switch to federated remote peer mid-install: panel hides visually, stream stays alive.
    const targetSelect = await screen.findByRole('combobox', { name: /generation target/i });
    fireEvent.change(targetSelect, { target: { value: 'peer-example' } });
    expect(screen.queryByRole('heading', { name: 'Install missing Python packages' })).not.toBeInTheDocument();
    expect(stream.signal?.aborted).toBe(false);

    // Stream keeps receiving frames while remote peer is selected.
    await stream.pushFrame({ type: 'log', message: 'Successfully installed torch' });
    expect(stream.signal?.aborted).toBe(false);

    // Switch back to Local ("This machine"): logs and stream state are intact.
    fireEvent.change(targetSelect, { target: { value: 'local' } });
    expect(await screen.findByRole('heading', { name: 'Install missing Python packages' })).toBeVisible();
    expect(screen.getByText('Downloading torch wheel...')).toBeVisible();
    expect(screen.getByText('Successfully installed torch')).toBeVisible();

    await stream.pushFrame({ type: 'complete', message: 'All packages ready' });
    await stream.endStream();
    await waitFor(() => expect(screen.getByText('All packages ready')).toBeVisible());
  });
});
