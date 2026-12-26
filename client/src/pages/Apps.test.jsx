import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../lib/router/index.js';

const APPS = [
  {
    id: 'app-alpha',
    name: 'Example App',
    type: 'node',
    icon: 'package',
    repoPath: '/srv/example-app',
    overallStatus: 'online',
    pm2ProcessNames: ['example-server'],
    processes: [{ name: 'example-server', ports: { http: 4000 } }],
  },
];

const launchUrlMock = vi.hoisted(() => ({
  getLaunchUrls: vi.fn((app) => ({
    https: null,
    http: app.uiPort ? `http://host-alpha.example-tailnet.ts.net:${app.uiPort}` : null,
    dev: app.devUiPort ? `http://host-alpha.example-tailnet.ts.net:${app.devUiPort}` : null,
  })),
}));

vi.mock('../services/appUrls', () => launchUrlMock);

vi.mock('../services/apiCore.js', () => ({
  PORTOS_APP_ID: 'portos-default',
}));
vi.mock('../services/apiApps.js', () => ({
  getApps: vi.fn(() => Promise.resolve(APPS)),
  getAppStatuses: vi.fn(() => Promise.resolve([])),
  getAppQualitySummaries: vi.fn(() => Promise.resolve([])),
  getAppRemovalPreview: vi.fn().mockResolvedValue({ remainingCount: 0, inventoryUnavailable: false }),
  deleteApp: vi.fn(() => Promise.resolve({})),
  archiveApp: vi.fn(() => Promise.resolve({})),
  unarchiveApp: vi.fn(() => Promise.resolve({})),
  startApp: vi.fn(() => Promise.resolve({})),
  stopApp: vi.fn(() => Promise.resolve({})),
  restartApp: vi.fn(() => Promise.resolve({})),
  launchNativeApp: vi.fn(() => Promise.resolve({})),
  handleSelfRestart: vi.fn(),
}));

vi.mock('../components/ui/Toast');

vi.mock('../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

import { getApps, getAppStatuses, getAppRemovalPreview, deleteApp, archiveApp, getAppQualitySummaries, startApp, stopApp, unarchiveApp } from '../services/apiApps.js';
import toast from '../components/ui/Toast';
import socket from '../services/socket';
import Apps from './Apps';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';

const ARCHIVED_APP = { ...APPS[0], archived: true };

const renderApps = async () => {
  render(<MemoryRouter><Apps /></MemoryRouter>);
  await screen.findByRole('link', { name: 'Example App' });
};

const openRowMenu = async (user) => {
  await user.click(screen.getByRole('button', { name: 'More actions for Example App' }));
};

describe('Apps live PM2 status', () => {
  const { overallStatus: _omitStatus, ...appMetadata } = APPS[0];
  const app = { ...appMetadata, pm2Home: '/srv/example-pm2', uiPort: 4000, devUiPort: 4001 };

  beforeEach(() => {
    vi.clearAllMocks();
    getApps.mockResolvedValue([app]);
    getAppStatuses.mockResolvedValue([{ id: app.id, overallStatus: 'stopped', pm2Status: {}, degraded: false }]);
  });

  const emitProcesses = async (processes, appIds = [app.id]) => {
    const [, handler] = socket.on.mock.calls.find(([event]) => event === 'processes:changed');
    await act(async () => handler({ processes, appIds, defaultHome: false }));
  };

  it('updates the badge, launch buttons and lifecycle controls as the app starts, stops, restarts and crashes', async () => {
    await renderApps();
    expect(socket.emit).toHaveBeenCalledWith('processes:subscribe');
    expect(screen.getByRole('status', { name: 'Status: Stopped' })).toBeInTheDocument();

    const update = async (status, overallStatus, label) => {
      getAppStatuses.mockResolvedValue([{ id: app.id, overallStatus, pm2Status: {}, degraded: false }]);
      await emitProcesses([{ name: 'example-server', status }]);
      expect(await screen.findByRole('status', { name: `Status: ${label}` })).toBeInTheDocument();
    };
    const expectRunning = () => {
      expect(screen.getByRole('button', { name: 'Launch Example App UI' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Launch Example App Dev UI' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Restart Example App' })).toBeInTheDocument();
    };
    const expectStopped = () => {
      expect(screen.queryByRole('button', { name: /^Launch Example App/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'Start Example App' })).toBeInTheDocument();
    };

    await update('online', 'online', 'Online');
    expectRunning();
    await update('stopped', 'stopped', 'Stopped');
    expectStopped();
    await update('online', 'online', 'Online');
    expectRunning();
    await update('errored', 'error', 'Error');
    expectStopped();
    expect(getAppQualitySummaries).toHaveBeenCalledTimes(1);
    expect(getApps).toHaveBeenCalledTimes(1);
  });

  it('ignores other PM2 homes and telemetry, but reconciles a failed home read', async () => {
    await renderApps();
    const process = { name: 'example-server', status: 'stopped' };
    await emitProcesses([process]);
    expect(getAppStatuses).toHaveBeenCalledTimes(2);

    await emitProcesses([{ ...process, cpu: 20 }]);
    await emitProcesses([process, { name: 'unmanaged', status: 'online' }]);
    await emitProcesses([{ ...process, status: 'online' }], ['other-app']);
    expect(getAppStatuses).toHaveBeenCalledTimes(2);

    getAppStatuses.mockResolvedValue([{ id: app.id, overallStatus: 'unknown', pm2Status: {}, degraded: true }]);
    await emitProcesses(null);
    expect(await screen.findByRole('status', { name: 'Status: Unknown' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Example App status unavailable — refresh' })).toBeInTheDocument();
  });
});

describe('Apps row action hierarchy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getApps.mockResolvedValue(APPS);
    getAppStatuses.mockResolvedValue([]);
  });

  it('keeps Archive and PortOS removal out of the resting row, leaving Manage as the visible action', async () => {
    await renderApps();

    expect(screen.getByRole('link', { name: 'Manage Example App' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop Example App' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Remove from PortOS$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Archive$/ })).toBeNull();
  });

  it('offers Start for a crashed app and Status unavailable only when the PM2 read failed', async () => {
    const user = userEvent.setup();
    getApps.mockResolvedValue([{ ...APPS[0], overallStatus: 'error' }]);
    await renderApps();

    expect(screen.queryByRole('button', { name: /status unavailable/i })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Start Example App' }));
    expect(startApp).toHaveBeenCalledExactlyOnceWith(APPS[0].id);
  });

  it('keeps Status unavailable, with no Start, for a degraded app', async () => {
    getApps.mockResolvedValue([{ ...APPS[0], overallStatus: 'unknown', degraded: true }]);
    await renderApps();

    expect(screen.getByRole('button', { name: 'Example App status unavailable — refresh' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start Example App' })).toBeNull();
  });

  it('requires confirmation to stop PortOS and keeps ordinary app stops immediate', async () => {
    const user = userEvent.setup();
    getApps.mockResolvedValue([...APPS, { ...APPS[0], id: PORTOS_APP_ID, name: 'PortOS' }]);
    await renderApps();

    const trigger = screen.getByRole('button', { name: 'Stop PortOS' });
    await user.click(trigger);

    expect(stopApp).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'Stop PortOS? This shuts down the web UI and requires terminal access to start again.' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(stopApp).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    const confirmation = screen.getByRole('group', { name: /^Stop PortOS\?/ });
    await user.click(within(confirmation).getByRole('button', { name: 'Stop PortOS' }));
    expect(stopApp).toHaveBeenCalledExactlyOnceWith(PORTOS_APP_ID);

    await user.click(screen.getByRole('button', { name: 'Stop Example App' }));
    expect(stopApp).toHaveBeenLastCalledWith(APPS[0].id);
  });

  it('renders the app name as a link to its detail route', async () => {
    await renderApps();

    const nameLink = screen.getByRole('link', { name: 'Example App' });
    expect(nameLink.getAttribute('href')).toBe('/apps/app-alpha');
    // Underlined so the name reads as a link, not plain text.
    expect(nameLink.className).toContain('underline');
  });

  it('keeps deep diagnostics out of collection rows and routes management to detail', async () => {
    getApps.mockResolvedValue([{
      ...APPS[0],
      startCommands: ['npm run start'],
      pm2Status: { 'example-server': { name: 'example-server', status: 'online' } },
      jira: { enabled: true, instanceId: 'jira-1', projectKey: 'EX' },
    }]);
    await renderApps();

    expect(screen.queryByRole('button', { name: /Expand .* details/ })).toBeNull();
    expect(screen.queryByText('Repository Path')).toBeNull();
    expect(screen.queryByText('PM2 Processes')).toBeNull();
    expect(screen.queryByText('My Sprint Tickets')).toBeNull();
    expect(screen.getByRole('link', { name: 'Manage Example App' })).toHaveAttribute('href', '/apps/app-alpha/overview');
  });

  it('keeps a long non-PM2 repository path wrapping within its collection row', async () => {
    getApps.mockResolvedValue([{
      ...APPS[0],
      id: 'app-longpath',
      name: 'Example Long Path App',
      type: 'ios-native',
      repoPath: '/srv/thisisaverylongsingledirectorysegmentwithnobreakpoints/example-ios',
      pm2ProcessNames: [],
      processes: [],
    }]);
    render(<MemoryRouter><Apps /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Example Long Path App' });

    const repoPathSpan = screen.getByText('/srv/thisisaverylongsingledirectorysegmentwithnobreakpoints/example-ios');
    expect(repoPathSpan.className).toContain('break-all');
  });

  it('exposes Archive and PortOS removal only through the overflow menu', async () => {
    const user = userEvent.setup();
    await renderApps();

    await openRowMenu(user);
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Remove from PortOS' })).toBeTruthy();
  });

  it('requires an inline confirm before deleting, and cancelling leaves the app alone', async () => {
    const user = userEvent.setup();
    await renderApps();

    await openRowMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Remove from PortOS' }));

    expect(deleteApp).not.toHaveBeenCalled();
    const confirm = screen.getByLabelText('Confirm removal of Example App from PortOS');
    expect(confirm.textContent).toContain('repository and worktrees will stay on disk');

    // Focus follows the revealed confirmation instead of being stranded on the
    // "…" trigger whose menu just closed.
    expect(document.activeElement).toBe(confirm);

    await user.click(screen.getByRole('button', { name: 'Keep' }));
    expect(deleteApp).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Confirm removal of Example App from PortOS')).toBeNull();
    // Dismissing hands focus back to the trigger it came from, not to <body>.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More actions for Example App' }));
  });

  it('deletes only after the inline confirm is accepted', async () => {
    const user = userEvent.setup();
    await renderApps();

    await openRowMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Remove from PortOS' }));
    await user.click(screen.getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(deleteApp).toHaveBeenCalledWith('app-alpha', { acknowledgeWorktrees: false, silent: true }));
    expect(toast.success).toHaveBeenCalledWith('Example App removed from PortOS — files kept on disk');
    expect(screen.queryByRole('link', { name: 'Example App' })).toBeNull();
  });

  it('waits for preflight and requires explicit acknowledgement after a late worktree conflict', async () => {
    const user = userEvent.setup();
    let finishPreview;
    getAppRemovalPreview
      .mockImplementationOnce(() => new Promise(resolve => { finishPreview = resolve; }))
      .mockResolvedValueOnce({ remainingCount: 2, inventoryUnavailable: false });
    deleteApp.mockRejectedValueOnce(Object.assign(new Error('Outstanding worktrees'), { code: 'APP_REMOVAL_WORKTREES_PENDING' }));

    await renderApps();
    await openRowMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Remove from PortOS' }));
    const remove = screen.getByRole('button', { name: 'Remove' });
    expect(remove).toBeDisabled();
    expect(screen.getByText('Checking for unfinished worktrees…')).toBeVisible();
    await act(async () => finishPreview({ remainingCount: 0, inventoryUnavailable: false }));
    await user.click(remove);
    expect(deleteApp).toHaveBeenCalledExactlyOnceWith('app-alpha', { acknowledgeWorktrees: false, silent: true });
    expect(toast.error).not.toHaveBeenCalled();
    expect(await screen.findByText('2 branches or worktrees still need reconciliation.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Reconcile first in Automation' })).toHaveAttribute('href', '/apps/app-alpha/automation');

    await user.click(screen.getByRole('button', { name: 'Remove anyway' }));
    await waitFor(() => expect(deleteApp).toHaveBeenLastCalledWith('app-alpha', { acknowledgeWorktrees: true, silent: true }));
    expect(screen.queryByRole('link', { name: 'Example App' })).toBeNull();
  });

  it('archives from the overflow menu', async () => {
    const user = userEvent.setup();
    await renderApps();

    await openRowMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));

    await waitFor(() => expect(archiveApp).toHaveBeenCalledWith('app-alpha'));
  });

});

describe('Apps collection load states', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getApps.mockResolvedValue(APPS);
    getAppStatuses.mockResolvedValue([]);
  });

  it('distinguishes an unavailable collection from empty and retries in place', async () => {
    getApps
      .mockRejectedValueOnce(new Error('Server unreachable'))
      .mockResolvedValueOnce(APPS);
    const user = userEvent.setup();
    render(<MemoryRouter><Apps /></MemoryRouter>);

    const unavailable = await screen.findByRole('alert');
    expect(unavailable).toHaveTextContent('Apps unavailable');
    expect(screen.queryByText('No apps registered')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('link', { name: 'Example App' });
    expect(getApps).toHaveBeenLastCalledWith({ view: 'metadata', signal: expect.any(AbortSignal), silent: true });
  });

  it('renders registered app cards immediately while live PM2 status is pending, then hydrates on resolve', async () => {
    const { overallStatus: _omit, ...metaApp } = APPS[0];
    let resolveStatus;
    getApps.mockResolvedValueOnce([metaApp]);
    getAppStatuses.mockReturnValueOnce(new Promise((resolve) => { resolveStatus = resolve; }));

    render(<MemoryRouter><Apps /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Example App' });

    expect(screen.queryByLabelText('Loading apps')).toBeNull();
    expect(screen.getByRole('link', { name: 'Manage Example App' })).toHaveAttribute('href', '/apps/app-alpha/overview');
    expect(screen.getByRole('status', { name: 'Status: Checking…' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Checking Example App status' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start Example App' })).toBeNull();

    await act(async () => {
      resolveStatus([{ id: 'app-alpha', overallStatus: 'online', pm2Status: {}, degraded: false }]);
    });

    expect(screen.getByRole('status', { name: 'Status: Online' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop Example App' })).toBeEnabled();
  });

  it('degrades rows to Unknown with an inline Retry banner when live app status fails', async () => {
    const user = userEvent.setup();
    const { overallStatus: _omit, ...metaApp } = APPS[0];
    getApps.mockResolvedValueOnce([metaApp]);
    getAppStatuses
      .mockRejectedValueOnce(new Error('Request timed out — try again'))
      .mockResolvedValueOnce([{ id: 'app-alpha', overallStatus: 'online', pm2Status: {}, degraded: false }]);

    render(<MemoryRouter><Apps /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Example App' });

    expect(await screen.findByRole('status', { name: 'Status: Unknown' })).toBeInTheDocument();
    const retryStatusBtn = screen.getByRole('button', { name: 'Example App status unavailable — refresh' });
    expect(retryStatusBtn).toBeEnabled();
    expect(retryStatusBtn).toHaveTextContent('Retry status');
    await user.click(screen.getByRole('button', { name: 'Why Example App status is unknown' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent(/Background process \(PM2\) status could not be read/);
    expect(screen.getByText('Live app status could not be loaded.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('status', { name: 'Status: Online' })).toBeInTheDocument();
    expect(screen.queryByText('Live app status could not be loaded.')).toBeNull();
  });

  it('marks prior status unknown and disables PM2 actions on failed refresh, then recovers on retry', async () => {
    const user = userEvent.setup();
    const { overallStatus: _omit, ...metaApp } = APPS[0];
    getApps.mockResolvedValue([metaApp]);
    getAppStatuses
      .mockResolvedValueOnce([{
        id: 'app-alpha',
        overallStatus: 'online',
        pm2Status: { 'example-server': { status: 'online' } },
        degraded: false,
      }])
      .mockRejectedValueOnce(new Error('Request timed out — try again'))
      .mockResolvedValueOnce([{
        id: 'app-alpha',
        overallStatus: 'stopped',
        pm2Status: { 'example-server': { status: 'stopped' } },
        degraded: false,
      }]);

    render(<MemoryRouter><Apps /></MemoryRouter>);
    expect(await screen.findByRole('status', { name: 'Status: Online' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop Example App' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Restart Example App' })).toBeEnabled();

    // Trigger a live status refresh that fails (e.g., via apps:changed socket event).
    const appsChangedHandlers = socket.on.mock.calls
      .filter(([event]) => event === 'apps:changed')
      .map(([, handler]) => handler);
    await act(async () => {
      appsChangedHandlers.forEach((handler) => handler());
    });

    expect(await screen.findByRole('status', { name: 'Status: Unknown' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop Example App' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restart Example App' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start Example App' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Example App status unavailable — refresh' })).toBeEnabled();
    expect(screen.getByText('Live app status could not be loaded.')).toBeInTheDocument();

    // Recover via inline Retry.
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('status', { name: 'Status: Stopped' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Example App' })).toBeEnabled();
    expect(screen.queryByText('Live app status could not be loaded.')).toBeNull();
  });

  it('renders the app controls before quality summaries resolve', async () => {
    let resolveQuality;
    getAppQualitySummaries.mockReturnValueOnce(new Promise(resolve => { resolveQuality = resolve; }));
    await renderApps();
    expect(screen.getByRole('button', { name: 'Stop Example App' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'Loading quality…' })).toHaveAttribute('href', '/apps/app-alpha/quality');

    await act(async () => {
      resolveQuality([{ id: 'app-alpha', quality: { score: 75, ratedCategories: 3 } }]);
    });
    expect(screen.getByRole('link', { name: 'Quality: 75/100 · 3 rated' })).toBeInTheDocument();
  });

  it('keeps the app controls usable if quality summaries fail', async () => {
    getAppQualitySummaries.mockRejectedValueOnce(new Error('Quality unavailable'));
    await renderApps();
    expect(await screen.findByRole('link', { name: 'Quality unavailable' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop Example App' })).toBeEnabled();
    expect(await screen.findByText('Quality scores could not be loaded.')).toBeInTheDocument();
  });

  it('refetches quality summaries from the inline Retry', async () => {
    const user = userEvent.setup();
    getAppQualitySummaries.mockRejectedValueOnce(new Error('Quality unavailable'));
    await renderApps();
    await screen.findByText('Quality scores could not be loaded.');
    const calls = getAppQualitySummaries.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(getAppQualitySummaries.mock.calls.length).toBeGreaterThan(calls));
  });

  it('shows a reason tooltip and inline row Retry when quality fails, disabling it while loading', async () => {
    const user = userEvent.setup();
    let resolveRetry;
    getAppQualitySummaries
      .mockRejectedValueOnce(new Error('Quality service timed out'))
      .mockReturnValueOnce(new Promise((resolve) => { resolveRetry = resolve; }));
    await renderApps();

    await screen.findByRole('link', { name: 'Quality unavailable' });
    await user.click(screen.getByRole('button', { name: 'Why Example App quality is unavailable' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Quality scores could not be loaded: Quality service timed out.');

    const rowRetry = screen.getByRole('button', { name: 'Retry quality for Example App' });
    await user.click(rowRetry);
    expect(rowRetry).toBeDisabled();
    expect(rowRetry).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      resolveRetry([{ id: 'app-alpha', quality: { score: 88, ratedCategories: 4 } }]);
    });
    expect(screen.getByRole('link', { name: 'Quality: 88/100 · 4 rated' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry quality for Example App' })).toBeNull();
  });

  it('keeps a real empty collection distinct from an unavailable collection', async () => {
    getApps.mockResolvedValue([]);
    render(<MemoryRouter><Apps /></MemoryRouter>);

    expect(await screen.findByText('No apps registered')).toBeTruthy();
    expect(screen.queryByText('Apps unavailable')).toBeNull();
  });

  it('keeps the last loaded collection visible when a refresh fails', async () => {
    getApps
      .mockResolvedValueOnce(APPS)
      .mockRejectedValueOnce(new Error('Server unreachable'));
    render(<MemoryRouter><Apps /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Example App' });

    const [, handleAppsChanged] = socket.on.mock.calls.find(([event]) => event === 'apps:changed');
    await act(async () => { await handleAppsChanged(); });

    expect(screen.getByRole('link', { name: 'Example App' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('showing the last loaded collection');
  });

  it('keeps an in-flight operation visible while the initial collection is unavailable', async () => {
    getApps.mockRejectedValueOnce(new Error('Server unreachable'));
    render(<MemoryRouter><Apps /></MemoryRouter>);
    await screen.findByRole('alert');

    const [, handleOperations] = socket.on.mock.calls.find(([event]) => event === 'app:operations:active');
    await act(async () => {
      await handleOperations({
        operations: [{ appId: 'app-alpha', appName: 'Example App', type: 'update', steps: [] }],
      });
    });

    expect(screen.getByRole('status', { name: 'App operation status' })).toHaveTextContent('Updating Example App');
  });

  it('exits PageSkeleton into Apps unavailable with Retry when getApps stalls past requestTimeoutMs', async () => {
    vi.useFakeTimers();
    try {
      getApps
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValueOnce(APPS);
      render(<MemoryRouter><Apps /></MemoryRouter>);

      expect(screen.getByLabelText('Loading apps')).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('Apps unavailable');
      expect(screen.queryByLabelText('Loading apps')).not.toBeInTheDocument();

      await act(async () => {
        screen.getByRole('button', { name: 'Retry' }).click();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole('link', { name: 'Example App' })).toBeInTheDocument();
      expect(getApps).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Apps archived filter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getApps.mockResolvedValue([ARCHIVED_APP]);
  });

  // Fire the `apps:changed` handler the page registered, so the list refreshes
  // exactly the way it does in the app after an archive/unarchive round-trip.
  const emitAppsChanged = async () => {
    const [, handler] = socket.on.mock.calls.find(([evt]) => evt === 'apps:changed');
    await act(async () => { await handler(); });
  };

  it('opens the archived list directly from /apps?view=archived', async () => {
    render(<MemoryRouter initialEntries={['/apps?view=archived']}><Apps /></MemoryRouter>);

    await screen.findByRole('link', { name: 'Example App' });
    expect(screen.getByRole('button', { name: 'Archived (1)', pressed: true })).toHaveAttribute('type', 'button');
  });

  it('leaves a way back to the active list after the last archived app is unarchived', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/apps']}><Apps /></MemoryRouter>);

    await user.click(await screen.findByRole('button', { name: 'Archived (1)', pressed: false }));
    expect(screen.getByRole('button', { name: 'Archived (1)', pressed: true })).toBeInTheDocument();
    await screen.findByRole('link', { name: 'Example App' });

    await user.click(screen.getByRole('button', { name: 'More actions for Example App' }));
    await user.click(screen.getByRole('menuitem', { name: 'Unarchive' }));
    await waitFor(() => expect(unarchiveApp).toHaveBeenCalledWith('app-alpha'));

    // The archive is now empty, which used to unmount the toggle and strand the
    // user on a blank "No archived apps" card.
    getApps.mockResolvedValue([{ ...APPS[0], archived: false }]);
    await emitAppsChanged();

    expect(screen.getByText('No archived apps')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Archived (0)', pressed: true })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Back to active apps' }));
    await screen.findByRole('link', { name: 'Example App' });
    expect(screen.queryByText('No archived apps')).toBeNull();
  });
});

// The step has its own live region beside the banner's text, so a new step does not read the whole banner again.
const statusTexts = () => screen.getAllByRole('status').map((region) => region.textContent);

describe('Apps in-flight operation banner (#3435)', () => {
  const SECOND_APP = { ...APPS[0], id: 'app-beta', name: 'Second App' };

  beforeEach(() => {
    vi.clearAllMocks();
    getApps.mockResolvedValue([APPS[0], SECOND_APP]);
  });

  // Fire a socket event the page subscribed to, the way the server broadcasts it.
  const emitSocket = async (event, payload) => {
    const [, handler] = socket.on.mock.calls.find(([evt]) => evt === event);
    await act(async () => { await handler(payload); });
  };

  const activeUpdate = (steps = []) => ({
    operations: [{ appId: 'app-alpha', appName: 'Example App', type: 'update', steps }]
  });

  it('asks the server for in-flight operations on mount', async () => {
    await renderApps();
    expect(socket.emit).toHaveBeenCalledWith('app:operations:list');
  });

  it('shows an operation started elsewhere with every row collapsed', async () => {
    await renderApps();
    await emitSocket('app:operations:active', activeUpdate([
      { appId: 'app-alpha', step: 'pull', status: 'running', message: 'Pulling latest…' }
    ]));

    // No row is expanded — the banner is the only place progress could show.
    expect(screen.queryByText('Repository Path')).toBeNull();
    const banner = screen.getByRole('status', { name: 'App operation status' });
    expect(banner.textContent).toContain('Updating Example App');
    expect(statusTexts()).toContain('Pulling latest…');
  });

  it('keeps streaming steps into the banner while the row stays collapsed', async () => {
    await renderApps();
    await emitSocket('app:operations:active', activeUpdate());
    await emitSocket('app:update:step', { appId: 'app-alpha', step: 'install', status: 'running', message: 'Installing deps…' });

    expect(statusTexts()).toContain('Installing deps…');
  });

  it('clears a stale banner when the server reports no operation and none finished', async () => {
    await renderApps();
    await emitSocket('app:operations:active', activeUpdate());
    expect(screen.getByRole('status', { name: 'App operation status' })).toBeTruthy();

    // e.g. the server restarted mid-operation — the work is genuinely gone.
    await emitSocket('app:operations:active', { operations: [] });
    expect(screen.queryByRole('status', { name: 'App operation status' })).toBeNull();
  });
});

describe('Apps concurrent operations and duplicate dispatch (#3435)', () => {
  const SECOND_APP = { ...APPS[0], id: 'app-beta', name: 'Second App' };

  beforeEach(() => {
    vi.clearAllMocks();
    getApps.mockResolvedValue([APPS[0], SECOND_APP]);
  });

  const emitSocket = async (event, payload) => {
    const [, handler] = socket.on.mock.calls.find(([evt]) => evt === event);
    await act(async () => { await handler(payload); });
  };

  const banners = () => screen.getAllByRole('status', { name: 'App operation status' });

  it('represents every running operation rather than shadowing one with the other', async () => {
    await renderApps();
    await emitSocket('app:operations:active', {
      operations: [
        { appId: 'app-alpha', appName: 'Example App', type: 'update', steps: [] },
        { appId: 'app-beta', appName: 'Second App', type: 'standardize', steps: [] }
      ]
    });
    await emitSocket('app:standardize:step', { appId: 'app-beta', step: 'analyze', status: 'running', message: 'Analyzing…' });

    const text = banners().map(b => b.textContent).join(' ');
    expect(text).toContain('Updating Example App');
    expect(text).toContain('Standardizing Second App');
    // The second app's steps land on the second app's banner, not the first's.
    const texts = statusTexts();
    expect(texts.indexOf('Analyzing…')).toBeGreaterThan(texts.findIndex((line) => line.startsWith('Standardizing Second App')));
  });

  it('does not report a refused duplicate dispatch as the running operation failing', async () => {
    await renderApps();
    await emitSocket('app:operations:active', {
      operations: [{ appId: 'app-alpha', appName: 'Example App', type: 'update', steps: [] }]
    });

    await emitSocket('app:update:error', {
      appId: 'app-alpha',
      duplicate: true,
      message: 'An update is already running for Example App'
    });

    // Still shown as running — the rejection was about the second dispatch.
    expect(banners()[0].textContent).toContain('Updating Example App');
    expect(banners()[0].textContent).not.toContain('failed');
  });

  it('treats an unsuccessful completion as a failure instead of "complete"', async () => {
    await renderApps();
    await emitSocket('app:operations:active', {
      operations: [{ appId: 'app-alpha', appName: 'Example App', type: 'update', steps: [] }]
    });
    await emitSocket('app:update:complete', { appId: 'app-alpha', success: false, steps: [] });

    expect(banners()[0].textContent).toContain('Update failed for Example App');
  });
});

describe('Apps archive result reporting (#3436)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getApps.mockResolvedValue(APPS);
  });

  it('does not claim an app was archived when the request failed', async () => {
    archiveApp.mockRejectedValue(new Error('Server unreachable'));
    const user = userEvent.setup();
    await renderApps();

    await openRowMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));
    await waitFor(() => expect(archiveApp).toHaveBeenCalledWith('app-alpha'));

    // request() already toasted the failure — a green "archived" on top of it
    // told the user CoS would skip the app when nothing changed.
    expect(toast.success).not.toHaveBeenCalled();

    // …and the menu item is back from "Working…" so the action can be retried.
    await openRowMenu(user);
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeTruthy();
  });

  it('does not claim an app was unarchived when the request failed', async () => {
    getApps.mockResolvedValue([ARCHIVED_APP]);
    unarchiveApp.mockRejectedValue(new Error('Server unreachable'));
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/apps?view=archived']}><Apps /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Example App' });

    await openRowMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Unarchive' }));
    await waitFor(() => expect(unarchiveApp).toHaveBeenCalledWith('app-alpha'));

    expect(toast.success).not.toHaveBeenCalled();
  });

  it('confirms and reflects a successful archive without waiting for a refetch', async () => {
    archiveApp.mockResolvedValue({ ...APPS[0], archived: true });
    const user = userEvent.setup();
    await renderApps();

    await openRowMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('archived')));
    // Local state moved the row into the archived list — no refetch needed.
    expect(await screen.findByRole('button', { name: /Archived \(1\)/ })).toBeTruthy();
  });
});
