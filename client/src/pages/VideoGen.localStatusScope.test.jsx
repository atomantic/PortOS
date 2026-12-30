import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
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
vi.mock('../components/settings/LocalSetupPanel', () => ({
  default: () => <div data-testid="local-setup-panel">Local setup panel</div>,
}));

await loadVideoGenPage();

describe('VideoGen local Python status scoping', () => {
  beforeEach(() => {
    localStorage.clear();
    resetVideoGenMockState();
    state.getVideoGenModelContext.mockResolvedValue(videoGenModelContext([MODEL], {
      geminiEnabled: true,
      runwayEnabled: false,
    }));
    state.getVideoGenStatus.mockResolvedValue(DISCONNECTED_STATUS({
      geminiEnabled: true,
      runwayEnabled: false,
    }));
  });

  it('hides local Python alert, diagnostics, refresh, and setup panel on /media/video?backend=runway without Dev API key', async () => {
    await renderVideoGenPage('/media/video?backend=runway');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Runway', pressed: true })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Episode/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Settings/i })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Local runtime status' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Local Python not configured/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Diagnostics')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refresh status' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Set up Local Python' })).not.toBeInTheDocument();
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
    expect(screen.queryByText(/Local Python not configured/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Diagnostics')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refresh status' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Set up Local Python' })).not.toBeInTheDocument();
  });

  it('hides local Python alerts and setup panel when a federated remote peer is selected on Local', async () => {
    state.peers = [PEER];
    await renderVideoGenPage('/media/video');
    expect(await screen.findByRole('heading', { name: 'Set up Local Python' })).toBeInTheDocument();

    fireEvent.change(await screen.findByRole('combobox', { name: /generation target/i }), {
      target: { value: 'peer-example' },
    });

    expect(screen.queryByRole('group', { name: 'Local runtime status' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Local Python not configured/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Set up Local Python' })).not.toBeInTheDocument();
  });
});
