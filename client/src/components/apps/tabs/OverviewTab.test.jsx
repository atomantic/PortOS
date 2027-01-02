import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

vi.mock('../../../services/apiApps', () => ({
  getAppQualityHistory: vi.fn().mockResolvedValue({ points: [] }),
  getAppSpriteBindings: vi.fn(() => Promise.resolve({ bindings: [] })),
  getAppRemovalPreview: vi.fn().mockResolvedValue({ remainingCount: 0, inventoryUnavailable: false }),
  deleteApp: vi.fn(() => Promise.resolve(null)),
  archiveApp: vi.fn(() => Promise.resolve({})),
  unarchiveApp: vi.fn(() => Promise.resolve({})),
  openAppInEditor: vi.fn(() => Promise.resolve({})),
  openAppFolder: vi.fn(() => Promise.resolve({})),
  openAppInXcode: vi.fn(() => Promise.resolve({ success: true })),
  refreshAppConfig: vi.fn(() => Promise.resolve({})),
  setupAppProject: vi.fn(() => Promise.resolve({ success: true, task: { id: 'setup-task-1' } })),
  detectAppIcon: vi.fn(() => Promise.resolve({ detected: false })),
  installXcodeScripts: vi.fn(() => Promise.resolve({})),
}));

vi.mock('../../../hooks/useAppOperation', () => ({
  useAppOperation: vi.fn(() => ({
    steps: [],
    isOperating: false,
    operationType: null,
    error: null,
    completed: false,
    startUpdate: vi.fn(),
    startStandardize: vi.fn(),
  })),
}));

vi.mock('../ActivityLog', () => ({ default: () => null }));
vi.mock('../SlashDoPanel', () => ({ default: () => null }));
vi.mock('../../../hooks/useRunWithPicker.js', () => ({
  default: vi.fn(() => ({
    selectorProps: {
      providers: [],
      selectedProviderId: '',
      selectedModel: '',
      availableModels: [],
      loading: false,
      onProviderChange: vi.fn(),
      onModelChange: vi.fn(),
    },
    pin: { provider: undefined, model: undefined, effort: undefined },
  })),
}));
vi.mock('../../ProviderModelSelector', () => ({
  default: () => <div data-testid="provider-model-selector" />,
}));
vi.mock('../AppAutomationOptimizerCard', () => ({ default: () => null }));
vi.mock('../../ui/Banner', () => ({ default: ({ title, children }) => <div>{title}{children}</div> }));
vi.mock('../../ui/Toast');

import { useAppOperation } from '../../../hooks/useAppOperation';
import { deleteApp, getAppRemovalPreview, getAppSpriteBindings, openAppInXcode as apiOpenAppInXcode, setupAppProject } from '../../../services/apiApps.js';
import toast from '../../ui/Toast';
import OverviewTab from './OverviewTab';

const APP = {
  id: 'app-1',
  name: 'Example App',
  type: 'static',
  repoPath: '/mock/example-app',
};

function renderOverview(app = APP) {
  return render(
    <MemoryRouter>
      <OverviewTab app={app} onRefresh={vi.fn()} />
    </MemoryRouter>,
  );
}

describe('OverviewTab PortOS registration removal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deleteApp.mockResolvedValue(null);
    getAppSpriteBindings.mockResolvedValue({ bindings: [] });
  });

  it('explains that removal keeps the repository, requires confirmation, and restores focus on cancel', async () => {
    const user = userEvent.setup();
    renderOverview({
      ...APP,
      startCommands: ['npm start'],
      pm2Status: { api: { name: 'example-api', status: 'online' } },
    });

    for (const title of ['Repository Path', 'Editor Command', 'Start Commands', 'Background Processes (PM2)', 'PortOS registration']) {
      expect(screen.getByRole('heading', { level: 2, name: title })).toBeTruthy();
    }

    const removeBtn = screen.getByRole('button', { name: 'Remove from PortOS' });
    expect(removeBtn).toBeTruthy();
    expect(screen.getByText(/without deleting its repository from disk/)).toBeTruthy();

    await user.click(removeBtn);

    const confirmGroup = screen.getByRole('group', { name: 'Confirm removal of Example App from PortOS' });
    expect(confirmGroup).toHaveTextContent('Remove Example App from PortOS? Its repository and worktrees will stay on disk.');
    expect(confirmGroup).toHaveFocus();
    expect(deleteApp).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Keep' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove from PortOS' })).toHaveFocus());
  });

  it('removes the association and returns to the app registry after confirmation', async () => {
    const user = userEvent.setup();
    renderOverview();

    await user.click(screen.getByRole('button', { name: 'Remove from PortOS' }));
    await user.click(screen.getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(deleteApp).toHaveBeenCalledWith('app-1', { acknowledgeWorktrees: false, silent: true }));
    expect(toast.success).toHaveBeenCalledWith('Example App removed from PortOS — files kept on disk');
  });

  it('explains when worktree inventory cannot be verified without forcing removal', async () => {
    const user = userEvent.setup();
    getAppRemovalPreview.mockResolvedValueOnce({ remainingCount: 0, inventoryUnavailable: true });
    renderOverview();

    await user.click(screen.getByRole('button', { name: 'Remove from PortOS' }));
    expect(await screen.findByText('PortOS could not verify the full worktree inventory.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Reconcile first in Automation' })).toHaveAttribute('href', '/apps/app-1/automation');
    expect(screen.getByRole('button', { name: 'Remove anyway' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Keep' }));
    expect(deleteApp).not.toHaveBeenCalled();
  });

  it('does not offer removal for the PortOS baseline app', async () => {
    renderOverview({ ...APP, id: 'portos-default', name: 'PortOS' });

    expect(screen.queryByRole('button', { name: 'Remove from PortOS' })).toBeNull();
    await waitFor(() => expect(getAppSpriteBindings).toHaveBeenCalledWith('portos-default'));
  });
});

describe('OverviewTab sprite bindings', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows a load error with Retry when the bindings read fails, then the assets after retry', async () => {
    getAppSpriteBindings.mockRejectedValueOnce(new Error('bindings unavailable'));
    getAppSpriteBindings.mockResolvedValueOnce({ bindings: [{ recordId: 'sprite-1', name: 'Example Sprite', kind: 'character' }] });
    const user = userEvent.setup();
    renderOverview();

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load published sprite assets.*bindings unavailable/i);
    expect(screen.queryByText('Published Sprite Assets')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Example Sprite' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getAppSpriteBindings).toHaveBeenCalledTimes(2);
  });
});

describe('OverviewTab native app actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAppSpriteBindings.mockResolvedValue({ bindings: [] });
    apiOpenAppInXcode.mockResolvedValue({ success: true });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('shows optional starters separately from detected custom screenshot scripts', async () => {
    const user = userEvent.setup();
    const { installXcodeScripts } = await import('../../../services/apiApps');
    renderOverview({
      ...APP, type: 'xcode',
      xcodeScripts: {
        present: [{ name: 'take_screenshots.sh', path: 'scripts/screenshots.sh', description: 'iOS screenshots' }],
        missing: [{ name: 'take_screenshots_macos.sh', description: 'macOS screenshots' }],
      },
    });
    expect(screen.queryByText('Missing management scripts')).toBeNull();
    const summary = screen.getByText('Optional Xcode management scripts');
    expect(summary.closest('details')).not.toHaveAttribute('open');
    await user.click(summary);
    expect(screen.getByText('scripts/screenshots.sh')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Install All' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Install starter take_screenshots_macos.sh' }));
    expect(installXcodeScripts).toHaveBeenCalledWith(APP.id, ['take_screenshots_macos.sh']);
  });

  it('keeps the Xcode action available from the native app detail workspace', async () => {
    const user = userEvent.setup();
    renderOverview({ ...APP, id: 'app-ios', name: 'Example iOS App', type: 'ios-native' });

    await user.click(screen.getByRole('button', { name: 'Open Example iOS App in Xcode' }));

    expect(apiOpenAppInXcode).toHaveBeenCalledWith('app-ios');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Opening Example iOS App in Xcode'));
  });

  it('surfaces a failed Xcode launch through the shared request error boundary', async () => {
    const { openAppInXcode } = await vi.importActual('../../../services/apiApps');
    apiOpenAppInXcode.mockImplementation(openAppInXcode);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: 'No Xcode project found', code: 'XCODE_PROJECT_NOT_FOUND' }),
    }));
    const user = userEvent.setup();
    renderOverview({ ...APP, id: 'app-ios', name: 'Example iOS App', type: 'ios-native' });

    await user.click(screen.getByRole('button', { name: 'Open Example iOS App in Xcode' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No Xcode project found'));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Open Example iOS App in Xcode' }).disabled).toBe(false);
  });
});

describe('OverviewTab launch video card', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage?.clear();
    getAppSpriteBindings.mockResolvedValue({ bindings: [] });
  });

  it('renders the launch video card for standard apps and permits dismissal', async () => {
    const user = userEvent.setup();
    renderOverview({ ...APP, id: 'standard-app', name: 'Standard App' });
    await waitFor(() => expect(getAppSpriteBindings).toHaveBeenCalledWith('standard-app'));

    expect(screen.getByRole('heading', { name: 'Launch videos' })).toBeTruthy();
    const dismissButton = screen.getByRole('button', { name: 'Dismiss launch video card' });
    expect(dismissButton).toBeTruthy();

    await user.click(dismissButton);

    expect(screen.queryByRole('heading', { name: 'Launch videos' })).toBeNull();
    expect(window.localStorage.getItem('portos:launch-video-card-dismissed:standard-app')).toBe('true');
  });

  it('does not render launch video card when previously dismissed', async () => {
    window.localStorage.setItem('portos:launch-video-card-dismissed:standard-app', 'true');
    renderOverview({ ...APP, id: 'standard-app', name: 'Standard App' });
    await waitFor(() => expect(getAppSpriteBindings).toHaveBeenCalledWith('standard-app'));

    expect(screen.queryByRole('heading', { name: 'Launch videos' })).toBeNull();
  });

  it('does not render launch video card for PortOS baseline app', async () => {
    renderOverview({ ...APP, id: 'portos-default', name: 'PortOS' });
    await waitFor(() => expect(getAppSpriteBindings).toHaveBeenCalledWith('portos-default'));

    expect(screen.queryByRole('heading', { name: 'Launch videos' })).toBeNull();
  });

  it('does not render launch video card for Eidoverse Worlds app', async () => {
    renderOverview({ ...APP, id: 'eidoverse-worlds', name: 'Eidoverse Worlds', pm2ProcessNames: ['eidoverse-worlds'] });
    await waitFor(() => expect(getAppSpriteBindings).toHaveBeenCalledWith('eidoverse-worlds'));

    expect(screen.queryByRole('heading', { name: 'Launch videos' })).toBeNull();
  });
});

describe('OverviewTab update refusal recovery', () => {
  const startUpdate = vi.fn();
  const mockOperation = (over) => useAppOperation.mockReturnValue({
    steps: [], isOperating: false, operationType: null, error: null, completed: false,
    startUpdate, startStandardize: vi.fn(), ...over,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getAppSpriteBindings.mockResolvedValue({ bindings: [] });
  });

  it('retries the update with the fork acknowledgement after FORK_SYNC_REQUIRED', async () => {
    const user = userEvent.setup();
    mockOperation({ error: 'Fork is behind', errorCode: 'FORK_SYNC_REQUIRED' });
    renderOverview();
    await user.click(screen.getByRole('button', { name: /Update from fork as-is/ }));
    expect(startUpdate).toHaveBeenCalledWith('app-1', 'Example App', { acknowledgeFork: true });
  });

  it('accumulates acknowledgements across refusals and resets on a fresh Update', async () => {
    const user = userEvent.setup();
    mockOperation({ error: 'Fork is behind', errorCode: 'FORK_SYNC_REQUIRED' });
    const { rerender } = renderOverview();
    await user.click(screen.getByRole('button', { name: /Update from fork as-is/ }));
    mockOperation({ error: 'Active work', errorCode: 'UPDATE_INTERRUPTION_REQUIRED' });
    rerender(<MemoryRouter><OverviewTab app={APP} onRefresh={vi.fn()} /></MemoryRouter>);
    await user.click(screen.getByRole('button', { name: /interrupt active work/ }));
    expect(startUpdate).toHaveBeenLastCalledWith('app-1', 'Example App', { acknowledgeFork: true, acknowledgeInterruption: true });

    await user.click(screen.getByRole('button', { name: 'Update' }));
    expect(startUpdate).toHaveBeenLastCalledWith('app-1', 'Example App');
    mockOperation({ error: 'Active work', errorCode: 'UPDATE_INTERRUPTION_REQUIRED' });
    rerender(<MemoryRouter><OverviewTab app={APP} onRefresh={vi.fn()} /></MemoryRouter>);
    await user.click(screen.getByRole('button', { name: /interrupt active work/ }));
    expect(startUpdate).toHaveBeenLastCalledWith('app-1', 'Example App', { acknowledgeInterruption: true });
  });

  it('renders the forge scope fix for FORGE_TOKEN_SCOPE_MISSING', async () => {
    mockOperation({
      error: 'Token lacks scope',
      errorCode: 'FORGE_TOKEN_SCOPE_MISSING',
      errorContext: { host: 'github.com', scopes: ['workflow'], refreshable: true },
    });
    renderOverview();
    await waitFor(() => expect(getAppSpriteBindings).toHaveBeenCalled());
    expect(screen.getByText(/github.com token is missing the workflow scope/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Authorize workflow/ })).toBeTruthy();
  });
});

describe('OverviewTab preserved ecosystem config notice', () => {
  const startStandardize = vi.fn();
  const mockOperation = (over) => useAppOperation.mockReturnValue({
    steps: [], isOperating: false, operationType: null, error: null, completed: false,
    startUpdate: vi.fn(), startStandardize, ...over,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getAppSpriteBindings.mockResolvedValue({ bindings: [] });
  });

  it('keeps the notice after the operation clears and re-runs with overwriteEcosystem on request', async () => {
    const user = userEvent.setup();
    mockOperation({ completed: true, operationType: 'standardize', filesPreserved: ['ecosystem.config.cjs'] });
    const { rerender } = renderOverview();
    expect(screen.getByText(/was preserved and not modified/)).toBeTruthy();

    // The hook drops the finished operation seconds later; the notice stays.
    mockOperation({});
    rerender(<MemoryRouter><OverviewTab app={APP} onRefresh={vi.fn()} /></MemoryRouter>);
    await user.click(screen.getByRole('button', { name: 'Overwrite ecosystem config' }));
    expect(startStandardize).toHaveBeenCalledWith('app-1', 'Example App', { overwriteEcosystem: true });
    expect(screen.queryByText(/was preserved and not modified/)).toBeNull();
  });

  it('dismisses the notice and shows none when nothing was preserved', async () => {
    const user = userEvent.setup();
    mockOperation({ completed: true, operationType: 'standardize', filesPreserved: ['ecosystem.config.cjs'] });
    renderOverview();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/was preserved and not modified/)).toBeNull();

    mockOperation({ completed: true, operationType: 'standardize', filesPreserved: [] });
    renderOverview();
    await act(async () => {});
    expect(screen.queryByText(/was preserved and not modified/)).toBeNull();
  });
});

describe('OverviewTab description', () => {
  it('shows a non-empty description', async () => {
    renderOverview({ ...APP, description: 'Tracks my reading list' });
    await act(async () => {});
    expect(screen.getByText('Tracks my reading list')).toBeInTheDocument();
  });

  it('renders no description block when empty', async () => {
    renderOverview({ ...APP, description: '   ' });
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: 'Description' })).toBeNull();
  });
});

describe('OverviewTab project setup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAppSpriteBindings.mockResolvedValue({ bindings: [] });
    setupAppProject.mockResolvedValue({ success: true, task: { id: 'setup-task-99' } });
  });

  it('hides Setup Project for PortOS itself and archived apps', async () => {
    const { rerender } = renderOverview({ ...APP, id: 'portos-default', name: 'PortOS' });
    expect(screen.queryByRole('button', { name: 'Setup Project' })).toBeNull();

    rerender(
      <MemoryRouter>
        <OverviewTab app={{ ...APP, archived: true }} onRefresh={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: 'Setup Project' })).toBeNull();
    await act(async () => {});
  });

  it('opens the Setup Project drawer, queues setup, and navigates to the queued CoS task', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/apps/app-1']}>
        <Routes>
          <Route path="/apps/:id" element={<OverviewTab app={{ ...APP, type: 'express' }} onRefresh={vi.fn()} />} />
          <Route path="/cos/tasks" element={<div data-testid="cos-tasks-route">Queued Task View</div>} />
        </Routes>
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: 'Setup Project' }));
    expect(screen.getByRole('dialog', { name: 'Setup Project' })).toBeInTheDocument();

    await user.type(screen.getByLabelText('Setup notes (optional)'), 'Use Docker MariaDB');
    expect(screen.getByLabelText('Start and verify app after setup')).toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Queue Setup' }));

    await waitFor(() => {
      expect(setupAppProject).toHaveBeenCalledWith(
        'app-1',
        { notes: 'Use Docker MariaDB', startAfterSetup: true },
        { silent: true },
      );
    });
    expect(toast.success).toHaveBeenCalledWith('Queued project setup for Example App');
    expect(await screen.findByTestId('cos-tasks-route')).toBeInTheDocument();
  });
});
