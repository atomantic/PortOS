import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from '../lib/router/index.js';

// One file rather than three, because the assertion is a single cross-page
// contract: a tab body's lazy chunk arriving late must reserve the region's
// shape, not drop a centered BrailleSpinner into a tall empty box (#4147).
// Brain / Goals / DigitalTwin all need the same scaffolding (router param, a
// resolved data fetch, and a tab child that is still suspended), so splitting
// it three ways would be the same 40 lines of mocks copied three times.

// A lazily-imported tab body that never finishes rendering: throwing a promise
// that never settles is exactly what a still-downloading chunk does to React,
// so the page stays parked on its Suspense fallback.
// (`vi.mock` factories are hoisted above the module body, so each one builds
// its own suspending component rather than closing over a shared const.)
vi.mock('../components/brain/tabs/InboxTab', () => ({
  default: () => { throw new Promise(() => {}); },
}));
vi.mock('../components/goals/GoalsTreeView', () => ({
  default: () => { throw new Promise(() => {}); },
}));
vi.mock('../components/digital-twin/tabs/OverviewTab', () => ({
  default: () => { throw new Promise(() => {}); },
}));
vi.mock('../components/settings/CredentialsTab', () => ({
  default: () => { throw new Promise(() => {}); },
}));
vi.mock('../components/cos/tabs/ScheduleTab', () => ({
  default: () => { throw new Promise(() => {}); },
}));
vi.mock('../components/meatspace/tabs/OverviewTab', () => ({
  default: () => { throw new Promise(() => {}); },
}));
vi.mock('../components/github/GitHubAccountsTab', () => ({
  default: () => { throw new Promise(() => {}); },
}));
vi.mock('../components/apps/tabs/IssuesTab', () => ({
  default: () => { throw new Promise(() => {}); },
}));
vi.mock('../components/dashboard/DashboardDockView.jsx', () => ({
  default: () => { throw new Promise(() => {}); },
}));
vi.mock('../components/onboarding/FirstRunCard.jsx', () => ({
  default: () => null,
}));
vi.mock('../hooks/useContainerWidth.js', () => ({
  default: () => [() => {}, 1280],
}));
vi.mock('../services/apiApps.js', () => ({
  getApp: vi.fn(() => Promise.resolve({ id: 'app-1', name: 'Test App', overallStatus: 'online', type: 'node', repoPath: '/tmp/test' })),
  getApps: vi.fn(() => Promise.resolve([])),
  getAppViteHostStatus: vi.fn(() => Promise.resolve(null)),
  launchNativeApp: vi.fn(),
  buildApp: vi.fn(),
  fixAppViteHosts: vi.fn(),
}));
vi.mock('../services/apiDashboard.js', () => ({
  getDashboardLayouts: vi.fn(() => Promise.resolve({
    layouts: [{
      id: 'default',
      name: 'Default',
      widgets: ['apps'],
    }],
    activeLayoutId: 'default',
  })),
  saveDashboardLayout: vi.fn(),
  deleteDashboardLayout: vi.fn(),
  setActiveDashboardLayout: vi.fn(),
}));
vi.mock('../services/apiSystem.js', () => ({
  getSystemHealth: vi.fn(() => Promise.resolve({ status: 'ok' })),
  getSettings: vi.fn(() => Promise.resolve({ onboardingDismissed: true })),
}));
vi.mock('../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: false },
}));
vi.mock('../components/cos/useCosPageData', () => ({
  default: vi.fn(() => ({
    loading: false,
    status: { running: true, paused: false, config: {} },
    statusReadFailed: false,
    agentState: 'idle',
    insights: [],
    tasks: {},
    agents: [],
    agentsLoaded: true,
    liveOutputs: {},
    providers: [],
    providersLoaded: true,
    apps: [],
    learningDurations: {},
    fetchData: vi.fn(),
    fetchQueue: vi.fn(),
    setAvatarStyle: vi.fn(),
    handleForceEvaluate: vi.fn(),
    handleTaskUnblocked: vi.fn(),
    handleTaskDeleted: vi.fn(),
    handleUserTaskAdded: vi.fn(),
  })),
}));
vi.mock('../components/cos/CosAgentPanel', () => ({
  default: () => null,
  CosStatusPlaceholder: () => null,
}));
vi.mock('../hooks/useAvatarCapabilities', async (importOriginal) => ({
  ...(await importOriginal()),
  useAvatarCapabilities: () => ({ records: [] }),
}));

vi.mock('../services/apiBrain.js', () => ({
  getBrainSummary: vi.fn(() => Promise.resolve({ counts: {}, needsReview: 0 })),
  getBrainSettings: vi.fn(() => Promise.resolve({})),
}));
vi.mock('../services/apiDigitalTwin.js', () => ({
  getDigitalTwinStatus: vi.fn(() => Promise.resolve({ healthScore: 50, documentCount: 0, enabledDocuments: 0 })),
  getDigitalTwinSettings: vi.fn(() => Promise.resolve({})),
}));
vi.mock('../services/apiGoals.js', () => ({
  getGoalsTree: vi.fn(() => Promise.resolve({ flat: [], tree: [] })),
}));
// useInstanceFeatures reads apiAppShell.js directly (#16562); the barrel mock above
// never provided getInstanceFeatures, so keep the hook on its fail-open path.
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn(() => Promise.reject(new Error('features unavailable'))),
}));

const renderAt = async (path, routePath, Page) => {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={routePath} element={<Page />} />
      </Routes>
    </MemoryRouter>
  );
  // The first-paint skeleton and the Suspense fallback are both `role=status`,
  // so wait for the fallback's specific label before asserting on it.
  return waitFor(() => expect(screen.getAllByRole('status').length).toBeGreaterThan(0));
};

describe('tab-body Suspense fallbacks reserve a skeleton, not a spinner (#4147)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Brain reserves the tab region while the tab chunk is still loading', async () => {
    const { default: Brain } = await import('./Brain');
    await renderAt('/brain/inbox', '/brain/:tab', Brain);

    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Loading brain section' })).toBeInTheDocument()
    );
    // The BrailleSpinner renders its frames as text; a skeleton reserves boxes.
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('Goals reserves the tree region while the tree chunk is still loading', async () => {
    const { default: Goals } = await import('./Goals');
    await renderAt('/goals/tree', '/goals/:tab', Goals);

    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Loading goal tree' })).toBeInTheDocument()
    );
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('DigitalTwin reserves the section region while the section chunk is still loading', async () => {
    const { default: DigitalTwin } = await import('./DigitalTwin');
    await renderAt('/digital-twin/overview', '/digital-twin/:tab', DigitalTwin);

    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Loading digital twin section' })).toBeInTheDocument()
    );
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('Settings reserves the tab region while a lazy tab chunk is still loading', async () => {
    const { default: Settings } = await import('./Settings');
    await renderAt('/settings/credentials', '/settings/:tab', Settings);

    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Loading settings tab' })).toBeInTheDocument()
    );
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('ChiefOfStaff reserves the tab region while a lazy tab chunk is still loading', async () => {
    const { default: ChiefOfStaff } = await import('./ChiefOfStaff');
    await renderAt('/cos/schedule', '/cos/:tab', ChiefOfStaff);

    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Loading schedule' })).toBeInTheDocument()
    );
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('MeatSpace reserves the tab region while a lazy tab chunk is still loading', async () => {
    const { default: MeatSpace } = await import('./MeatSpace');
    await renderAt('/meatspace/overview', '/meatspace/:tab', MeatSpace);

    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Loading health section' })).toBeInTheDocument()
    );
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('GitHub reserves the tab region while a lazy tab chunk is still loading', async () => {
    const { default: GitHub } = await import('./GitHub');
    await renderAt('/github/accounts', '/github/:tab', GitHub);

    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Loading GitHub view' })).toBeInTheDocument()
    );
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('AppDetailView reserves the tab region while a lazy tab chunk is still loading', async () => {
    const { default: AppDetailView } = await import('../components/apps/AppDetailView');
    await renderAt('/apps/app-1/issues', '/apps/:appId/:tab', AppDetailView);

    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Loading app tab' })).toBeInTheDocument()
    );
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('Dashboard reserves the dock region while DashboardDockView chunk is still loading', async () => {
    window.localStorage.setItem('portos.dashboard.viewMode', 'dock');
    try {
      const { default: Dashboard } = await import('./Dashboard');
      await renderAt('/', '/', Dashboard);

      await waitFor(() =>
        expect(screen.getByRole('status', { name: 'Loading dashboard dock' })).toBeInTheDocument()
      );
      expect(document.querySelector('.animate-pulse')).toBeTruthy();
    } finally {
      window.localStorage.removeItem('portos.dashboard.viewMode');
    }
  });
});
