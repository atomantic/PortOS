import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from '../../lib/router/index.js';

const { socketHandlers, handlersFor } = vi.hoisted(() => {
  const socketHandlers = new Map();
  return { socketHandlers, handlersFor: event => socketHandlers.get(event) ?? new Set() };
});
const emitSocket = (event, payload) => handlersFor(event).forEach(handler => handler(payload));

vi.mock('../../services/apiApps.js', async importOriginal => ({
  ...await importOriginal(),
  getApp: vi.fn(),
  getAppViteHostStatus: vi.fn().mockResolvedValue(null),
  fixAppViteHosts: vi.fn(),
  launchNativeApp: vi.fn(),
  buildApp: vi.fn(),
  stopApp: vi.fn(),
}));
vi.mock('../../services/apiDockerContainment.js', () => ({
  getAppSandboxStatus: vi.fn(async () => ({ sandboxed: false, docker: { ready: false, message: '' }, otherOwner: null })),
}));
vi.mock('../../services/apiCommands.js', async importOriginal => ({
  ...await importOriginal(),
  getProcessesList: vi.fn(),
}));
// The optimizer card owns its own fetch; this suite covers the detail view, not that card.
vi.mock('./AppAutomationOptimizerCard', () => ({ default: () => null }));
vi.mock('../../services/socket', () => ({
  default: {
    emit: vi.fn(),
    on: (event, handler) => {
      const handlers = handlersFor(event);
      handlers.add(handler);
      socketHandlers.set(event, handlers);
    },
    off: (event, handler) => handlersFor(event).delete(handler),
  },
}));

import { getApp, getAppViteHostStatus, fixAppViteHosts, launchNativeApp, buildApp, stopApp } from '../../services/apiApps.js';
import { getProcessesList } from '../../services/apiCommands.js';
import AppDetailView, { APP_DETAIL_TAB_ICONS } from './AppDetailView';
import { APP_DETAIL_TABS } from './constants';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import { PORTOS_APP_ID } from '../../lib/appIdentity.js';
import { PROCESS_COPY } from '../../../../server/lib/ui/copyGlossary.js';

const APP = {
  id: 'app-1',
  name: 'Example App',
  type: 'static',
  repoPath: '/mock/example-app',
  pm2ProcessNames: [],
  processes: [],
};

const FULL_APP = { ...APP, id: PORTOS_APP_ID, hasSubmodules: true };
const APP_IDS = new Set([APP.id, 'app-2', PORTOS_APP_ID]);
const APP_READS = {
  agents: { agents: [] },
  'claim-reviewers': { reviewers: [] },
  documents: { documents: [] },
  issues: { issues: [], reason: 'no-open-issues' },
  'lane-health': { lanes: [] },
  'launch-videos': { videos: [] },
  'pull-requests': { pullRequests: [], reason: 'no-open-pull-requests' },
  'quality-history': { history: [] },
  'reference-repos': { referenceRepos: [] },
  'repository-sources': { sources: [] },
  'sprite-bindings': { bindings: [] },
  'task-types': { taskTypeOverrides: {} },
  'vite-host-check': { hostAllowed: true },
  'work-tracker': { resolved: 'github' },
};

const API_READS = {
  '/api/apps': [APP, FULL_APP],
  '/api/code-review/defaults': { reviewers: [], optionalReviewers: [] },
  '/api/cos': { paused: false },
  '/api/cos/jobs': { jobs: [] },
  '/api/cos/schedule': { tasks: {} },
  '/api/cos/schedule/maintenance-runs': { runs: [] },
  '/api/cos/templates/popular': { templates: [] },
  '/api/datadog/instances': { instances: {} },
  '/api/git/submodules/status': { submodules: [], defaultBranch: 'main' },
  '/api/instances/assignable': { instances: [] },
  '/api/jira/instances': { instances: {} },
  '/api/local-llm/status': { ollama: { models: [] }, lmstudio: { models: [] } },
  '/api/local-llm/tool-use-models': { models: [] },
  '/api/providers': { providers: [] },
  '/api/settings': {},
  '/api/stitch-browser': { featureEnabled: false, browser: { connected: false }, cli: { signedIn: false }, entries: [], running: [] },
  '/api/settings/orchestration-profiles': { profiles: [] },
  '/api/update/auto': { enabled: false },
  '/api/update/browser': { updateAvailable: false },
  '/api/update/status': { currentVersion: '1.0.0', updateAvailable: false },
};

// Git's local discovery endpoints accept the checkout path in a POST body.
const GIT_READS = {
  '/api/git/branches': { branches: [] },
  '/api/git/info': { isRepo: false },
  '/api/git/remote-branches': { branches: [] },
};

const FEATURES = ['datadog', 'jira'];
const enabledFeatures = () => FEATURES.map(id => ({ id, enabled: true }));
let features;
let stitchStatus;
let stitchReads;
beforeEach(() => {
  __resetInstanceFeatureCache();
  features = enabledFeatures();
  stitchStatus = API_READS['/api/stitch-browser'];
  stitchReads = [];
  getProcessesList.mockResolvedValue([]);
  const unhandledFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (url, options) => {
    const target = new URL(url, 'https://example.com');
    const { pathname } = target;
    const method = options?.method ?? 'GET';
    if (target.origin === 'https://example.com' && method === 'GET') {
      if (pathname === '/api/settings/features') return Response.json({ features });
      if (pathname === '/api/update/node-runtime') return new Response(null, { status: 204 });
      if (pathname === '/api/stitch-browser') return Response.json(stitchStatus);
      if (Object.hasOwn(API_READS, pathname)) return Response.json(API_READS[pathname]);
      const appRead = pathname.match(/^\/api\/apps\/([^/]+)\/([^/]+)$/);
      if (appRead && APP_IDS.has(appRead[1]) && Object.hasOwn(APP_READS, appRead[2])) {
        return Response.json(APP_READS[appRead[2]]);
      }
    }
    if (target.origin === 'https://example.com' && pathname.startsWith('/api/stitch-browser/')) {
      stitchReads.push([method, pathname, options?.body]);
      if (method === 'POST' && pathname === '/api/stitch-browser/apps/app-1/discover') return Response.json({
        workspaces: [{ workspaceId: 'example', label: 'Example workspace', repository: 'example/repo', repoSlug: 'repo',
          loops: [{ loopId: 'existing', loopName: 'Existing remote loop', nativeMode: 'CREATE_SUGGESTIONS' }] }],
      });
      throw new Error('Unexpected Stitch mutation from a read-only view');
    }
    if (target.origin === 'https://example.com' && method === 'POST' && Object.hasOwn(GIT_READS, pathname)) {
      return Response.json(GIT_READS[pathname]);
    }
    return unhandledFetch(url, options);
  });
});
afterEach(async () => {
  // A lazy tab's content can be visible before its children's mount effects run.
  // Settle those reads while this test still owns the transport.
  try {
    await act(async () => {});
  } finally {
    cleanup();
    vi.unstubAllGlobals();
  }
});

const TAB_CONTENT = {
  automation: 'Scheduled Task Options',
  datadog: 'DataDog monitoring is not configured for this app.',
  documents: 'No documents found',
  git: /Not a git repository/,
  issues: 'No open issues on this tracker.',
  'pull-requests': 'No open pull requests or merge requests.',
  jira: 'JIRA Configuration',
  'launch-video': 'Launch videos',
  processes: PROCESS_COPY.noProcessesFound,
  quality: 'Quality: not assessed',
  references: 'No reference repos configured.',
  stitch: 'No local automation configured.',
  submodules: 'No git submodules found in this repository.',
  tasks: 'Recent Agent Tasks',
  update: 'Current Version',
};

function LocationProbe() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  return <>
    <output data-testid="location">{pathname}{search}</output>
    <button onClick={() => navigate('/apps/app-2/overview')}>View second app</button>
  </>;
}

function renderDetail(initialEntry = '/apps/app-1/overview') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationProbe />
      <Routes>
        <Route path="/apps/:appId/:tab" element={<AppDetailView />} />
        <Route path="/apps" element={<div>Apps index</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

const appNav = () => screen.getByRole('navigation', { name: 'App sections' });
const appNavOptions = () => [...appNav().querySelectorAll('optgroup option')].map(option => option.value);

async function selectAppTab(id) {
  const tab = APP_DETAIL_TABS.find(entry => entry.id === id);
  const inline = within(appNav()).queryByRole('link', { name: tab.label, exact: true });
  if (inline) {
    await act(async () => fireEvent.click(inline));
    return;
  }
  fireEvent.click(within(appNav()).getByRole('button', { name: tab.navGroup }));
  const item = await screen.findByRole('menuitem', { name: tab.label, exact: true });
  await act(async () => fireEvent.click(item));
}

it('opens the app Stitch tab and automatically discovers an existing loop without registration or Start', async () => {
  getApp.mockResolvedValue(APP);
  stitchStatus = { featureEnabled: true, browser: { connected: true }, cli: { signedIn: true, runtimeReady: true }, entries: [], running: [] };
  renderDetail('/apps/app-1/stitch');
  expect(await screen.findByText('Existing remote loop')).toBeInTheDocument();
  expect(screen.getByText('Automation off')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Configure automation' })).toBeEnabled();
  expect(stitchReads).toEqual([['POST', '/api/stitch-browser/apps/app-1/discover', '{}']]);
});

describe('AppDetailView app-removal socket handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getApp.mockResolvedValue(APP);
  });

  it('navigates away without refetching a detail record known to be deleted', async () => {
    renderDetail();

    await screen.findByRole('heading', { name: 'Example App' });
    expect(handlersFor('apps:changed').size).toBeGreaterThan(0);

    await act(async () => {
      emitSocket('apps:changed', { action: 'delete', appId: 'app-1' });
    });

    expect(screen.getByTestId('location')).toHaveTextContent('/apps');
    expect(getApp).toHaveBeenCalledTimes(1);
  });
});

describe('AppDetailView header title', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // A truncated h1 is the ONLY place the app name appears on this route, and
  // clipped text is neither selectable nor expandable — the tooltip is the sole
  // access path to the rest of a long name on a phone (#5694).
  it('exposes the full app name through the heading title attribute', async () => {
    const longName = 'Example Application With A Deliberately Very Long Managed App Name For Wrapping';
    getApp.mockResolvedValue({ ...APP, name: longName });

    renderDetail();

    const heading = await screen.findByRole('heading', { name: longName });
    expect(heading).toHaveAttribute('title', longName);
  });

  it('keeps the edit control next to the app identity on desktop', async () => {
    getApp.mockResolvedValue(APP);
    renderDetail();

    const heading = await screen.findByRole('heading', { name: APP.name });
    expect(heading.parentElement).toHaveClass('flex-1', 'lg:flex-initial', 'min-w-0');
  });

  it('re-opens the edit drawer on a reload carrying ?appTab and forgets the tab on close', async () => {
    getApp.mockResolvedValue(APP);
    renderDetail('/apps/app-1/overview?appTab=workflow');
    await screen.findByRole('heading', { level: 1, name: APP.name });
    await act(() => vi.dynamicImportSettled());

    fireEvent.click(await screen.findByRole('button', { name: 'Close Edit App' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Close Edit App' })).toBeNull());
    expect(screen.getByTestId('location')).toHaveTextContent('/apps/app-1/overview');
    expect(screen.getByTestId('location')).not.toHaveTextContent('appTab');
  });

  it('does not display PM2 process names in the header', async () => {
    getApp.mockResolvedValue({
      ...APP,
      pm2ProcessNames: ['example-backend', 'example-worker'],
    });
    renderDetail();

    await screen.findByRole('heading', { name: APP.name });
    expect(screen.queryByText(/example-backend/)).toBeNull();
    expect(screen.queryByText(/example-worker/)).toBeNull();
  });
});

describe('AppDetailView Stop action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stopApp.mockResolvedValue({});
  });

  it('asks for confirmation before stopping PortOS and restores focus on cancel', async () => {
    const user = userEvent.setup();
    getApp.mockResolvedValue({ ...APP, id: PORTOS_APP_ID, name: 'PortOS', overallStatus: 'online' });
    renderDetail(`/apps/${PORTOS_APP_ID}/overview`);

    const trigger = await screen.findByRole('button', { name: 'Stop PortOS' });
    await user.click(trigger);
    expect(stopApp).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'Stop PortOS? This shuts down the web UI and requires terminal access to start again.' })).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(stopApp).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    await user.click(within(screen.getByRole('group', { name: /^Stop PortOS\?/ })).getByRole('button', { name: 'Stop PortOS' }));
    expect(stopApp).toHaveBeenCalledExactlyOnceWith(PORTOS_APP_ID);
  });

  it('stops other managed apps immediately', async () => {
    const user = userEvent.setup();
    getApp.mockResolvedValue({ ...APP, overallStatus: 'online' });
    renderDetail();

    await user.click(await screen.findByRole('button', { name: `Stop ${APP.name}` }));
    expect(stopApp).toHaveBeenCalledExactlyOnceWith(APP.id);
    expect(screen.queryByRole('group', { name: /^Stop PortOS\?/ })).toBeNull();
  });
});

describe('AppDetailView Start action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('offers Start for a crashed (error) app', async () => {
    getApp.mockResolvedValue({ ...APP, overallStatus: 'error' });
    renderDetail();

    expect(await screen.findByRole('button', { name: `Start ${APP.name}` })).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${APP.name} status unavailable — refresh` })).toBeNull();
  });

  it('offers a status refresh and withholds Start for a degraded app', async () => {
    getApp.mockResolvedValue({ ...APP, overallStatus: 'unknown', degraded: true });
    renderDetail();

    expect(await screen.findByRole('button', { name: `${APP.name} status unavailable — refresh` })).toBeEnabled();
    expect(screen.queryByRole('button', { name: `Start ${APP.name}` })).toBeNull();
  });
});

describe('AppDetailView managed-app feature tabs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getApp.mockResolvedValue(APP);
  });

  it('hides Update for a repository-backed managed app and redirects its legacy link', async () => {
    getApp.mockResolvedValue({ ...APP, dependencyState: [{ path: 'client', status: 'stale' }] });
    renderDetail('/apps/app-1/update?test=keep');
    expect(await screen.findByText(APP.repoPath)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/apps/app-1/overview?test=keep'));
    expect(appNavOptions()).not.toContain('update');
    expect(screen.queryByRole('button', { name: 'Install packages' })).not.toBeInTheDocument();
    await selectAppTab('git');
    expect(await screen.findByRole('button', { name: 'Install packages' })).toBeInTheDocument();
  });

  it('hides globally disabled feature tabs', async () => {
    features = [
      { id: 'datadog', enabled: false },
      { id: 'jira', enabled: false },
    ];

    renderDetail();

    await screen.findByRole('heading', { name: 'Example App' });
    expect(appNavOptions()).not.toContain('datadog');
    expect(appNavOptions()).not.toContain('jira');
  });

  it('lets app overrides show or hide tabs independently of global settings', async () => {
    features = [
      { id: 'datadog', enabled: false },
      { id: 'jira', enabled: true },
    ];
    getApp.mockResolvedValue({
      ...APP,
      featureOverrides: { datadog: true, jira: false },
    });

    renderDetail();

    await screen.findByRole('heading', { name: 'Example App' });
    expect(appNavOptions()).toContain('datadog');
    expect(appNavOptions()).not.toContain('jira');
  });

  it('keeps a disabled feature tab reachable from a direct URL', async () => {
    features = [
      { id: 'datadog', enabled: false },
      { id: 'jira', enabled: false },
    ];

    renderDetail('/apps/app-1/datadog');

    await screen.findByRole('heading', { name: 'Example App' });
    expect(appNavOptions()).not.toContain('datadog');
    expect(await screen.findByText(TAB_CONTENT.datadog)).toBeInTheDocument();
    const select = within(appNav()).getByRole('combobox', { name: 'App sections' });
    expect(select).toHaveValue('datadog');
    expect(select.querySelector('option[value="datadog"]')).toBeDisabled();
  });

  // Tabs are lazy chunks: each one must resolve behind the Suspense boundary both
  // when the URL names it and when the tab pill is clicked from the default tab.
  describe.each(APP_DETAIL_TABS.filter(t => t.id !== 'overview'))('lazy tab $id', ({ id }) => {
    const content = TAB_CONTENT[id];

    it('renders from a deep link', async () => {
      getApp.mockResolvedValue(FULL_APP);
      renderDetail(`/apps/${FULL_APP.id}/${id}`);
      await screen.findByRole('heading', { level: 1, name: FULL_APP.name });
      await act(() => vi.dynamicImportSettled());
      expect(await screen.findByText(content)).toBeInTheDocument();
      expect(screen.queryByText('Repository Path')).toBeNull();
    });

    it('renders after a tab click from Overview', async () => {
      getApp.mockResolvedValue(FULL_APP);
      renderDetail(`/apps/${FULL_APP.id}/overview`);
      expect(await screen.findByText(APP.repoPath)).toBeInTheDocument();
      await selectAppTab(id);
      await act(() => vi.dynamicImportSettled());
      expect(await screen.findByText(content)).toBeInTheDocument();
      expect(screen.getByTestId('location')).toHaveTextContent(`/${id}`);
      await act(async () => {});
    });
  });

  it('assigns a unique icon to every app-detail tab', () => {
    const icons = APP_DETAIL_TABS.map((tab) => APP_DETAIL_TAB_ICONS[tab.id]);
    expect(icons.every(Boolean)).toBe(true);
    expect(new Set(icons).size).toBe(APP_DETAIL_TABS.length);
  });
});

describe('AppDetailView fetch lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getApp.mockReset();
  });

  it('shows a retryable unavailable state for a failed detail request and recovers', async () => {
    getApp
      .mockRejectedValueOnce(Object.assign(new Error('Server unreachable'), { status: 503 }))
      .mockResolvedValueOnce(APP);
    renderDetail();

    const unavailable = await screen.findByRole('alert');
    expect(unavailable).toHaveTextContent('App unavailable');
    expect(unavailable).toHaveTextContent('Server unreachable');
    expect(screen.queryByText('App not found')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: APP.name })).toBeInTheDocument();
  });

  it('keeps a confirmed 404 distinct from an unavailable detail request', async () => {
    getApp.mockRejectedValue(Object.assign(new Error('App not found'), { status: 404 }));
    renderDetail();

    const missing = await screen.findByRole('heading', { level: 1, name: 'App not found' });
    expect(missing).toBeInTheDocument();
    expect(screen.queryByText('App unavailable')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('clears old child props immediately on navigation and ignores a late old-app refresh', async () => {
    let resolveOld;
    let resolveNew;
    getApp.mockResolvedValueOnce(APP)
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
    renderDetail();
    await screen.findByRole('heading', { name: APP.name });
    await act(async () => emitSocket('apps:changed', { appId: APP.id }));
    fireEvent.click(screen.getByRole('button', { name: 'View second app' }));
    expect(screen.queryByText('Repository Path')).toBeNull();
    await act(async () => {});
    await act(async () => resolveNew({ ...APP, id: 'app-2', name: 'Second App', repoPath: '/mock/second-app' }));
    expect(screen.getByText('/mock/second-app')).toBeInTheDocument();
    await act(async () => resolveOld(APP));
    expect(screen.getByRole('heading', { name: 'Second App', repoPath: '/mock/second-app' })).toBeInTheDocument();
    expect(screen.getByText('/mock/second-app')).toBeInTheDocument();
  });

  it('ignores a failed previous-route request and recovers from a current-app failed refresh', async () => {
    let rejectOld;
    getApp.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }))
      .mockResolvedValueOnce({ ...APP, id: 'app-2', name: 'Second App', repoPath: '/mock/second-app' });
    renderDetail();
    // The read starts on a microtask; let the first route's request go out before navigating away.
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'View second app' }));
    await screen.findByRole('heading', { name: 'Second App', repoPath: '/mock/second-app' });
    await act(async () => rejectOld(new Error('Old request failed')));
    expect(screen.getByText('/mock/second-app')).toBeInTheDocument();

    getApp.mockRejectedValueOnce(new Error('Refresh failed'));
    await act(async () => emitSocket('apps:changed', { appId: 'app-2' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not refresh this app');
    expect(screen.getByText('Repository Path')).toBeInTheDocument();
    getApp.mockResolvedValueOnce({ ...APP, id: 'app-2', name: 'Recovered App' });
    await act(async () => emitSocket('apps:changed', { appId: 'app-2' }));
    expect(screen.getByRole('heading', { name: 'Recovered App' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps an open editor and its unsaved values through a failed refresh, and retries in place', async () => {
    getApp.mockResolvedValue(APP);
    renderDetail('/apps/app-1/overview?appTab=general');
    const description = await screen.findByLabelText('Description');
    fireEvent.change(description, { target: { value: 'Unsaved draft' } });
    getApp.mockRejectedValueOnce(new Error('Refresh failed'));
    await act(async () => emitSocket('apps:changed', { appId: APP.id }));
    expect(screen.getByLabelText('Description')).toHaveValue('Unsaved draft');
    // The drawer isolates the page behind it, so the alert is read past that.
    fireEvent.click(within(screen.getByRole('alert', { hidden: true })).getByRole('button', { name: 'Retry', hidden: true }));
    await waitFor(() => expect(screen.queryByRole('alert', { hidden: true })).not.toBeInTheDocument());
    expect(screen.getByLabelText('Description')).toHaveValue('Unsaved draft');
  });

  it('filters other-app events, preserves fleet invalidation, and coalesces to the newest refresh', async () => {
    let resolveOlder;
    getApp.mockResolvedValueOnce(APP)
      .mockImplementationOnce(() => new Promise(resolve => { resolveOlder = resolve; }))
      .mockResolvedValueOnce({ ...APP, name: 'Updated App' });
    renderDetail();
    await screen.findByRole('heading', { name: APP.name });
    const changed = payload => emitSocket('apps:changed', payload);
    await act(async () => {
      changed({ action: 'update', appId: 'app-2' });
      changed({ action: 'delete', appId: 'app-2' });
    });
    expect(getApp).toHaveBeenCalledTimes(1);
    await act(async () => changed({ action: 'update', appId: APP.id }));
    expect(getApp).toHaveBeenCalledTimes(2);
    // Events during an in-flight read coalesce into one trailing read; the
    // superseded older result never lands.
    await act(async () => changed({ action: 'update-task-types' }));
    expect(getApp).toHaveBeenCalledTimes(2);
    await act(async () => resolveOlder(APP));
    expect(getApp).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('heading', { name: 'Updated App' })).toBeInTheDocument();
    getApp.mockResolvedValueOnce(APP);
    await act(async () => changed());
    expect(getApp).toHaveBeenCalledTimes(4);
  });
});


describe('AppDetailView Tasks tab', () => {
  afterEach(() => { APP_READS.agents = { agents: [] }; });

  it('keeps a half-filled task and the run list while Refresh reads the runs again, also when that read fails (#26051)', async () => {
    getApp.mockResolvedValue(APP);
    const run = (id, taskDescription) => ({ id, status: 'completed', startedAt: '2026-09-10T16:00:00.000Z', completedAt: '2026-09-10T16:00:15.000Z', metadata: { taskDescription } });
    APP_READS.agents = { agents: [run('agent-1', 'First run')], summary: { total: 1 } };
    renderDetail('/apps/app-1/tasks');
    fireEvent.click(await screen.findByRole('button', { name: 'More options' }));
    fireEvent.click(screen.getByLabelText('Include Digital Twin'));
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    const transport = globalThis.fetch;
    const answer = Promise.withResolvers();
    vi.stubGlobal('fetch', (url, options) => (String(url).includes('/agents') ? answer.promise : transport(url, options)));

    fireEvent.click(refresh);
    expect(refresh).toBeDisabled();
    expect(screen.getByRole('link', { name: 'First run' })).toBeInTheDocument();
    expect(screen.getByLabelText('Include Digital Twin')).toBeChecked();
    await act(async () => answer.reject(new Error('Server unreachable')));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load agent history');
    expect(screen.getByRole('link', { name: 'First run' })).toBeInTheDocument();

    vi.stubGlobal('fetch', transport);
    APP_READS.agents = { agents: [run('agent-2', 'Second run')], summary: { total: 1 } };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Second run' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByLabelText('Include Digital Twin')).toBeChecked();
  });
});

describe('AppDetailView live process status', () => {
  const RUNNING = { ...APP, type: 'node', pm2ProcessNames: ['example-server'], uiPort: 4000 };
  const read = (overallStatus, status) => ({ ...RUNNING, overallStatus, pm2Status: { 'example-server': { name: 'example-server', status } } });
  const pushProcesses = (processes, appIds = [APP.id]) => act(async () => emitSocket('processes:changed', { processes, appIds, defaultHome: true }));
  const running = { name: 'example-server', status: 'online', cpu: 1, memory: 100, uptime: 1000 };

  beforeEach(() => {
    vi.clearAllMocks();
    getApp.mockReset();
    getApp.mockResolvedValue(read('online', 'online'));
  });

  it('follows a crash and a start of its process in the header, the buttons and the Overview list (#26048)', async () => {
    renderDetail();
    expect(await screen.findByRole('button', { name: 'Launch' })).toBeInTheDocument();

    getApp.mockResolvedValue(read('error', 'errored'));
    await pushProcesses([{ ...running, status: 'errored' }]);
    expect(screen.getByRole('status', { name: 'Status: Error' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Start ${APP.name}` })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Launch' })).toBeNull();
    expect(screen.getByText('errored')).toBeInTheDocument();

    getApp.mockResolvedValue(read('online', 'online'));
    await pushProcesses([running]);
    expect(screen.getByRole('status', { name: 'Status: Online' })).toBeInTheDocument();
    expect(screen.queryByText('errored')).toBeNull();
  });

  it('reads nothing for a CPU, memory or uptime sample, another process or another app (#26048)', async () => {
    renderDetail();
    await screen.findByRole('button', { name: 'Launch' });
    await pushProcesses([running]);
    await pushProcesses([{ ...running, cpu: 80, memory: 900, uptime: 2500 }]);
    await pushProcesses([running, { name: 'example-server-2', status: 'errored' }]);
    await pushProcesses([{ ...running, status: 'stopped' }], ['app-2']);
    expect(getApp).toHaveBeenCalledTimes(1);
  });

  it('does not stay on a status that a read caught halfway through a restart (#26048)', async () => {
    renderDetail();
    await screen.findByRole('button', { name: 'Launch' });
    await pushProcesses([running]);
    getApp.mockResolvedValue(read('stopped', 'stopped'));
    await act(async () => emitSocket('apps:changed', { appId: APP.id, action: 'restart' }));
    expect(screen.getByRole('status', { name: 'Status: Stopped' })).toBeInTheDocument();

    getApp.mockResolvedValue(read('online', 'online'));
    await pushProcesses([{ ...running, pid: 2 }]);
    expect(screen.getByRole('status', { name: 'Status: Online' })).toBeInTheDocument();
    await pushProcesses([{ ...running, pid: 2, cpu: 3 }]);
    expect(getApp).toHaveBeenCalledTimes(3);
  });
});

describe('native launch realtime status', () => {
  afterEach(() => vi.useRealTimers());
  it('applies process pushes without polling and reconciles reconnect/reshow once', async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    getApp.mockResolvedValue({ ...APP, nativeLaunch: { label: 'Native', processName: 'example-native' } });
    launchNativeApp.mockResolvedValue({ processName: 'example-native' });
    getProcessesList.mockResolvedValue([{ name: 'example-native', status: 'online' }]);
    const initialConnectHandlers = handlersFor('connect').size;
    const view = renderDetail();
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Launch Native for Example App' })));
    expect(screen.getByText('Running — example-native')).toBeInTheDocument();
    expect(getProcessesList).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(15000));
    expect(getProcessesList).toHaveBeenCalledTimes(1);
    await act(async () => emitSocket('processes:changed', { appIds: [APP.id], processes: null }));
    expect(screen.getByText('Running — example-native')).toBeInTheDocument();
    await act(async () => emitSocket('processes:changed', { appIds: [APP.id], processes: [{ name: 'example-native', status: 'stopped' }] }));
    expect(screen.getByText('Exited — example-native')).toBeInTheDocument();
    await act(async () => emitSocket('connect'));
    expect(getProcessesList).toHaveBeenCalledTimes(2);
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(getProcessesList).toHaveBeenCalledTimes(3);
    view.unmount();
    expect(handlersFor('processes:changed').size).toBe(0);
    expect(handlersFor('connect').size).toBe(initialConnectHandlers);
  });
});

describe('action button active states and aria-busy', () => {
  it('sets aria-busy and shows spinning state during build', async () => {
    let resolveBuild;
    const buildPromise = new Promise((resolve) => { resolveBuild = resolve; });
    buildApp.mockReturnValue(buildPromise);
    getApp.mockResolvedValue({ ...APP, buildCommand: 'npm run build' });

    renderDetail();
    const buildBtn = await screen.findByRole('button', { name: /Build production UI/ });
    expect(buildBtn).toHaveAttribute('aria-busy', 'false');
    expect(buildBtn).not.toBeDisabled();

    fireEvent.click(buildBtn);
    expect(buildBtn).toHaveAttribute('aria-busy', 'true');
    expect(buildBtn).toBeDisabled();
    expect(buildBtn.querySelector('.animate-spin')).toBeInTheDocument();

    await act(async () => {
      resolveBuild({ success: true });
    });
    expect(buildBtn).toHaveAttribute('aria-busy', 'false');
    expect(buildBtn).not.toBeDisabled();
  });
});

describe('AppDetailView tabpanel and heading hierarchy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getApp.mockResolvedValue(FULL_APP);
  });

  it('uses named route links and a matching content region, preserving heading hierarchy and mobile destinations', async () => {
    renderDetail(`/apps/${FULL_APP.id}/overview`);

    expect(await screen.findByRole('heading', { level: 1, name: FULL_APP.name })).toBeInTheDocument();
    const nav = appNav();
    const overview = within(nav).getByRole('link', { name: 'Overview', current: 'page' });
    expect(overview).toHaveAttribute('href', `/apps/${FULL_APP.id}/overview`);
    expect(screen.getByRole('region', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Repository Path' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Agent Operations' })).toBeInTheDocument();

    const groups = [...nav.querySelectorAll('optgroup')].map(group => ({
      label: group.label,
      tabs: [...group.querySelectorAll('option')].map(option => option.value),
    }));
    expect(groups.map(group => group.label)).toEqual(['App', 'Work', 'Resources', 'Code']);
    expect(groups.find(group => group.label === 'Work').tabs).toContain('stitch');
    expect(groups.flatMap(group => group.tabs).sort()).toEqual(APP_DETAIL_TABS.map(tab => tab.id).sort());
    expect(within(nav).queryByRole('link', { name: 'Documents' })).toBeNull();

    await selectAppTab('documents');
    expect(await screen.findByRole('heading', { level: 2, name: 'Documents' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Documents', current: 'page' })).toHaveAttribute('href', `/apps/${FULL_APP.id}/documents`);
    expect(screen.getByRole('region', { name: 'Documents' })).toBeInTheDocument();
    const select = within(nav).getByRole('combobox', { name: 'App sections' });
    expect(select).toHaveValue('documents');
    fireEvent.change(select, { target: { value: 'git' } });
    expect(await screen.findByText(TAB_CONTENT.git)).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/git');
  });
});

describe('AppDetailView touch targets and QualityTab refresh wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives Back, Edit, Launch, Native Launch, and Build header actions coarse-pointer 44px touch targets', async () => {
    getApp.mockResolvedValue({
      ...APP,
      type: 'web',
      overallStatus: 'online',
      uiPort: 5555,
      devUiPort: 5554,
      nativeLaunch: { label: 'Native', processName: 'example-native' },
      buildCommand: 'npm run build',
    });
    renderDetail();

    expect(await screen.findByRole('link', { name: 'Back to Apps' })).toHaveClass('pointer-coarse:min-h-11', 'pointer-coarse:min-w-11');
    expect(screen.getByRole('button', { name: 'Edit app' })).toHaveClass('pointer-coarse:min-h-11', 'pointer-coarse:min-w-11');
    const launchBtn = screen.getByRole('button', { name: 'Launch' });
    expect(launchBtn).toHaveClass('pointer-coarse:min-h-11');
    expect(launchBtn.parentElement).toHaveClass('flex-wrap');
    expect(screen.getByRole('button', { name: 'Dev UI' })).toHaveClass('pointer-coarse:min-h-11');
    expect(screen.getByRole('button', { name: 'Launch Native for Example App' })).toHaveClass('pointer-coarse:min-h-11');
    expect(screen.getByRole('button', { name: /Build production UI/ })).toHaveClass('pointer-coarse:min-h-11');
  });

  it('announces a blocked Vite host and the requested fix', async () => {
    const repair = Promise.withResolvers();
    getApp.mockResolvedValue({ ...APP, devUiPort: 5554, overallStatus: 'online' });
    getAppViteHostStatus.mockResolvedValueOnce({ hostAllowed: false, hasViteConfig: true, canAutoFix: true });
    fixAppViteHosts.mockReturnValueOnce(repair.promise);
    renderDetail();

    expect(await screen.findByText(/Dev UI will be blocked/)).toHaveAttribute('role', 'alert');
    const allow = screen.getByRole('button', { name: 'Allow all hosts (auto)' });
    const fix = screen.getByRole('button', { name: 'Fix with AI' });
    expect(allow).toHaveClass('pointer-coarse:min-h-11');
    expect(fix).toHaveClass('pointer-coarse:min-h-11');
    fireEvent.click(fix);
    expect(screen.getByText('Queuing an AI fix for the Vite host configuration…')).toHaveAttribute('role', 'status');
    await act(async () => repair.resolve(null));
  });

  it('reads quality only on the Quality tab, and shows the page while a paired machine keeps that read waiting (#26047)', async () => {
    const scores = Promise.withResolvers();
    getApp.mockImplementation((_id, { includeQuality } = {}) => (includeQuality ? scores.promise : Promise.resolve(APP)));
    const qualityReads = () => getApp.mock.calls.filter(([, options]) => options?.includeQuality).length;
    renderDetail('/apps/app-1/processes');
    expect(await screen.findByText(PROCESS_COPY.noProcessesFound)).toBeInTheDocument();
    expect(qualityReads()).toBe(0);

    await selectAppTab('quality');
    expect(await screen.findByText('Loading quality scores')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: APP.name })).toBeInTheDocument();
    expect(qualityReads()).toBe(1);

    await act(async () => scores.resolve({ ...APP, quality: {
      score: 88, categories: [],
      federation: { available: 0, unavailable: 1, unavailablePeers: [{ id: 'peer-b', name: 'Studio', reason: 'unreachable' }] },
    } }));
    expect(await screen.findByRole('heading', { name: 'Quality: 88/100' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Studio' }).closest('li')).toHaveTextContent('offline or unreachable');
  });

  it('shows the score before the first tracker read ends, then what that read says, good or bad', async () => {
    const security = { id: 'security', label: 'Security', coverage: 'broad', confidence: 'high', window: { runs: 1 } };
    let quality = { score: 74, categories: [{ ...security, score: 74, findings: { status: 'unknown' } }], tracker: { readAt: null, failedAt: null, refreshing: true } };
    getApp.mockImplementation((_id, { includeQuality } = {}) => Promise.resolve(includeQuality ? { ...APP, quality } : APP));
    const qualityReads = () => getApp.mock.calls.filter(([, options]) => options?.includeQuality).length;
    renderDetail('/apps/app-1/quality');
    expect(await screen.findByRole('heading', { name: 'Quality: 74/100' })).toBeInTheDocument();
    expect(screen.getByText('Checking the tracker')).toBeInTheDocument();
    await act(async () => emitSocket('app:lane-health', { appId: 'app-2', data: { available: true, lanes: [] } }));
    expect(qualityReads()).toBe(1);

    quality = { ...quality, tracker: { readAt: null, failedAt: '2026-09-10T12:00:00Z', refreshing: false } };
    await act(async () => emitSocket('app:lane-health', { appId: APP.id, data: { available: false, reason: 'issues' } }));
    expect(await screen.findByText(/^Could not check the tracker Sep 10/)).toBeInTheDocument();

    quality = { score: 100, categories: [{ ...security, score: 100, findings: { status: 'fixed', fixedAt: '2026-09-10T12:00:00Z' } }], tracker: { readAt: '2026-09-11T12:00:00Z', failedAt: null, refreshing: false } };
    await act(async () => emitSocket('app:lane-health', { appId: APP.id, data: { available: true, lanes: [] } }));
    expect(await screen.findByRole('heading', { name: 'Quality: 100/100' })).toBeInTheDocument();
    expect(screen.getByText(/^Tracker read Sep 11/)).toBeInTheDocument();
  });

  it('keeps the page usable when the quality read fails, and retries that read alone (#26047)', async () => {
    let answer = () => Promise.reject(new Error('Server unreachable'));
    getApp.mockImplementation((_id, { includeQuality } = {}) => (includeQuality ? answer() : Promise.resolve(APP)));
    renderDetail('/apps/app-1/quality');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load quality scores — Server unreachable');
    expect(screen.getByRole('button', { name: 'Edit app' })).toBeEnabled();
    answer = () => Promise.resolve({ ...APP, quality: { unavailable: true, categories: [] } });
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));

    const unavailable = await screen.findByText(/Quality score is currently unavailable/);
    answer = () => Promise.resolve({ ...APP, quality: { score: 88, categories: [] } });
    fireEvent.click(within(unavailable.parentElement).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Quality: 88/100' })).toBeInTheDocument();
    expect(getApp.mock.calls.filter(([, options]) => !options?.includeQuality)).toHaveLength(1);
  });
});

describe('AppDetailView upstream repository scope toggles', () => {
  const UPSTREAM_APP = { ...APP, contributionMode: 'upstream' };
  const sampleIssue = (number, title) => ({
    number,
    title,
    body: '',
    labels: [],
    assignees: [],
    author: 'octocat',
    url: `https://github.com/example/repo/issues/${number}`,
    createdAt: '2026-10-01T12:00:00Z',
    updatedAt: '2026-10-01T12:00:00Z',
  });
  const samplePr = (number, title) => ({
    number,
    title,
    url: `https://github.com/example/repo/pull/${number}`,
    headRefName: `branch-${number}`,
    baseRefName: 'main',
    author: 'octocat',
    isDraft: false,
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    createdAt: '2026-10-01T12:00:00Z',
    updatedAt: '2026-10-01T12:00:00Z',
    labels: [],
  });

  it('keeps IssuesTab panels mounted, preserves filters, avoids redundant fetches, and marks hidden sections inaccessible', async () => {
    getApp.mockResolvedValue(UPSTREAM_APP);
    const counts = { upstream: 0, fork: 0 };
    const transport = globalThis.fetch;
    vi.stubGlobal('fetch', async (url, options) => {
      const { pathname } = new URL(url, 'https://example.com');
      if (pathname === '/api/apps/app-1/upstream-screen') return Response.json({ result: null });
      if (pathname === '/api/apps/app-1/upstream-issues') {
        counts.upstream += 1;
        return Response.json({ forge: 'github', fullName: 'upstream/widget', issues: [sampleIssue(10, 'Upstream issue alpha')] });
      }
      if (pathname === '/api/apps/app-1/fork-issues') {
        counts.fork += 1;
        return Response.json({ forge: 'github', fullName: 'example/fork', issues: [sampleIssue(20, 'Fork issue beta'), sampleIssue(21, 'Fork issue gamma')] });
      }
      return transport(url, options);
    });

    const user = userEvent.setup();
    renderDetail('/apps/app-1/issues');
    await act(() => vi.dynamicImportSettled());

    const upstreamSection = await screen.findByRole('region', { name: 'Upstream repository' });
    const forkSection = await screen.findByRole('region', { name: 'Fork repository' });
    expect(await within(upstreamSection).findByText('Upstream issue alpha')).toBeInTheDocument();
    expect(await within(forkSection).findByText('Fork issue beta')).toBeInTheDocument();
    expect(counts).toEqual({ upstream: 1, fork: 1 });

    const forkSearch = within(forkSection).getByRole('searchbox', { name: 'Filter issues' });
    await user.type(forkSearch, 'beta');
    expect(forkSearch).toHaveValue('beta');
    expect(within(forkSection).queryByText('Fork issue gamma')).toBeNull();

    const scopeSelect = screen.getByLabelText('Repositories');
    await user.selectOptions(scopeSelect, 'upstream');
    expect(screen.queryByRole('region', { name: 'Fork repository' })).toBeNull();
    expect(forkSection).toHaveAttribute('hidden');
    expect(forkSection).toHaveAttribute('aria-hidden', 'true');
    expect(forkSection).toHaveAttribute('inert');
    expect(upstreamSection).not.toHaveAttribute('hidden');
    expect(upstreamSection).not.toHaveAttribute('inert');

    await user.selectOptions(scopeSelect, 'origin');
    expect(screen.queryByRole('region', { name: 'Upstream repository' })).toBeNull();
    expect(upstreamSection).toHaveAttribute('hidden');
    expect(upstreamSection).toHaveAttribute('aria-hidden', 'true');
    expect(upstreamSection).toHaveAttribute('inert');
    expect(forkSection).not.toHaveAttribute('hidden');
    expect(forkSection).not.toHaveAttribute('inert');
    expect(within(forkSection).getByRole('searchbox', { name: 'Filter issues' })).toHaveValue('beta');
    expect(within(forkSection).queryByText('Fork issue gamma')).toBeNull();

    await user.selectOptions(scopeSelect, 'both');
    expect(upstreamSection).not.toHaveAttribute('hidden');
    expect(forkSection).not.toHaveAttribute('hidden');
    expect(counts).toEqual({ upstream: 1, fork: 1 });
  });

  it('keeps PullRequestsTab and UpstreamContributions mounted across scope toggles without duplicate fetches', async () => {
    getApp.mockResolvedValue(UPSTREAM_APP);
    const counts = { contributions: 0, upstreamPrs: 0, forkPrs: 0 };
    const headSha = 'a'.repeat(40);
    const transport = globalThis.fetch;
    vi.stubGlobal('fetch', async (url, options) => {
      const { pathname } = new URL(url, 'https://example.com');
      const method = options?.method ?? 'GET';
      if (pathname === '/api/local-llm/decision-classifiers') {
        return Response.json({ classifiers: [] });
      }
      if (pathname === '/api/apps/app-1/upstream-contributions' && method === 'GET') {
        counts.contributions += 1;
        return Response.json({
          enabled: true,
          origin: 'example/fork',
          upstream: 'upstream/widget',
          originRepo: 'github.com/example/fork',
          upstreamRepo: 'github.com/upstream/widget',
          originRepositoryId: 1,
          upstreamRepositoryId: 2,
          contributions: [{
            number: 7,
            title: 'Upstream contribution PR',
            url: 'https://github.com/upstream/widget/pull/7',
            state: 'open',
            isDraft: false,
            headSha,
            headBranch: 'fix',
            baseBranch: 'main',
            reviewDecision: 'CHANGES_REQUESTED',
            checkState: 'FAILURE',
            followUpEligible: true,
            updatedAt: '2026-10-01T12:00:00Z',
          }],
          nextCursor: null,
        });
      }
      if (pathname === '/api/apps/app-1/upstream-contributions/7/follow-up' && method === 'POST') {
        return Response.json({ task: { id: 'task-7' }, started: true });
      }
      if (pathname === '/api/apps/app-1/upstream-pull-requests') {
        counts.upstreamPrs += 1;
        return Response.json({ forge: 'github', fullName: 'upstream/widget', pullRequests: [samplePr(30, 'Upstream PR delta')] });
      }
      if (pathname === '/api/apps/app-1/pull-requests') {
        counts.forkPrs += 1;
        return Response.json({ forge: 'github', fullName: 'example/fork', pullRequests: [samplePr(40, 'Fork PR epsilon')] });
      }
      return transport(url, options);
    });

    const user = userEvent.setup();
    renderDetail('/apps/app-1/pull-requests');
    await act(() => vi.dynamicImportSettled());

    const upstreamSection = await screen.findByRole('region', { name: 'Upstream repository' });
    const forkSection = await screen.findByRole('region', { name: 'Fork repository' });
    expect(await within(upstreamSection).findByRole('link', { name: '#7 Upstream contribution PR' })).toBeInTheDocument();
    expect(await within(upstreamSection).findByText('Upstream PR delta')).toBeInTheDocument();
    expect(await within(forkSection).findByText('Fork PR epsilon')).toBeInTheDocument();
    expect(counts).toEqual({ contributions: 1, upstreamPrs: 1, forkPrs: 1 });

    await user.click(within(upstreamSection).getByRole('button', { name: 'Follow up on fork' }));
    expect(await within(upstreamSection).findByRole('link', { name: 'View follow-up task' })).toHaveAttribute('href', '/cos/tasks?task=task-7&source=user');

    const scopeSelect = screen.getByLabelText('Repositories');
    await user.selectOptions(scopeSelect, 'origin');
    expect(upstreamSection).toHaveAttribute('hidden');
    expect(upstreamSection).toHaveAttribute('aria-hidden', 'true');
    expect(upstreamSection).toHaveAttribute('inert');
    expect(forkSection).not.toHaveAttribute('hidden');

    await user.selectOptions(scopeSelect, 'upstream');
    expect(forkSection).toHaveAttribute('hidden');
    expect(forkSection).toHaveAttribute('aria-hidden', 'true');
    expect(forkSection).toHaveAttribute('inert');
    expect(within(upstreamSection).getByRole('link', { name: 'View follow-up task' })).toHaveAttribute('href', '/cos/tasks?task=task-7&source=user');

    await user.selectOptions(scopeSelect, 'both');
    expect(upstreamSection).not.toHaveAttribute('hidden');
    expect(forkSection).not.toHaveAttribute('hidden');
    expect(within(upstreamSection).getByRole('link', { name: 'View follow-up task' })).toHaveAttribute('href', '/cos/tasks?task=task-7&source=user');
    expect(counts).toEqual({ contributions: 1, upstreamPrs: 1, forkPrs: 1 });
  });
});
