import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

// Dashboard imports each domain module directly, not the api barrel (#16813).
vi.mock('../services/apiDashboard.js', () => ({
  getDashboardLayouts: vi.fn(),
  setActiveDashboardLayout: vi.fn(() => Promise.resolve({})),
  saveDashboardLayout: vi.fn(),
}));
vi.mock('../services/apiApps.js', () => ({ getApps: vi.fn(() => Promise.resolve([])) }));
vi.mock('../services/apiSystem.js', () => ({
  getSystemHealth: vi.fn(() => Promise.resolve({
    overallHealth: 'healthy', warnings: [], apps: { online: 2, total: 2 },
    system: {
      uptimeFormatted: '2 days',
      memory: { usagePercent: 62, usedFormatted: '10 GB', totalFormatted: '16 GB' },
      cpu: { usagePercent: 31, cores: 8 },
      disk: { usagePercent: 74, usedFormatted: '370 GB', totalFormatted: '500 GB' },
    },
  })),
}));
vi.mock('../services/apiTribe.js', () => ({
  getTribeCareSummary: vi.fn(() => Promise.resolve({ hasPeople: true })),
}));
vi.mock('../services/apiMessages.js', () => ({ getFeedStats: vi.fn(() => Promise.resolve(null)) }));
vi.mock('../services/apiMeatspace.js', () => ({
  getMeatspaceLoggingStats: vi.fn(() => Promise.resolve(null)),
  getDeathClock: vi.fn(),
}));
vi.mock('../services/apiCalendar.js', () => ({ getCalendarAgenda: vi.fn(() => Promise.resolve(null)) }));
vi.mock('../services/apiBrain.js', () => ({ getBrainOnThisDay: vi.fn(() => Promise.resolve(null)) }));

vi.mock('../services/apiAppShell.js', () => ({
  getInstanceFeatures: vi.fn(() => Promise.resolve({ features: [] })),
  updateNavDomains: vi.fn(),
}));
vi.mock('../components/onboarding/FirstRunCard.jsx', () => ({ default: () => null }));
vi.mock('../components/dashboard/widgets/QuickBrainCapture', () => ({ default: () => <div>Quick capture body</div> }));
vi.mock('../components/dashboard/widgets/TribeCareWidget', () => ({
  default: ({ dashboardState }) => <div>Tribe body {dashboardState?.tribeCare ? 'loaded' : 'pending'}</div>,
}));
vi.mock('../components/dashboard/widgets/CreativeInProgressWidget', () => ({ default: () => <div>Creative projects body</div> }));
vi.mock('../components/dashboard/widgets/ReviewHubCard', () => ({ default: () => <div>Actions body</div> }));
vi.mock('../components/dashboard/builtins/OpenThreadsWidget', () => ({ default: () => <div>Open threads body</div> }));
vi.mock('../components/dashboard/widgets/CosDashboardWidget', () => ({ default: () => <div>Chief of Staff body</div> }));
vi.mock('../components/dashboard/widgets/UpcomingTasksWidget', () => ({ default: () => <div>Upcoming tasks body</div> }));
vi.mock('../components/dashboard/widgets/QuickTaskWidget', () => ({ default: () => <div>Quick task body</div> }));
vi.mock('../components/dashboard/widgets/WhileAwayWidget', () => ({ default: () => <div>While away body</div> }));
vi.mock('../components/dashboard/widgets/DecisionLogWidget', () => ({ default: () => <div>Decision log body</div> }));
vi.mock('../components/dashboard/ActiveProcessingWidget', () => ({ default: () => <div>Active processing body</div> }));
vi.mock('../components/dashboard/widgets/BackupWidget', () => ({ default: () => <div>Backup body</div> }));
vi.mock('../components/dashboard/widgets/NetworkExposureWidget', () => ({ default: () => <div>Network exposure body</div> }));

import * as apiApps from '../services/apiApps.js';
import * as apiDashboard from '../services/apiDashboard.js';
import * as apiSystem from '../services/apiSystem.js';
import * as apiTribe from '../services/apiTribe.js';
import * as apiMessages from '../services/apiMessages.js';
import * as apiMeatspace from '../services/apiMeatspace.js';
import * as apiCalendar from '../services/apiCalendar.js';
import * as apiBrain from '../services/apiBrain.js';

// The page's own calls, merged so the assertions below read as they did against the barrel.
const api = { ...apiApps, ...apiDashboard, ...apiSystem, ...apiTribe, ...apiMessages, ...apiMeatspace, ...apiCalendar, ...apiBrain };
import Dashboard from './Dashboard';
import { getInstanceFeatures, updateNavDomains } from '../services/apiAppShell.js';
import { __resetInstanceFeatureCache, publishInstanceFeatures } from '../hooks/useInstanceFeatures.js';
import { FIRST_RUN_MISSIONS, OPTIONAL_NAV_DOMAIN_IDS, allNavDomainsEnabledMap } from '../lib/firstRunMissions.js';
import { LAYOUT_CACHE_KEY } from '../components/dashboard/dashboardBoot.js';

const LAYOUT = { id: 'mine', name: 'Mine', widgets: ['quick-brain', 'tribe-care', 'system-health'], grid: [] };
const renderPage = () => render(<MemoryRouter><Dashboard /></MemoryRouter>);

describe('Dashboard first paint', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
  });

  it('paints a cached layout and fetches only its streams before the layouts read returns', async () => {
    localStorage.setItem(LAYOUT_CACHE_KEY, JSON.stringify({ layouts: [LAYOUT], activeLayoutId: 'mine' }));
    api.getDashboardLayouts.mockReturnValue(new Promise(() => {}));

    renderPage();

    expect(await screen.findByText('Quick capture body')).toBeInTheDocument();
    expect(await screen.findByText('Tribe body loaded')).toBeInTheDocument();
    expect(api.getTribeCareSummary).toHaveBeenCalledTimes(1);
    expect(api.getApps).not.toHaveBeenCalled();
    expect(api.getFeedStats).not.toHaveBeenCalled();
    // Layout edits wait for the server's copy.
    expect(screen.queryByTitle('Reorder, move and resize widgets')).not.toBeInTheDocument();
  });

  it('mounts and reads personal health widgets only while the health feature is enabled', async () => {
    const { default: socket } = await import('../services/socket');
    const layout = { ...LAYOUT, widgets: ['quick-brain', 'death-clock', 'meatspace-streak'] };
    const result = { layouts: [layout], activeLayoutId: 'mine' };
    localStorage.setItem(LAYOUT_CACHE_KEY, JSON.stringify(result));
    api.getDashboardLayouts.mockResolvedValue(result);
    const disabled = [{ id: 'health', enabled: false }];
    getInstanceFeatures.mockResolvedValueOnce({ features: disabled });
    api.getDeathClock.mockResolvedValue({ deathDate: '2100-01-01T00:00:00.000Z' });
    api.getMeatspaceLoggingStats.mockResolvedValueOnce({ totalLogged: 4, currentStreak: 2 });

    renderPage();
    expect(await screen.findByText('Quick capture body')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Dashboard layout: Mine' })).toBeInTheDocument();
    expect(api.getDeathClock).not.toHaveBeenCalled();
    expect(api.getMeatspaceLoggingStats).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Estimated Time Remaining' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Health Logging' })).not.toBeInTheDocument();

    act(() => publishInstanceFeatures([{ id: 'health', enabled: true }]));
    expect(await screen.findByRole('heading', { name: 'Estimated Time Remaining' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Health Logging' })).toBeInTheDocument();
    expect(api.getDeathClock).toHaveBeenCalledTimes(1);
    expect(api.getMeatspaceLoggingStats).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTitle('Reorder, move and resize widgets'));
    act(() => publishInstanceFeatures(disabled));
    expect(screen.queryByRole('heading', { name: 'Estimated Time Remaining' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Health Logging' })).not.toBeInTheDocument();
    await act(async () => { socket.emit('meatspace:death-clock:changed'); });
    expect(api.getDeathClock).toHaveBeenCalledTimes(1);
    expect(api.getMeatspaceLoggingStats).toHaveBeenCalledTimes(1);
  });

  it('holds data reads until the first layouts read lands, then caches it', async () => {
    let resolveLayouts;
    api.getDashboardLayouts.mockReturnValue(new Promise((resolve) => { resolveLayouts = resolve; }));

    renderPage();
    await act(async () => {});
    expect(api.getSystemHealth).not.toHaveBeenCalled();
    expect(api.getTribeCareSummary).not.toHaveBeenCalled();

    await act(async () => resolveLayouts({ layouts: [LAYOUT], activeLayoutId: 'mine' }));

    expect(await screen.findByText('Quick capture body')).toBeInTheDocument();
    await waitFor(() => expect(api.getTribeCareSummary).toHaveBeenCalledTimes(1));
    expect(api.getSystemHealth).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('meter', { name: 'Memory use' })).toHaveAttribute('aria-valuetext', '62%');
    expect(screen.getByRole('meter', { name: 'CPU use' })).toHaveAttribute('aria-valuenow', '31');
    expect(screen.getByRole('meter', { name: 'Root disk use' })).toHaveAttribute('aria-valuenow', '74');
    expect(JSON.parse(localStorage.getItem(LAYOUT_CACHE_KEY))).toEqual({ layouts: [LAYOUT], activeLayoutId: 'mine' });
    expect(screen.getByTitle('Reorder, move and resize widgets')).toBeInTheDocument();
  });

  it('updates the health widget from readiness events', async () => {
    const { default: socket } = await import('../services/socket');
    api.getDashboardLayouts.mockResolvedValue({ layouts: [LAYOUT], activeLayoutId: 'mine' });
    renderPage();
    expect(await screen.findByText('All running')).toBeInTheDocument();

    const previous = await api.getSystemHealth.mock.results[0].value;
    api.getSystemHealth.mockResolvedValueOnce({
      ...previous, apps: { online: 1, total: 2, stopped: 1 },
    });
    await act(async () => { socket.emit('system:health:changed'); });
    expect(screen.getByText('1 stopped')).toBeInTheDocument();
  });

  it('does not read health for a layout without a health consumer', async () => {
    api.getDashboardLayouts.mockResolvedValue({
      layouts: [{ ...LAYOUT, widgets: ['quick-brain'] }], activeLayoutId: 'mine',
    });
    renderPage();
    expect(await screen.findByText('Quick capture body')).toBeInTheDocument();
    expect(api.getSystemHealth).not.toHaveBeenCalled();
    expect(screen.queryByText('Checking server')).not.toBeInTheDocument();
  });

  it('reports server health as text before and after the first health read', async () => {
    api.getDashboardLayouts.mockResolvedValue({ layouts: [LAYOUT], activeLayoutId: 'mine' });
    api.getSystemHealth.mockRejectedValueOnce(new Error('Offline'));

    renderPage();

    expect(screen.getByText('Checking server')).toHaveAttribute('role', 'status');
    expect(await screen.findByText('Server offline')).toHaveAttribute('role', 'status');
  });

  it('transitions out of Checking server once other Dashboard reads succeed while health is still loading', async () => {
    let resolveHealth;
    api.getDashboardLayouts.mockResolvedValue({ layouts: [LAYOUT], activeLayoutId: 'mine' });
    api.getSystemHealth.mockImplementationOnce(() => new Promise((resolve) => { resolveHealth = resolve; }));

    renderPage();

    expect(screen.getByText('Checking server')).toHaveAttribute('role', 'status');
    expect(await screen.findByText('Server connected')).toHaveAttribute('role', 'status');
    expect(screen.queryByText('Checking server')).not.toBeInTheDocument();

    await act(async () => resolveHealth({
      overallHealth: 'healthy',
      warnings: [],
      apps: { online: 1, total: 1 },
      system: {
        uptimeFormatted: '2 days',
        memory: { usagePercent: 62, usedFormatted: '10 GB', totalFormatted: '16 GB' },
        cpu: { usagePercent: 31, cores: 8 },
        disk: { usagePercent: 74, usedFormatted: '370 GB', totalFormatted: '500 GB' },
      },
    }));
    expect(await screen.findByText('Server online')).toHaveAttribute('role', 'status');
  });

  it('transitions cleanly to Health check delayed when initial reads stay pending past the threshold', async () => {
    vi.useFakeTimers();
    let view;
    try {
      api.getDashboardLayouts.mockReturnValueOnce(new Promise(() => {}));
      view = renderPage();

      expect(screen.getByText('Checking server')).toHaveAttribute('role', 'status');
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(screen.getByText('Health check delayed')).toHaveAttribute('role', 'status');
      expect(screen.queryByText('Checking server')).not.toBeInTheDocument();
    } finally {
      view?.unmount();
      vi.useRealTimers();
    }
  });

  it('recovers a failed layouts read through Retry and restores picker focus on Escape', async () => {
    api.getDashboardLayouts
      .mockRejectedValueOnce(new Error('Layout read failed'))
      .mockResolvedValueOnce({ layouts: [LAYOUT], activeLayoutId: 'mine' });
    renderPage();

    expect(await screen.findByText('Layouts: Layout read failed')).toBeInTheDocument();
    const retry = screen.getByRole('button', { name: 'Retry' });
    // The error can paint before the failed request clears its loading state.
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);
    const picker = await screen.findByRole('button', { name: 'Dashboard layout: Mine' });
    expect(screen.queryByText('Layouts: Layout read failed')).not.toBeInTheDocument();
    expect(await screen.findByText('Server online')).toHaveAttribute('role', 'status');

    fireEvent.click(picker);
    const menu = screen.getByRole('group', { name: 'Dashboard layout menu' });
    const choice = within(menu).getByRole('button', { name: 'Mine' });
    choice.focus();
    const onWindowKey = vi.fn();
    window.addEventListener('keydown', onWindowKey, { once: true });
    try {
      fireEvent.keyDown(choice, { key: 'Escape' });
      expect(onWindowKey).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', onWindowKey);
    }
    expect(picker).toHaveFocus();
    expect(picker).toHaveAttribute('aria-expanded', 'false');
    expect(menu).not.toBeInTheDocument();
  });

  describe('apps read states', () => {
    const APPS_LAYOUT = { id: 'mine', name: 'Mine', widgets: ['apps', 'quick-stats'], grid: [] };
    const app = { id: 'a1', name: 'Alpha', overallStatus: 'online', archived: false };
    beforeEach(() => {
      api.getDashboardLayouts.mockResolvedValue({ layouts: [APPS_LAYOUT], activeLayoutId: 'mine' });
    });

    it('offers Retry on a failed first read, never the empty CTA or zero counts, and recovers on retry', async () => {
      api.getApps.mockRejectedValueOnce(new Error('503 down')).mockResolvedValueOnce([app]);
      renderPage();

      await waitFor(() => expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(2));
      const retries = screen.getAllByRole('button', { name: 'Retry' });
      expect(screen.queryByText('No apps registered')).not.toBeInTheDocument();
      expect(screen.queryByText('Add App')).not.toBeInTheDocument();
      expect(screen.queryByText('Total Apps')).not.toBeInTheDocument();
      expect(screen.getAllByText('503 down')).toHaveLength(2);

      const callsBefore = api.getSystemHealth.mock.calls.length;
      await act(async () => retries[0].click());
      expect(await screen.findByText('Alpha')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
      expect(api.getApps).toHaveBeenCalledTimes(2);
      expect(api.getSystemHealth).toHaveBeenCalledTimes(callsBefore);
    });

    it('renders app tiles and counts from the base apps request, without the quality audit', async () => {
      api.getApps.mockResolvedValue([app]);
      renderPage();
      expect(await screen.findByText('Alpha')).toBeInTheDocument();
      expect(screen.getByText('Total Apps')).toBeInTheDocument();
      expect(api.getApps).toHaveBeenCalledWith({ silent: true });
    });

    it('still shows the first-app action for a genuinely empty result', async () => {
      api.getApps.mockResolvedValue([]);
      renderPage();
      expect(await screen.findByText('No apps registered')).toBeInTheDocument();
      expect(screen.getByText('Add App')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });

    it('keeps loaded apps and offers one Retry when a later refresh fails', async () => {
      const { default: socket } = await import('../services/socket');
      api.getApps.mockResolvedValueOnce([app]).mockRejectedValueOnce(new Error('refresh failed'));
      renderPage();
      expect(await screen.findByText('Alpha')).toBeInTheDocument();

      await act(async () => { socket.emit('apps:changed'); });
      expect(await screen.findByText('refresh failed')).toBeInTheDocument();
      expect(screen.getByText('Alpha')).toBeInTheDocument();
      expect(screen.getByText('Total Apps')).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
    });
  });
});

describe('Dashboard Arrange unsaved-changes guard', () => {
  const GRID_LAYOUT = {
    ...LAYOUT,
    widgets: ['quick-brain', 'tribe-care'],
    grid: [
      { id: 'quick-brain', x: 0, w: 4, order: 0, h: 2 },
      { id: 'tribe-care', x: 0, w: 4, order: 1, h: 2 },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    api.getDashboardLayouts.mockResolvedValue({ layouts: [GRID_LAYOUT], activeLayoutId: 'mine' });
    // jsdom measures every element as 0 wide, which the grid reads as mobile
    // (no free-form move handles).
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 1200, height: 800, top: 0, left: 0, right: 1200, bottom: 800, x: 0, y: 0 });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('cancels an untouched Arrange session without a prompt', async () => {
    renderPage();
    fireEvent.click(await screen.findByTitle('Reorder, move and resize widgets'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Discard your unsaved widget arrangement?')).not.toBeInTheDocument();
    expect(screen.getByTitle('Reorder, move and resize widgets')).toBeInTheDocument();
  });

  it('keeps the keyboard between Arrange, Cancel and Save layout (#25938)', async () => {
    const user = userEvent.setup();
    api.saveDashboardLayout.mockResolvedValue({ layouts: [GRID_LAYOUT], activeLayoutId: 'mine' });
    renderPage();
    (await screen.findByRole('button', { name: 'Arrange' })).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Arrange' })).toHaveFocus();
    await user.keyboard('{Enter}');
    screen.getByRole('button', { name: 'Save layout' }).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Arrange' })).toHaveFocus());
  });

  it('asks before Cancel and a router exit discard a moved widget', async () => {
    renderPage();
    fireEvent.click(await screen.findByTitle('Reorder, move and resize widgets'));
    const handle = (await screen.findAllByLabelText(/^Move /))[0];
    handle.focus();
    fireEvent.keyDown(handle, { key: 'Enter' });
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    fireEvent.keyDown(handle, { key: 'Enter' });

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Discard your unsaved widget arrangement?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByText('Discard your unsaved widget arrangement?')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dashboard view options' }));
    fireEvent.click(screen.getByRole('link', { name: 'Ambient' }));
    expect(screen.getByText('Discard your unsaved widget arrangement?')).toBeInTheDocument();
  });

  it('groups Dock view and Ambient inside the View menu and restores focus on Escape', async () => {
    renderPage();
    expect(await screen.findByTitle('Reorder, move and resize widgets')).toBeInTheDocument();

    const viewTrigger = screen.getByRole('button', { name: 'Dashboard view options' });
    expect(screen.queryByRole('link', { name: 'Ambient' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dock view' })).not.toBeInTheDocument();

    fireEvent.click(viewTrigger);
    const viewMenu = screen.getByRole('group', { name: 'Dashboard view menu' });
    const dockBtn = within(viewMenu).getByRole('button', { name: 'Dock view' });
    const ambientLink = within(viewMenu).getByRole('link', { name: 'Ambient' });
    expect(dockBtn).toBeInTheDocument();
    expect(ambientLink).toHaveAttribute('href', '/ambient');

    dockBtn.focus();
    fireEvent.keyDown(dockBtn, { key: 'Escape' });
    expect(viewMenu).not.toBeInTheDocument();
    expect(viewTrigger).toHaveFocus();
    expect(viewTrigger).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('Dashboard navDomain filtering', () => {
  const domainsForMission = (missionId) => {
    const mission = FIRST_RUN_MISSIONS.find((entry) => entry.id === missionId);
    return OPTIONAL_NAV_DOMAIN_IDS.map((id) => ({
      id,
      label: id,
      enabled: mission.domains.includes(id),
    }));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
  });

  it('filters Creative studio to studio widgets, shows filter notice strip, and restores all sections in one click', async () => {
    const studioLayout = {
      id: 'studio',
      name: 'Studio',
      builtIn: true,
      widgets: ['creative-in-progress', 'open-threads', 'actions'],
      grid: [],
    };
    api.getDashboardLayouts.mockResolvedValue({ layouts: [studioLayout], activeLayoutId: 'studio' });
    getInstanceFeatures.mockResolvedValueOnce({
      features: [],
      domains: domainsForMission('creative-studio'),
    });
    const allEnabledDomains = OPTIONAL_NAV_DOMAIN_IDS.map((id) => ({ id, label: id, enabled: true }));
    updateNavDomains.mockResolvedValueOnce({
      features: [],
      domains: allEnabledDomains,
    });

    renderPage();

    expect(await screen.findByText('Creative projects body')).toBeInTheDocument();
    expect(screen.getByText('Actions body')).toBeInTheDocument();
    expect(screen.queryByText('Open threads body')).not.toBeInTheDocument();
    expect(screen.getByText(/Dashboard filtered to/)).toBeInTheDocument();
    expect(screen.getByText('Creative studio')).toBeInTheDocument();
    expect(screen.getByText(/1 widget from hidden sections is hidden/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Settings → Features' })).toHaveAttribute('href', '/settings/features');

    fireEvent.click(screen.getByRole('button', { name: 'Show all sections' }));

    await waitFor(() => {
      expect(updateNavDomains).toHaveBeenCalledWith(allNavDomainsEnabledMap(), { silent: true });
    });
    expect(await screen.findByText('Open threads body')).toBeInTheDocument();
    expect(screen.queryByText(/Dashboard filtered to/)).not.toBeInTheDocument();
  });

  it('filters cos out of ops for Run my machines while keeping machine monitoring widgets', async () => {
    const opsLayout = {
      id: 'ops',
      name: 'Ops',
      builtIn: true,
      widgets: ['system-health', 'active-processing', 'network-exposure', 'cos', 'backup', 'apps', 'quick-stats'],
      grid: [],
    };
    api.getDashboardLayouts.mockResolvedValue({ layouts: [opsLayout], activeLayoutId: 'ops' });
    api.getApps.mockResolvedValue([{ id: 'a1', name: 'Alpha', overallStatus: 'online', archived: false }]);
    getInstanceFeatures.mockResolvedValueOnce({
      features: [],
      domains: domainsForMission('run-my-machines'),
    });

    renderPage();

    expect(await screen.findByText('Active processing body')).toBeInTheDocument();
    expect(screen.getByText('Backup body')).toBeInTheDocument();
    expect(screen.getByText('Network exposure body')).toBeInTheDocument();
    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    expect(screen.getByText('Total Apps')).toBeInTheDocument();
    expect(screen.queryByText('Chief of Staff body')).not.toBeInTheDocument();
    expect(screen.getByText(/1 widget from hidden sections is hidden/)).toBeInTheDocument();
  });

  it('shows all Delegate work widgets on agent-watch with no hidden filter strip', async () => {
    const agentWatchLayout = {
      id: 'agent-watch',
      name: 'Agent Watch',
      builtIn: true,
      widgets: ['actions', 'cos', 'while-away', 'system-health', 'decision-log'],
      grid: [],
    };
    api.getDashboardLayouts.mockResolvedValue({ layouts: [agentWatchLayout], activeLayoutId: 'agent-watch' });
    getInstanceFeatures.mockResolvedValueOnce({
      features: [],
      domains: domainsForMission('delegate-work'),
    });

    renderPage();

    expect(await screen.findByText('Actions body')).toBeInTheDocument();
    expect(screen.getByText('Chief of Staff body')).toBeInTheDocument();
    expect(screen.getByText('While away body')).toBeInTheDocument();
    expect(screen.getByText('Decision log body')).toBeInTheDocument();
    expect(screen.queryByText(/hidden sections/)).not.toBeInTheDocument();
  });

  it('hides cos, upcoming-tasks, and quick-task on daily-focus for Personal knowledge', async () => {
    const dailyFocusLayout = {
      id: 'daily-focus',
      name: 'Daily Focus',
      builtIn: true,
      widgets: ['actions', 'quick-brain', 'upcoming-tasks', 'quick-task', 'cos', 'system-health'],
      grid: [],
    };
    api.getDashboardLayouts.mockResolvedValue({ layouts: [dailyFocusLayout], activeLayoutId: 'daily-focus' });
    getInstanceFeatures.mockResolvedValueOnce({
      features: [],
      domains: domainsForMission('personal-knowledge'),
    });

    renderPage();

    expect(await screen.findByText('Actions body')).toBeInTheDocument();
    expect(screen.getByText('Quick capture body')).toBeInTheDocument();
    expect(screen.queryByText('Chief of Staff body')).not.toBeInTheDocument();
    expect(screen.queryByText('Upcoming tasks body')).not.toBeInTheDocument();
    expect(screen.queryByText('Quick task body')).not.toBeInTheDocument();
    expect(screen.getByText(/3 widgets from hidden sections are hidden/)).toBeInTheDocument();
  });

  it('skips optional dashboardState stream fetches for widgets hidden by navDomains', async () => {
    const gatedLayout = {
      id: 'everything',
      name: 'Everything',
      builtIn: true,
      widgets: ['actions', 'tribe-care', 'feeds', 'today-agenda', 'on-this-day', 'meatspace-streak'],
      grid: [],
    };
    api.getDashboardLayouts.mockResolvedValue({ layouts: [gatedLayout], activeLayoutId: 'everything' });
    getInstanceFeatures.mockResolvedValueOnce({
      features: [{ id: 'health', enabled: true }],
      domains: domainsForMission('creative-studio'),
    });

    renderPage();

    expect(await screen.findByText('Actions body')).toBeInTheDocument();
    expect(api.getTribeCareSummary).not.toHaveBeenCalled();
    expect(api.getFeedStats).not.toHaveBeenCalled();
    expect(api.getCalendarAgenda).not.toHaveBeenCalled();
    expect(api.getBrainOnThisDay).not.toHaveBeenCalled();
    expect(api.getMeatspaceLoggingStats).not.toHaveBeenCalled();
  });

  it('asks for the feeds stream as an optional operator read, so a refused device gets no toast', async () => {
    const feedsLayout = {
      id: 'feeds-only',
      name: 'Feeds',
      builtIn: true,
      widgets: ['actions', 'feeds'],
      grid: [],
    };
    api.getDashboardLayouts.mockResolvedValue({ layouts: [feedsLayout], activeLayoutId: 'feeds-only' });

    renderPage();

    expect(await screen.findByText('Actions body')).toBeInTheDocument();
    await waitFor(() => expect(api.getFeedStats).toHaveBeenCalledWith({ silent: true, hostControlOptional: true }));
  });

  it('fails open and renders widgets when instance features and domains fail to load', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      api.getDashboardLayouts.mockResolvedValue({ layouts: [LAYOUT], activeLayoutId: 'mine' });
      getInstanceFeatures.mockRejectedValueOnce(new Error('network error'));

      renderPage();

      expect(await screen.findByText('Quick capture body')).toBeInTheDocument();
      expect(await screen.findByText('Tribe body loaded')).toBeInTheDocument();
      expect(screen.queryByText(/hidden sections/)).not.toBeInTheDocument();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('shows empty filtered-layout recovery actions when all widgets in a layout belong to hidden domains', async () => {
    const focusLayout = {
      id: 'focus',
      name: 'Focus',
      builtIn: true,
      widgets: ['quick-task', 'upcoming-tasks', 'cos'],
      grid: [],
    };
    api.getDashboardLayouts.mockResolvedValue({ layouts: [focusLayout], activeLayoutId: 'focus' });
    getInstanceFeatures.mockResolvedValueOnce({
      features: [],
      domains: domainsForMission('creative-studio'),
    });

    renderPage();

    expect(await screen.findByText(/All 3 widgets in this layout are hidden because their sidebar sections are hidden/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show all sections' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit layouts…' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Settings → Features' })).toHaveAttribute('href', '/settings/features');
  });
});
