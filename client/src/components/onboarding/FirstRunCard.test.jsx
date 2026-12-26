import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';

const mock = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  getInstanceFeatures: vi.fn(),
  updateInstanceFeature: vi.fn(),
  updateNavDomains: vi.fn(),
  getCapabilities: vi.fn(),
  setActiveDashboardLayout: vi.fn(),
}));

// FirstRunCard and useInstanceFeatures import apiAppShell.js directly, not the api barrel (#16562, #16813).
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: mock.getSettings,
  updateSettings: mock.updateSettings,
  getInstanceFeatures: mock.getInstanceFeatures,
  updateInstanceFeature: mock.updateInstanceFeature,
  updateNavDomains: mock.updateNavDomains,
  getCapabilities: mock.getCapabilities,
}));
vi.mock('../../services/apiDashboard.js', () => ({
  setActiveDashboardLayout: mock.setActiveDashboardLayout,
}));
vi.mock('../ui/Toast');

import toast from '../ui/Toast';
import { DASHBOARD_LAYOUT_CHANGED } from '../../constants/events.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import {
  FIRST_RUN_HIDE_SETTING,
  FIRST_RUN_MISSIONS,
  FIRST_RUN_SESSION_KEY,
  OPTIONAL_NAV_DOMAIN_IDS,
} from '../../lib/firstRunMissions.js';
import { HostSecurityStatus } from '../PasswordRiskWarning.jsx';
import FirstRunCard from './FirstRunCard.jsx';

const FEATURES = [
  { id: 'health', enabled: true },
  { id: 'post', enabled: true },
];

const DOMAINS = OPTIONAL_NAV_DOMAIN_IDS.map((id) => ({ id, enabled: true }));

const heading = 'Where do you want to start?';

const renderCard = async (path = '/', { hostSecurityStatus = 'protected' } = {}) => {
  const router = createMemoryRouter([
    { path: '/', element: <FirstRunCard /> },
    { path: '/apps', element: <FirstRunCard /> },
    { path: '/start-story', element: <div>Start a story</div> },
    { path: '/brain/inbox', element: <div>Brain inbox</div> },
    { path: '/cos/tasks', element: <div>CoS tasks</div> },
    { path: '/settings/security', element: <div>Security settings</div> },
    { path: '/ai/presets', element: <div>AI presets</div> },
    { path: '/capabilities', element: <div>Capabilities</div> },
  ], { initialEntries: [path] });
  render(
    <HostSecurityStatus value={hostSecurityStatus}>
      <RouterProvider router={router} />
    </HostSecurityStatus>,
  );
  await act(async () => {});
  return router;
};

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllMocks();
  __resetInstanceFeatureCache();
  mock.getSettings.mockResolvedValue({});
  mock.updateSettings.mockResolvedValue({ [FIRST_RUN_HIDE_SETTING]: true });
  mock.getInstanceFeatures.mockResolvedValue({ features: FEATURES, domains: DOMAINS });
  mock.setActiveDashboardLayout.mockResolvedValue({});
  mock.getCapabilities.mockResolvedValue({
    capabilities: [
      { id: 'providers', status: 'unconfigured', setupComplete: false, settingsPath: '/ai/presets' },
      { id: 'network', status: 'unconfigured', setupComplete: false, settingsPath: '/capabilities' },
    ],
  });
  mock.updateNavDomains.mockImplementation(async (domainMap) => ({
    features: FEATURES,
    domains: DOMAINS.map((domain) => (
      Object.hasOwn(domainMap, domain.id) ? { ...domain, enabled: domainMap[domain.id] } : domain
    )),
  }));
});

describe('FirstRunCard show/hide', () => {
  it('shows on / after settings load', async () => {
    await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    for (const mission of FIRST_RUN_MISSIONS) {
      expect(screen.getByRole('button', { name: new RegExp(mission.label) })).toBeInTheDocument();
    }
  });

  it('never shows on a deep link, even when forced on', async () => {
    await renderCard('/apps?firstRun=1');
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
  });

  it('says before the click that a mission limits the sidebar and ⌘K, and where to change it', async () => {
    renderCard();
    expect(await screen.findByText(/show only its sections in the sidebar and ⌘K\..*Settings → Features/)).toBeTruthy();
  });

  it('persists Explore on my own for future sessions', async () => {
    await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Explore on my own' }));
    await waitFor(() => {
      expect(mock.updateSettings).toHaveBeenCalledWith(
        { [FIRST_RUN_HIDE_SETTING]: true },
        { silent: true },
      );
    });
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
    });
    expect(sessionStorage.getItem(FIRST_RUN_SESSION_KEY)).toBe('1');
  });

  it('keeps the X dismissal session-only', async () => {
    await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss for this session' }));
    expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
    expect(sessionStorage.getItem(FIRST_RUN_SESSION_KEY)).toBe('1');
    expect(mock.updateSettings).not.toHaveBeenCalled();
  });

  it('lets ?firstRun=1 force the card on even when durably suppressed', async () => {
    mock.getSettings.mockResolvedValue({ [FIRST_RUN_HIDE_SETTING]: true });
    await renderCard('/?firstRun=1');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
  });

  it('lets ?firstRun=0 force the card off', async () => {
    await renderCard('/?firstRun=0');
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
  });
});

describe('FirstRunCard durable suppress', () => {
  it('stays hidden when general settings already suppress it', async () => {
    mock.getSettings.mockResolvedValue({ [FIRST_RUN_HIDE_SETTING]: true });
    await renderCard('/');
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
  });

  it('writes hideFirstRunCard on general settings, not localStorage', async () => {
    await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: "Don't show this again" }));
    await waitFor(() => {
      expect(mock.updateSettings).toHaveBeenCalledWith(
        { [FIRST_RUN_HIDE_SETTING]: true },
        { silent: true },
      );
    });
    expect(localStorage.getItem(FIRST_RUN_HIDE_SETTING)).toBe(null);
    expect(localStorage.getItem(FIRST_RUN_SESSION_KEY)).toBe(null);
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument();
    });
  });
});

describe('FirstRunCard mission domain writes', () => {
  it('atomically updates navDomains for Personal knowledge without mutating functional features, then lands on /brain/inbox', async () => {
    const router = await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Personal knowledge/ }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/brain/inbox');
    });
    expect(mock.updateNavDomains).toHaveBeenCalledTimes(1);
    expect(mock.updateNavDomains).toHaveBeenCalledWith({
      brain: true,
      calendar: true,
      cos: false,
      comms: false,
      create: false,
      devtools: false,
      health: true,
      models: false,
      identity: true,
      'brain-training': false,
    }, { silent: true });
    expect(mock.updateInstanceFeature).not.toHaveBeenCalled();
    expect(mock.setActiveDashboardLayout).toHaveBeenCalledWith('daily-focus');
    expect(mock.updateSettings).toHaveBeenCalledWith({ [FIRST_RUN_HIDE_SETTING]: true }, { silent: true });
    expect(toast.success).toHaveBeenCalledWith('Showing the Personal knowledge sections. Change this in Settings → Features.');
  });

  it('scopes navDomains for Creative studio, activates the studio layout, records manual pick, and emits DASHBOARD_LAYOUT_CHANGED', async () => {
    const onLayoutChanged = vi.fn();
    window.addEventListener(DASHBOARD_LAYOUT_CHANGED, onLayoutChanged);
    try {
      const router = await renderCard('/');
      expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Creative studio/ }));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe('/start-story');
      });
      expect(mock.updateNavDomains).toHaveBeenCalledTimes(1);
      expect(mock.updateNavDomains).toHaveBeenCalledWith({
        brain: false,
        calendar: false,
        cos: false,
        comms: false,
        create: true,
        devtools: false,
        health: false,
        models: true,
        identity: false,
        'brain-training': false,
      }, { silent: true });
      expect(mock.setActiveDashboardLayout).toHaveBeenCalledWith('studio');
      expect(mock.updateSettings).toHaveBeenCalledWith({ [FIRST_RUN_HIDE_SETTING]: true }, { silent: true });
      expect(onLayoutChanged).toHaveBeenCalledTimes(1);
      const storageKeys = Array.from({ length: localStorage.length }, (_, idx) => localStorage.key(idx));
      const userPickKey = storageKeys.find((key) => key?.startsWith('dashboard:userPick:'));
      expect(userPickKey).toBeDefined();
      expect(localStorage.getItem(userPickKey)).toBe('studio');
      expect(mock.updateInstanceFeature).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(DASHBOARD_LAYOUT_CHANGED, onLayoutChanged);
    }
  });

  it('activates ops for Run my machines and agent-watch for Delegate work', async () => {
    const opsRouter = await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Run my machines/ }));
    await waitFor(() => {
      expect(opsRouter.state.location.pathname).toBe('/apps');
    });
    expect(mock.setActiveDashboardLayout).toHaveBeenCalledWith('ops');

    cleanup();
    sessionStorage.clear();
    localStorage.clear();
    mock.setActiveDashboardLayout.mockClear();

    const cosRouter = await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Delegate work/ }));
    await waitFor(() => {
      expect(cosRouter.state.location.pathname).toBe('/cos/tasks');
    });
    expect(mock.setActiveDashboardLayout).toHaveBeenCalledWith('agent-watch');
  });

  it('highlights the active mission card when current navDomains match its scope', async () => {
    mock.getInstanceFeatures.mockResolvedValue({
      features: FEATURES,
      domains: DOMAINS.map((domain) => ({
        ...domain,
        enabled: domain.id === 'create' || domain.id === 'models',
      })),
    });
    await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    const creativeButton = screen.getByRole('button', { name: /Creative studio/ });
    expect(creativeButton).toHaveAttribute('aria-pressed', 'true');
    expect(creativeButton).toHaveTextContent('Active');
  });

  it('keeps the selector open and enabled for retry without persisting or navigating when mission application fails', async () => {
    mock.updateNavDomains.mockRejectedValueOnce(new Error('settings write failed'));
    const router = await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    const initialReads = mock.getInstanceFeatures.mock.calls.length;

    const creativeButton = screen.getByRole('button', { name: /Creative studio/ });
    fireEvent.click(creativeButton);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings write failed');
    });
    // Selector remains open, enabled, on /, with no session dismissal or settings persistence.
    expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
    expect(creativeButton).not.toBeDisabled();
    expect(router.state.location.pathname).toBe('/');
    expect(sessionStorage.getItem(FIRST_RUN_SESSION_KEY)).toBe(null);
    expect(mock.updateSettings).not.toHaveBeenCalled();
    expect(mock.setActiveDashboardLayout).not.toHaveBeenCalled();
    // Reconciles actual saved state from server after failure.
    await waitFor(() => {
      expect(mock.getInstanceFeatures.mock.calls.length).toBeGreaterThan(initialReads);
    });

    // Retry succeeds and navigates.
    fireEvent.click(creativeButton);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/start-story');
    });
    expect(mock.updateNavDomains).toHaveBeenCalledTimes(2);
  });

  it('surfaces partial failure when layout activation fails and retries layout without reapplying navDomains', async () => {
    mock.setActiveDashboardLayout.mockRejectedValueOnce(new Error('layout write failed'));
    const onLayoutChanged = vi.fn();
    window.addEventListener(DASHBOARD_LAYOUT_CHANGED, onLayoutChanged);
    try {
      const router = await renderCard('/');
      expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Creative studio/ }));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/Creative studio sections are active/i);
      expect(alert).toHaveTextContent(/layout write failed/i);
      expect(toast.error).toHaveBeenCalledWith(
        'Creative studio sections updated, but switching the dashboard layout failed: layout write failed',
      );

      // Card stays open on /, hideFirstRunCard is not persisted, and no layout pick/event occurred.
      expect(router.state.location.pathname).toBe('/');
      expect(sessionStorage.getItem(FIRST_RUN_SESSION_KEY)).toBe(null);
      expect(mock.updateSettings).not.toHaveBeenCalled();
      expect(onLayoutChanged).not.toHaveBeenCalled();
      expect(mock.updateNavDomains).toHaveBeenCalledTimes(1);
      expect(mock.setActiveDashboardLayout).toHaveBeenCalledTimes(1);

      // Retry layout only retries setActiveDashboardLayout without reapplying navDomains.
      fireEvent.click(screen.getByRole('button', { name: 'Retry layout' }));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe('/start-story');
      });
      expect(mock.updateNavDomains).toHaveBeenCalledTimes(1);
      expect(mock.setActiveDashboardLayout).toHaveBeenCalledTimes(2);
      expect(mock.setActiveDashboardLayout).toHaveBeenLastCalledWith('studio');
      expect(onLayoutChanged).toHaveBeenCalledTimes(1);
      expect(mock.updateSettings).toHaveBeenCalledWith({ [FIRST_RUN_HIDE_SETTING]: true }, { silent: true });
      expect(sessionStorage.getItem(FIRST_RUN_SESSION_KEY)).toBe('1');
    } finally {
      window.removeEventListener(DASHBOARD_LAYOUT_CHANGED, onLayoutChanged);
    }
  });

  it('allows continuing without reapplying settings after a layout activation failure', async () => {
    mock.setActiveDashboardLayout.mockRejectedValueOnce(new Error('layout service unavailable'));
    const router = await renderCard('/');
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Creative studio/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/layout service unavailable/i);

    fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/start-story');
    });
    expect(mock.updateNavDomains).toHaveBeenCalledTimes(1);
    expect(mock.setActiveDashboardLayout).toHaveBeenCalledTimes(1);
    expect(mock.updateSettings).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(FIRST_RUN_SESSION_KEY)).toBe('1');
  });
});

describe('FirstRunCard essential setup checklist', () => {
  it('renders inline without opening a modal and navigates to /settings/security when unprotected', async () => {
    const router = await renderCard('/', { hostSecurityStatus: 'unprotected' });
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Essential setup')).toBeInTheDocument();
    expect(screen.getByText('Host security')).toBeInTheDocument();
    const statusText = screen.getByText('Action needed');
    expect(statusText).toBeInTheDocument();
    expect(statusText).toHaveClass('text-port-warning');
    expect(screen.getByText('AI provider')).toBeInTheDocument();
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    expect(screen.getByText('Tailscale HTTPS')).toBeInTheDocument();
    expect(screen.getByText('Optional')).toBeInTheDocument();

    const setPasswordLink = screen.getByRole('link', { name: 'Set password' });
    expect(setPasswordLink).toHaveAttribute('href', '/settings/security');
    expect(setPasswordLink).toHaveClass('whitespace-nowrap', 'shrink-0');
    const checklistGrid = setPasswordLink.closest('div').parentElement;
    expect(checklistGrid).toHaveClass('grid', 'grid-cols-1', 'sm:grid-cols-3');
    expect(screen.getByRole('link', { name: 'Connect provider' })).toHaveClass('whitespace-nowrap', 'shrink-0');
    expect(screen.getByRole('link', { name: 'Configure' })).toHaveClass('whitespace-nowrap', 'shrink-0');
    fireEvent.click(setPasswordLink);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/settings/security');
    });
  });

  it('shows amber Risk accepted and Set password link when risk is accepted without a password', async () => {
    await renderCard('/', { hostSecurityStatus: 'risk_accepted' });
    const statusText = await screen.findByText('Risk accepted');
    expect(statusText).toHaveClass('text-port-warning');
    expect(screen.queryByText('Protected')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Set password' })).toHaveAttribute('href', '/settings/security');
  });

  it('shows neutral Status unknown and Checking… for unknown and checking postures', async () => {
    await renderCard('/', { hostSecurityStatus: 'unknown' });
    const unknownText = await screen.findByText('Status unknown');
    expect(unknownText).toHaveClass('text-port-text-muted');
    expect(screen.getByRole('link', { name: 'Set password' })).toHaveAttribute('href', '/settings/security');
    cleanup();

    await renderCard('/', { hostSecurityStatus: 'checking' });
    const checkingText = await screen.findByText('Checking…');
    expect(checkingText).toHaveClass('text-port-text-muted');
    expect(screen.getByRole('link', { name: 'Set password' })).toHaveAttribute('href', '/settings/security');
  });

  it('reflects ready capabilities and protected host security status', async () => {
    mock.getCapabilities.mockResolvedValue({
      capabilities: [
        { id: 'providers', status: 'ok', setupComplete: true, settingsPath: '/ai/presets' },
        { id: 'network', status: 'ok', setupComplete: true, settingsPath: '/capabilities' },
      ],
    });
    await renderCard('/', { hostSecurityStatus: 'protected' });
    const protectedText = await screen.findByText('Protected');
    expect(protectedText).toHaveClass('text-port-success');
    expect(await screen.findAllByText('Ready')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/settings/security');
  });

  it('classifies Tailscale HTTPS from setupRequired (Optional when false, Action needed when true)', async () => {
    mock.getCapabilities.mockResolvedValue({
      capabilities: [
        { id: 'providers', status: 'unconfigured', setupRequired: true, setupComplete: false, settingsPath: '/ai' },
        { id: 'network', status: 'unconfigured', setupRequired: false, setupComplete: false, settingsPath: '/instances' },
      ],
    });
    await renderCard('/', { hostSecurityStatus: 'protected' });
    expect(await screen.findByText('Optional')).toBeInTheDocument();
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    cleanup();

    mock.getCapabilities.mockResolvedValue({
      capabilities: [
        { id: 'providers', status: 'ok', setupRequired: true, setupComplete: true, settingsPath: '/ai' },
        { id: 'network', status: 'unconfigured', setupRequired: true, setupComplete: false, settingsPath: '/instances' },
      ],
    });
    await renderCard('/', { hostSecurityStatus: 'protected' });
    expect(await screen.findByText('Action needed')).toBeInTheDocument();
    expect(screen.queryByText('Optional')).not.toBeInTheDocument();
  });
});
