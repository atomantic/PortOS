import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { lazy, useEffect, useRef, useState } from 'react';
import { render, screen, within, act, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Routes, Route, createMemoryRouter, createRoutesFromElements, RouterProvider, useLocation } from '../lib/router/index.js';
import { reloadOnceForStaleChunk } from '../lib/staleChunkReload';
import { PINNED_KEY, RECENT_KEY, RECORD_TITLES_KEY } from '../lib/navWorkingSet.js';
import socket from '../services/socket';
import { INSTANCE_FEATURES_CHANGED } from '../constants/events.js';
import { CMD_K_SEARCH_OPEN_EVENT } from '../hooks/useCmdKSearch.js';

// This suite locks the *integration* path that SingleNavRow.test.jsx can't reach:
// pinning a stable destination (Dashboard `/`, Review Hub `/review`,
// Eidoverse `/eidoverse`, Goals `/goals/list`) must make it render in the sidebar Pinned
// section. That resolution lives in Layout itself — `navEntryByPath` indexes
// `item.single` leaves, `resolveNavEntry` maps a stored path to a row, and
// `useNavWorkingSet` feeds the Pinned-section render. We exercise the real
// nav-working-set path (seeded via localStorage) and mock everything else Layout
// pulls in (notification hooks, sockets, api fetches, theme, heavy child widgets)
// so the render is deterministic and side-effect free.

// --- Notification / status hooks: no-op, except useNotifications which feeds the
//     dropdown with a nonzero unread count. ---
vi.mock('./useErrorNotifications', () => ({ useErrorNotifications: () => {} }));
vi.mock('./useSharingNotifications', () => ({ useSharingNotifications: () => {} }));
vi.mock('./useAgentCompletionToast', () => ({ useAgentCompletionToast: () => {} }));
vi.mock('./useAIStatusNotifications', () => ({ useAIStatusNotifications: () => {} }));
vi.mock('./UpdateBanners', () => ({ default: () => null }));
vi.mock('./SetupBanner', () => ({ default: () => null }));
vi.mock('./MaintenanceBanner.jsx', () => ({ default: () => null }));
vi.mock('./PasswordRiskWarning.jsx', () => ({ default: ({ children }) => children }));
vi.mock('./useNotifications', () => ({
  useNotifications: () => ({
    notifications: [],
    unreadCount: 6,
    markAsRead: vi.fn(),
    markAllAsRead: vi.fn(),
    removeNotification: vi.fn(),
    clearAll: vi.fn(),
  }),
}));

// --- Theme context: Layout reads `theme.mode` for the day/night toggle. ---
vi.mock('./ThemeContext', () => ({
  useThemeContext: () => ({
    theme: { mode: 'night', label: 'Test', pair: null },
    themeId: 'test',
    themeList: [{ id: 'test', label: 'Test', family: 'classic', shortLabel: 'Test', density: 'comfortable' }],
    setTheme: vi.fn(),
    toggleMode: vi.fn(),
  }),
}));

// --- Heavy child widgets: render nothing so they don't open sockets / fetch. ---
vi.mock('./Logo', () => ({ default: () => null }));
// The default model widget reads the active provider; its own test owns that.
vi.mock('./models/DefaultModelWidget', () => ({ default: ({ variant }) => <span data-testid={`default-model-${variant || 'chip'}`} /> }));
vi.mock('./NotificationBell.jsx', () => ({
  NotificationBellProvider: ({ children }) => children,
  NotificationBell: ({ position = 'above' }) => (
    <div data-testid="notification-dropdown" data-position={position} />
  ),
}));
vi.mock('./voice/VoiceToggleButton', () => ({ default: () => null }));
vi.mock('./voice/VoiceWidgetGate', () => ({ default: ({ children }) => children }));
vi.mock('./CmdKSearchGate', () => ({ default: () => <div data-testid="command-palette" /> }));
vi.mock('../lib/staleChunkReload', async (importOriginal) => ({
  ...await importOriginal(),
  reloadOnceForStaleChunk: vi.fn().mockResolvedValue(false),
}));
vi.mock('./KeyboardHelpGate', () => ({ default: () => null }));

// --- Socket: record handlers, never connect. ---
vi.mock('../services/socket', () => ({
  onSocketReconnect: () => vi.fn(),
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

// --- API: every sidebar fetch resolves empty so the dynamic sections stay bare
//     and the single rows are the only top-level leaves under test. ---
// Instance features gate sidebar rows (MeatSpace / POST / DataDog / JIRA). Default every
// feature ON so these tests see the full sidebar; the gating itself is covered
// by 'Layout — instance feature gating' below.
const allFeaturesOn = () => [
  { id: 'post', label: 'POST', enabled: true },
  { id: 'datadog', label: 'DataDog', enabled: true },
  { id: 'jira', label: 'JIRA', enabled: true },
  { id: 'eidoverse', label: 'Eidoverse Worlds', enabled: true },
  { id: 'health', label: 'Health tracking', enabled: true },
];
const featureMock = vi.hoisted(() => ({ features: null }));

// The sidebar hooks import their specific API modules, never the barrel (#16562).
const api = vi.hoisted(() => ({
  getApps: vi.fn(() => Promise.resolve([])),
  listPipelineSeriesNames: vi.fn(() => Promise.resolve([])),
  listUniverseNames: vi.fn(() => Promise.resolve([])),
  listMusicVideoProjectNames: vi.fn(() => Promise.resolve([])),
  getReviewQueue: vi.fn(() => new Promise(() => {})),
  getInstanceFeatures: vi.fn(() => Promise.resolve({ features: featureMock.features })),
}));
vi.mock('../services/apiNavNames.js', () => ({
  getApps: api.getApps,
  listUniverseNames: api.listUniverseNames,
  listPipelineSeriesNames: api.listPipelineSeriesNames,
  listMusicVideoProjectNames: api.listMusicVideoProjectNames,
}));
vi.mock('../services/apiReview.js', () => ({ getReviewQueue: api.getReviewQueue }));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: api.getInstanceFeatures,
  getSelfInstance: vi.fn(() => Promise.resolve({ name: 'Test' })),
}));

import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';

import { NAV_COMMANDS } from '../../../server/lib/navManifest.js';
import Layout from './Layout';
import useDocumentTitle from '../hooks/useDocumentTitle.js';
import useRecordTitle from '../hooks/useRecordTitle.js';
import { FullWidthMain, PaddedMain } from './PageShell';
import lazyDomainRoutes from '../routes/lazyDomainRoutes';
import { RECONNECTING_PILL_DELAY_MS } from './SocketReconnectingPill.jsx';
import {
  NAV_PRESENTATION,
  SECTIONS_BEFORE_GOALS,
  SECTIONS_AFTER_GOALS,
  SECTIONS_BELOW_MORE,
} from '../lib/navPresentation.js';

const LocationProbe = () => {
  const location = useLocation();
  return <output data-testid="current-path">{location.pathname}</output>;
};

const renderLayout = async (initialPath = '/brain/inbox') => {
  const utils = render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Layout />
      <LocationProbe />
    </MemoryRouter>,
  );
  // The sidebar's dynamic sections fire async fetches (all mocked empty here).
  // Flush their resolution inside act() so the resulting setState lands within
  // the React lifecycle instead of after the test body returns (which warns
  // "update … not wrapped in act").
  await act(async () => {});
  return utils;
};

// The Pinned region carries a stable `data-testid` so assertions scope to it
// without depending on the heading's DOM nesting (a benign style refactor of the
// label shouldn't break these tests). Returns null when the section isn't rendered.
const pinnedSection = () => screen.queryByTestId('pinned-section');

describe('Layout — socket reconnecting pill', () => {
  // Plain fake timers: renderLayout settles on microtasks only, and auto-advance
  // would fire Layout's own timers outside act() between assertions.
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows "Reconnecting…" after the shared socket has been down for the delay and hides it on connect', async () => {
    // The mocked socket reports no `connected` flag, i.e. disconnected from mount.
    await renderLayout();
    expect(screen.queryByText('Reconnecting…')).toBeNull();

    act(() => { vi.advanceTimersByTime(RECONNECTING_PILL_DELAY_MS); });
    expect(screen.getByText('Reconnecting…')).toBeInTheDocument();

    // Every 'connect' handler Layout's hooks registered fires here, and some
    // of them refetch (mocked, resolving on microtasks) — settle inside act.
    await act(async () => {
      for (const [event, handler] of socket.on.mock.calls) if (event === 'connect') handler();
    });
    expect(screen.queryByText('Reconnecting…')).toBeNull();
  });
});

describe('Layout — manifest-derived sidebar structure', () => {
  it.each([false, true])('keeps global unread notifications off CoS navigation (collapsed: %s)', async (collapsed) => {
    localStorage.setItem('portos-sidebar-collapsed', String(collapsed));
    await renderLayout();

    const cos = screen.getByRole('link', { name: /^Chief of Staff/ });
    expect(cos).toHaveAttribute('href', '/cos/dashboard');
    expect(fireEvent.click(cos, { metaKey: true })).toBe(true);
    expect(screen.getByTestId('current-path')).toHaveTextContent('/brain/inbox');
    expect(cos).toHaveTextContent(/^Chief of Staff$/);
    fireEvent.click(cos);
    expect(screen.getByTestId('current-path')).toHaveTextContent('/cos/dashboard');
  });


  it('loads the lean apps list after the Apps section expands', async () => {
    api.getApps.mockClear();
    await renderLayout('/apps');

    expect(api.getApps).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Expand Apps' })));
    expect(api.getApps).toHaveBeenCalledWith({ silent: true, view: 'nav' });
  });

  it('promotes Start a Story to top-level Writing and keeps Create to 16 or fewer top-level sidebar rows', async () => {
    await renderLayout('/');
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    await act(async () => fireEvent.click(within(nav).getByRole('button', { name: 'Expand Create' })));

    // Start a Story is immediately visible in Create -> Writing without expanding Writers Room.
    expect(within(nav).getByRole('link', { name: 'Start a Story', exact: true })).toHaveAttribute('href', '/start-story');
    expect(within(nav).queryByRole('link', { name: 'FableLoom', exact: true })).not.toBeInTheDocument();

    // Creative Commissions is nested under Creative Director rather than a top-level Create row.
    expect(within(nav).queryByRole('link', { name: 'Creative Commissions', exact: true })).not.toBeInTheDocument();
    await act(async () => fireEvent.click(within(nav).getByRole('button', { name: 'Expand Creative Director' })));
    expect(within(nav).getByRole('link', { name: 'Creative Commissions', exact: true })).toHaveAttribute('href', '/creative-commission');

    // Verify top-level Create rows count is <= 16 while Writers Room / Catalog / Game / Music / 3D nest secondary tools.
    const createTopLevel = Object.keys(NAV_PRESENTATION)
      .map((path) => NAV_COMMANDS.find((c) => c.path === path))
      .filter((cmd) => cmd?.section === 'Create' && (!cmd.parentPath || NAV_PRESENTATION[cmd.path]?.dynamic));
    expect(createTopLevel.length).toBeLessThanOrEqual(16);
  });

  it('keeps NAV_PRESENTATION presentation-only and keyed to live manifest paths', () => {
    const manifestPaths = new Set(NAV_COMMANDS.map((command) => command.path));
    expect(Object.keys(NAV_PRESENTATION).filter((path) => !manifestPaths.has(path))).toEqual([]);
    for (const presentation of Object.values(NAV_PRESENTATION)) {
      expect(presentation).not.toHaveProperty('to');
      expect(presentation).not.toHaveProperty('label');
      expect(presentation).not.toHaveProperty('section');
      expect(presentation).not.toHaveProperty('feature');
      expect(presentation.icon).toBeTruthy();
    }
  });

  const sectionLandings = [
    ['/brain/inbox', 'Brain', '/brain/memory'],
    ['/calendar/agenda', 'Calendar', '/calendar/week'],
    ['/digital-twin/overview', 'Identity', '/digital-twin/personas'],
    ['/meatspace/overview', 'Health', '/meatspace/body'],
    ['/messages/inbox', 'Comms', '/messages/imessage/example-chat'],
    ['/post/launcher', 'Brain Training', '/post/morse/head-copy'],
    ['/goals/list', 'Goals', '/goals/tree'],
  ];

  it('renders and exposes a pin control for every public page tab', async () => {
    await renderLayout('/');
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    let expand = nav.querySelectorAll('button[aria-expanded="false"]');
    while (expand.length > 0) {
      await act(async () => expand.forEach((button) => fireEvent.click(button)));
      expand = nav.querySelectorAll('button[aria-expanded="false"]');
    }
    const links = [...nav.querySelectorAll('a[href]')];
    const hrefs = new Set(links.map((link) => link.getAttribute('href')));
    expect(Object.keys(NAV_PRESENTATION).filter(path => !hrefs.has(path))).toEqual([]);

    const tabs = NAV_COMMANDS.filter(command => command.tabGroup || command.tabId);
    const missingPins = tabs.filter(({ path }) =>
      !links.some(link => link.getAttribute('href') === path
        && within(link.parentElement).queryByRole('button', { name: /^Pin / })));
    expect(missingPins.map(({ path }) => path)).toEqual([]);

    const nestedTab = links.find(link => link.getAttribute('href') === '/media/gif');
    fireEvent.click(within(nestedTab.parentElement).getByRole('button', { name: /^Pin / }));
    expect(within(pinnedSection()).getByRole('link', { name: /GIF/i })).toHaveAttribute('href', '/media/gif');
    expect(JSON.parse(localStorage.getItem(PINNED_KEY))).toContain('/media/gif');
  });

  it.each([false, true])('keeps nested creative page tabs pinnable with sidebar collapsed=%s', async (collapsed) => {
    localStorage.setItem('portos-sidebar-collapsed', String(collapsed));
    await renderLayout('/');
    const createLink = screen.getByRole('link', { name: 'Create', exact: true });
    if (collapsed) await act(async () => fireEvent.mouseEnter(createLink.parentElement));
    else await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Expand Create' })));
    const nav = screen.getByRole('navigation', { name: collapsed ? 'Create pages' : 'Primary navigation' });
    if (!collapsed) {
      fireEvent.click(within(nav).getByRole('button', { name: 'Expand HTML Pages' }));
      fireEvent.click(within(nav).getByRole('button', { name: 'Expand Code Animation' }));
    }

    const paths = ['/html-pages/runs', '/html-pages/gallery', '/code-animation/run', '/code-animation/gallery', '/code-animation/production'];
    for (const path of paths) {
      const link = [...nav.querySelectorAll('a[href]')].find(link => link.getAttribute('href') === path);
      expect(link, path).toBeDefined();
      fireEvent.click(within(link.parentElement).getByRole('button', { name: /^Pin / }));
    }
    expect(JSON.parse(localStorage.getItem(PINNED_KEY))).toEqual(expect.arrayContaining(paths));
  });

  it.each(sectionLandings)('highlights the section for %s on a nested route', async (landing, label, activePath) => {
    await renderLayout(activePath);
    const workspace = screen.getAllByRole('link', { name: label, exact: true })
      .find(link => link.getAttribute('href') === landing);
    expect(workspace).toBeInTheDocument();
    expect(workspace).toHaveClass('text-port-accent');
  });

  it('keeps Chief of Staff pages directly accessible while highlighting only the selected page', async () => {
    await renderLayout('/cos/runs/events');
    const nav = within(screen.getByRole('navigation', { name: 'Primary navigation' }));
    expect(nav.getByRole('link', { name: 'Chief of Staff' })).toHaveClass('text-port-accent');
    expect(nav.getByRole('button', { name: 'Collapse Chief of Staff' })).toHaveAttribute('aria-expanded', 'true');
    expect(nav.getByRole('link', { name: 'System Tasks' })).toHaveAttribute('href', '/cos/jobs');
    expect(nav.getByRole('link', { name: 'Schedule Timeline' })).toHaveAttribute('href', '/cos/schedule/timeline');
    expect(nav.getByRole('link', { name: 'Run Events' })).toHaveAttribute('aria-current', 'page');
    expect(nav.getByRole('link', { name: 'Runs', exact: true })).not.toHaveAttribute('aria-current');
    expect(nav.getByRole('link', { name: 'Feature Agents' })).toHaveAttribute('href', '/feature-agents');
  });

  it('covers all sub-tabs for Settings, Digital Twin, and Messages in the destination icon registry', () => {
    const settingsPaths = [
      '/settings/general', '/settings/ai-assignments', '/settings/api-access', '/settings/autofixer',
      '/settings/backup', '/settings/credentials', '/settings/database', '/settings/features',
      '/settings/security', '/settings/sharing', '/settings/software',
      '/settings/telegram', '/settings/voice', '/settings/mortalloom',
      '/prompts', '/ai/presets', '/ai/harnesses', '/ai/services'
    ];
    for (const p of settingsPaths) {
      expect(NAV_PRESENTATION[p], `missing destination icon for settings path ${p}`).toBeDefined();
    }

    const digitalTwinTabs = [
      'overview', 'identity', 'personas', 'taste',
      'documents', 'import', 'accounts', 'interview', 'autobiography', 'enrich',
      'test', 'personality', 'voice', 'appearance', 'avatar-bio',
      'export'
    ];
    for (const tab of digitalTwinTabs) {
      const p = `/digital-twin/${tab}`;
      expect(NAV_PRESENTATION[p], `missing destination icon for digital twin tab ${p}`).toBeDefined();
    }
    expect(NAV_PRESENTATION['/goals/longevity'], 'missing destination icon for /goals/longevity').toBeDefined();

    const messageTabs = ['inbox', 'drafts', 'imessage', 'signal', 'contacts', 'sync', 'config'];
    for (const tab of messageTabs) {
      const p = `/messages/${tab}`;
      expect(NAV_PRESENTATION[p], `missing destination icon for message tab ${p}`).toBeDefined();
    }
  });
});

let desktopMedia;

beforeEach(() => {
  desktopMedia = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', vi.fn(() => desktopMedia));
  localStorage.clear();
  // The feature list is cached at module scope so every consumer shares one
  // fetch — drop it between tests so a case that flips a flag cannot leak.
  __resetInstanceFeatureCache();
  featureMock.features = allFeaturesOn();
  // __APP_VERSION__ is a Vite build-time define; undefined under vitest.
  vi.stubGlobal('__APP_VERSION__', 'test');
});

afterEach(() => {
  vi.unstubAllGlobals();
  api.listPipelineSeriesNames.mockResolvedValue([]);
  api.listUniverseNames.mockResolvedValue([]);
  api.listMusicVideoProjectNames.mockResolvedValue([]);
});

describe('Layout — pinned single nav rows', () => {
  it('keeps destination icons in pinned and recent rows, including nested and dynamic pages', async () => {
    const destinations = [
      ['/devtools/usage', 'Usage', 'lucide-chart-column'],
      ['/catalog/casting', 'Casting', 'lucide-drama'],
      ['/pipeline/series/example-series', 'Example Series', 'lucide-workflow'],
      ['/universes/example-universe', 'Example Universe', 'lucide-globe'],
    ];
    api.listPipelineSeriesNames.mockResolvedValue([{ id: 'example-series', name: 'Example Series' }]);
    api.listUniverseNames.mockResolvedValue([{ id: 'example-universe', name: 'Example Universe' }]);
    const savedPaths = destinations.map(([path]) => path === '/catalog/casting' ? '/casting' : path);
    localStorage.setItem(PINNED_KEY, JSON.stringify(savedPaths));
    localStorage.setItem(RECENT_KEY, JSON.stringify(savedPaths));
    await renderLayout();

    for (const [path, label, iconClass] of destinations) {
      const link = await within(pinnedSection()).findByRole('link', { name: label });
      expect(link).toHaveAttribute('href', path);
      expect(link.querySelector('svg')).toHaveClass(iconClass);
      fireEvent.click(within(pinnedSection()).getByRole('button', { name: `Unpin ${label}` }));
      const recentLink = await within(await screen.findByTestId('recent-section')).findByRole('link', { name: label });
      expect(recentLink).toHaveAttribute('href', path);
      expect(recentLink.querySelector('svg')).toHaveClass(iconClass);
    }
  });

  it('renders a pinned top-level single row (Dashboard) in the Pinned section', async () => {
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/']));
    await renderLayout();

    const pinned = pinnedSection();
    expect(pinned).toBeTruthy();
    // The Dashboard row resolved through navEntryByPath → its label links to '/'.
    const link = within(pinned).getByRole('link', { name: /Dashboard/i });
    expect(link).toHaveAttribute('href', '/');
    // And it carries the Unpin affordance (it's pinned).
    expect(within(pinned).getByRole('button', { name: /^Unpin Dashboard$/i })).toBeTruthy();
  });

  it('resolves every top-level single row by path into the Pinned section', async () => {
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/', '/review', '/openworld', '/goals/list']));
    await renderLayout();

    const pinned = pinnedSection();
    expect(within(pinned).getByRole('link', { name: /Dashboard/i })).toHaveAttribute('href', '/');
    expect(within(pinned).getByRole('link', { name: /Review Hub/i })).toHaveAttribute('href', '/review');
    expect(await within(pinned).findByRole('link', { name: /Eidoverse/i })).toHaveAttribute('href', '/eidoverse');
    expect(within(pinned).getByRole('link', { name: /Goals/i })).toHaveAttribute('href', '/goals/list');
  });

  it('omits the Pinned section entirely when nothing is pinned', async () => {
    await renderLayout();
    expect(pinnedSection()).toBeNull();
  });

  it('renders a pinned manifest-only path on the first paint, with no network mock', async () => {
    // `/ai/fleet` has a NAV_COMMANDS entry in an ungated core section (`Settings`)
    // but no sidebar presentation, so it resolves only through `manifestEntryByPath`.
    // That map is derived from the shell navigation data, so the row must be in the
    // DOM on the very first render — assert BEFORE the act() flush renderLayout does,
    // which is what a fetch-backed manifest would have needed to land.
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/ai/fleet']));
    render(
      <MemoryRouter initialEntries={['/settings/general']}>
        <Layout />
      </MemoryRouter>,
    );

    const pinned = pinnedSection();
    expect(pinned).toBeTruthy();
    expect(within(pinned).getByRole('link', { name: /Fleet/i })).toHaveAttribute('href', '/ai/fleet');
    await act(async () => {});
  });

  it('filters out an unknown pinned path while keeping the known one', async () => {
    // A stored path that maps to no nav leaf and no manifest entry resolves to
    // null and is dropped by resolveNavEntry; a known path beside it still renders.
    // Asserting the survivor (not just absence) proves the filter, not merely that
    // the section failed to render.
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/this/path/does/not/exist', '/openworld']));
    await renderLayout();

    const pinned = await screen.findByTestId('pinned-section');
    expect(await within(pinned).findByRole('link', { name: /Eidoverse/i })).toHaveAttribute('href', '/eidoverse');
    expect(within(pinned).getAllByRole('link')).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(PINNED_KEY))).toEqual(['/this/path/does/not/exist', '/eidoverse']);
  });
});

describe('Layout — instance feature gating', () => {
  // Rendering an UNGATED /devtools/* route auto-expands the Dev Tools section,
  // so its children are queryable without driving the disclosure — and the
  // expansion does not itself depend on a gated row surviving the filter.
  it('shows the DataDog and JIRA rows while those features are on', async () => {
    await renderLayout('/devtools/image-clean');

    expect(screen.getByRole('link', { name: 'DataDog' })).toHaveAttribute('href', '/devtools/datadog');
    expect(screen.getByRole('link', { name: 'JIRA' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'JIRA Reports' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Brain Training' })).toBeTruthy();
  });

  it('omits the retired Flows destination from Dev Tools, pinned and recent rows', async () => {
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/devtools/flows', '/eidoverse']));
    localStorage.setItem(RECENT_KEY, JSON.stringify(['/devtools/flows', '/goals/list']));
    await renderLayout('/devtools/image-clean');

    expect(screen.getByRole('link', { name: 'Image Cleaner' })).toBeTruthy();
    expect(within(pinnedSection()).getByRole('link', { name: 'Eidoverse' })).toBeTruthy();
    expect(within(screen.getByTestId('recent-section')).getByRole('link', { name: 'Goals' })).toHaveAttribute('href', '/goals/list');
    expect(screen.queryByRole('link', { name: 'Flows' })).toBeNull();
  });

  it('shows API Explorer inside Dev Tools navigation', async () => {
    await renderLayout('/api-reference/catalog');

    expect(NAV_COMMANDS.find((command) => command.path === '/api-reference/catalog')?.section).toBe('Dev Tools');
    expect(screen.getByRole('link', { name: 'API Explorer' })).toHaveAttribute('href', '/api-reference/catalog');
  });

  it('drops only the rows of the features this install turned off', async () => {
    featureMock.features = allFeaturesOn()
      .map((f) => (f.id === 'post' ? f : { ...f, enabled: false }));

    await renderLayout('/devtools/image-clean');

    expect(screen.queryByRole('link', { name: 'DataDog' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'JIRA' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'JIRA Reports' })).toBeNull();
    // Ungated Dev Tools rows and the Brain Training section stay put.
    expect(screen.getByRole('link', { name: 'Image Cleaner' })).toHaveAttribute('href', '/devtools/image-clean');
    expect(screen.getByRole('link', { name: 'Brain Training' })).toBeTruthy();
  });

  it('shows Settings > Features in the primary navigation', async () => {
    await renderLayout('/settings/features');

    expect(screen.getByRole('link', { name: 'Settings', exact: true })).toHaveClass('text-port-accent');
    expect(screen.getByRole('link', { name: 'Features' })).toHaveAttribute('href', '/settings/features');
  });

  it('shows and hides Eidoverse with its instance feature flag', async () => {
    await renderLayout('/eidoverse');
    expect(screen.getByRole('link', { name: 'Eidoverse' })).toHaveAttribute('href', '/eidoverse');

    featureMock.features = allFeaturesOn()
      .map((feature) => feature.id === 'eidoverse' ? { ...feature, enabled: false } : feature);
    act(() => window.dispatchEvent(new CustomEvent(INSTANCE_FEATURES_CHANGED, {
      detail: { features: featureMock.features },
    })));
    expect(screen.queryByRole('link', { name: 'Eidoverse' })).toBeNull();
  });

  it('shows and hides a saved feature-gated Settings destination with its instance feature flag', async () => {
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/settings/mortalloom']));
    await renderLayout('/settings/mortalloom');
    expect(within(pinnedSection()).getByRole('link', { name: 'MortalLoom' })).toHaveAttribute('href', '/settings/mortalloom');

    featureMock.features = allFeaturesOn()
      .map((feature) => feature.id === 'health' ? { ...feature, enabled: false } : feature);
    act(() => window.dispatchEvent(new CustomEvent(INSTANCE_FEATURES_CHANGED, {
      detail: { features: featureMock.features },
    })));
    expect(screen.queryByRole('link', { name: 'MortalLoom' })).toBeNull();
  });

  it('drops the whole POST section when POST is off', async () => {
    featureMock.features = allFeaturesOn()
      .map((f) => (f.id === 'post' ? { ...f, enabled: false } : f));

    await renderLayout('/devtools/image-clean');

    expect(screen.queryByRole('link', { name: 'Brain Training' })).toBeNull();
    expect(screen.getByRole('link', { name: 'DataDog' })).toBeTruthy();
  });

  it('drops the whole Health section when health tracking is off', async () => {
    featureMock.features = allFeaturesOn()
      .map((f) => (f.id === 'health' ? { ...f, enabled: false } : f));

    await renderLayout('/devtools/image-clean');

    expect(screen.queryByRole('link', { name: 'Health' })).toBeNull();
  });

  it('shows everything when the feature list cannot be read', async () => {
    api.getInstanceFeatures.mockRejectedValueOnce(new Error('offline'));

    await renderLayout('/devtools/image-clean');

    expect(screen.getByRole('link', { name: 'DataDog' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Brain Training' })).toBeTruthy();
  });
});

describe('Layout — Comms section', () => {
  it('keeps standalone Comms destinations alongside the Messages workspace', async () => {
    await renderLayout('/stacker-news');

    expect(screen.getByRole('link', { name: 'Comms', exact: true })).toHaveClass('text-port-accent');
    expect(screen.getByRole('link', { name: 'Messages' })).not.toHaveClass('text-port-accent');
    expect(screen.getByRole('link', { name: 'Stacker News' })).toHaveAttribute('href', '/stacker-news');
    expect(screen.getByRole('link', { name: 'X', exact: true })).toHaveAttribute('href', '/x');
  });

  it('feature-gates saved messaging tabs and preserves their own labels and active state', async () => {
    featureMock.features = [...allFeaturesOn(), { id: 'imessage', label: 'iMessage', enabled: false }];
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/messages/imessage', '/messages/signal', '/messages/inbox']));
    localStorage.setItem(RECENT_KEY, JSON.stringify(['/messages/drafts']));

    await renderLayout('/messages/signal');

    const pinned = within(pinnedSection());
    expect(pinned.queryByRole('link', { name: 'iMessage' })).toBeNull();
    const signal = pinned.getByRole('link', { name: 'Signal' });
    expect(signal).toHaveAttribute('href', '/messages/signal');
    expect(signal).toHaveClass('text-port-accent');
    expect(signal.querySelector('svg')).toHaveClass('lucide-message-square');
    expect(pinned.getByRole('link', { name: 'Comms: Inbox' })).not.toHaveClass('text-port-accent');
    expect(screen.getByRole('link', { name: 'Messages' })).not.toHaveClass('text-port-accent');
    expect(screen.getByRole('link', { name: 'Comms' })).toHaveClass('text-port-accent');
    const recent = within(screen.getByTestId('recent-section'));
    expect(recent.getByRole('link', { name: 'Drafts' })).toHaveAttribute('href', '/messages/drafts');
  });
});

describe('Layout — record pages in Recent and Pinned', () => {
  it('shows one recent row per app and opens its most recently visited tab', async () => {
    api.getApps.mockResolvedValueOnce([
      { id: 'portos-default', name: 'PortOS' },
      { id: 'other-app', name: 'PortOS' },
    ]);
    localStorage.setItem(RECENT_KEY, JSON.stringify([
      '/apps/portos-default/issues', '/apps/portos-default/overview',
      '/apps/portos-default', '/apps/other-app', '/apps/issues',
    ]));
    localStorage.setItem(RECORD_TITLES_KEY, JSON.stringify({
      '/apps/portos-default/issues': 'PortOS',
      '/apps/portos-default/overview': 'PortOS',
    }));

    await renderLayout('/');

    const recent = within(screen.getByTestId('recent-section'));
    expect(recent.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([
      '/apps/portos-default/issues', '/apps/other-app', '/apps/issues',
    ]);
    // A tab's parent row is the app itself, so its name is printed once. The second app shares the label and formats as Section: Label.
    expect(recent.getAllByRole('link', { name: /PortOS/ }).map(link => link.textContent)).toEqual(['PortOS', 'Apps: PortOS']);
    expect(JSON.parse(localStorage.getItem(RECENT_KEY))).toEqual([
      '/', '/apps/portos-default/issues', '/apps/other-app', '/apps/issues',
    ]);
  });

  it('keeps record visits as parent-page rows and names them by their stored record title', async () => {
    localStorage.setItem(RECENT_KEY, JSON.stringify(['/mood-boards/b-1', '/storyboards/s-1', '/mood-boards/b-2', '/storyboards/s-2', '/mood-boards/b-3']));
    localStorage.setItem(RECORD_TITLES_KEY, JSON.stringify({ '/mood-boards/b-1': 'Autumn palette', '/storyboards/gone': 'Not in Recent' }));

    await renderLayout('/');

    const recent = within(screen.getByTestId('recent-section'));
    // Visiting the home page takes the fifth slot; the other four records all render.
    expect(recent.getAllByRole('link')).toHaveLength(4);
    const named = recent.getByRole('link', { name: /Autumn palette/ });
    expect(named).toHaveAttribute('href', '/mood-boards/b-1');
    expect(named).toHaveTextContent('Mood Boards');
    // Records that never published a title read as their page and still open the record.
    expect(recent.getAllByRole('link', { name: /Storyboards/ }).map((link) => link.getAttribute('href'))).toEqual(['/storyboards/s-1', '/storyboards/s-2']);
    // A title for a path that left Recent and Pinned is pruned.
    expect(JSON.parse(localStorage.getItem(RECORD_TITLES_KEY))).toEqual({ '/mood-boards/b-1': 'Autumn palette' });
  });

  it('names a pinned record page and tells same-named rows apart', async () => {
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/mood-boards/b-1', '/messages/inbox', '/brain/inbox', '/mood-boards']));
    localStorage.setItem(RECORD_TITLES_KEY, JSON.stringify({ '/mood-boards/b-1': 'Autumn palette' }));

    await renderLayout('/');

    const pinned = within(pinnedSection());
    expect(pinned.getByRole('link', { name: /Autumn palette/ })).toHaveAttribute('href', '/mood-boards/b-1');
    const names = pinned.getAllByRole('link').map((link) => link.textContent);
    expect(new Set(names).size).toBe(names.length);
    expect(pinned.getByRole('link', { name: 'Comms: Inbox' })).toHaveAttribute('href', '/messages/inbox');
    expect(pinned.getByRole('link', { name: 'Brain: Inbox' })).toHaveAttribute('href', '/brain/inbox');
    // A unique label carries no caption.
    expect(pinned.getByRole('link', { name: /^Mood Boards$/ })).toHaveAttribute('href', '/mood-boards');
  });

  it('formats duplicate RECENT tab labels as Section: Label without redundant captions while keeping top-level Dashboard plain', async () => {
    localStorage.setItem(RECENT_KEY, JSON.stringify(['/', '/apps', '/devtools/dashboard']));

    await renderLayout('/brain/inbox');

    const recent = within(screen.getByTestId('recent-section'));
    const topDashboard = recent.getByRole('link', { name: 'Dashboard' });
    expect(topDashboard).toHaveAttribute('href', '/');
    expect(topDashboard.textContent).toBe('Dashboard');

    const appsDashboard = recent.getByRole('link', { name: 'Apps: Dashboard' });
    expect(appsDashboard).toHaveAttribute('href', '/apps');
    expect(appsDashboard.textContent).toBe('Apps: Dashboard');

    const devToolsDashboard = recent.getByRole('link', { name: 'Dev Tools: Dashboard' });
    expect(devToolsDashboard).toHaveAttribute('href', '/devtools/dashboard');
    expect(devToolsDashboard.textContent).toBe('Dev Tools: Dashboard');
  });
});

describe('Layout — System Resources location state', () => {
  it('keeps Dev Tools expanded and System Resources active on every subtab', async () => {
    await renderLayout('/system-resources/storage');

    const link = screen.getByRole('link', { name: 'System Resources' });
    expect(link).toHaveAttribute('href', '/system-resources/overview');
    expect(link.className).toContain('text-port-accent');
  });
});

it('announces the new document title on Push and Back, leaving tab replacements quiet', async () => {
  function TitledLayout() {
    const documentTitle = useDocumentTitle();
    return <Layout documentTitle={documentTitle} />;
  }
  const router = createMemoryRouter([{ path: '*', element: <TitledLayout /> }], {
    initialEntries: ['/brain/inbox'],
  });
  const { container } = render(<RouterProvider router={router} />);
  const announcement = container.querySelector('[role="status"][aria-live="polite"][aria-atomic="true"]');
  expect(announcement).toBeInTheDocument();
  await act(async () => {});
  expect(announcement).toBeEmptyDOMElement();

  await act(async () => router.navigate('/settings/general'));
  expect(announcement).toHaveTextContent(/General/);
  expect(announcement.textContent).toBe(document.title);
  const pushedTitle = announcement.textContent;

  await act(async () => router.navigate('/settings/features', { replace: true }));
  expect(document.title).toMatch(/Features/);
  expect(announcement.textContent).toBe(pushedTitle);

  await act(async () => router.navigate(-1));
  expect(announcement).toHaveTextContent(/Inbox/);
  expect(announcement.textContent).toBe(document.title);
});

it('announces async record titles and re-announces identical consecutive route titles', async () => {
  let setRecordName;
  let bumpUnrelated;
  function TitledLayout() {
    const documentTitle = useDocumentTitle();
    const [name, setName] = useState();
    const [, setTick] = useState(0);
    setRecordName = setName;
    bumpUnrelated = () => setTick((n) => n + 1);
    useRecordTitle(name);
    return <Layout documentTitle={documentTitle} />;
  }
  const router = createMemoryRouter([{ path: '*', element: <TitledLayout /> }], {
    initialEntries: ['/brain/inbox'],
  });
  const { container } = render(<RouterProvider router={router} />);
  const announcement = container.querySelector('[role="status"][aria-live="polite"][aria-atomic="true"]');
  await act(async () => {});

  const observed = [];
  const observer = new MutationObserver(() => {
    observed.push(announcement.textContent);
  });
  observer.observe(announcement, { childList: true, characterData: true, subtree: true });

  await act(async () => router.navigate('/mood-boards/b-1'));
  const baseTitle = document.title;
  expect(baseTitle).toMatch(/Mood Boards/);
  expect(announcement.textContent).toBe(baseTitle);

  // Unrelated re-render with the same (location.key, documentTitle) must not re-announce.
  observed.length = 0;
  await act(async () => bumpUnrelated());
  expect(observed).toEqual([]);

  // Consecutive push to another record route with the same initial title clears before re-applying.
  await act(async () => router.navigate('/mood-boards/b-2'));
  await waitFor(() => expect(announcement.textContent).toBe(baseTitle));
  expect(observed).toEqual(['', baseTitle]);

  // Async record title resolution on the current navigated route announces the updated title.
  observed.length = 0;
  await act(async () => setRecordName('Autumn palette'));
  expect(document.title).toMatch(/^Autumn palette · /);
  expect(announcement.textContent).toBe(document.title);
  expect(observed).toEqual([document.title]);
  observer.disconnect();
});

describe('Layout — section destinations', () => {
  it('keeps a Models task route and its owning sidebar destination active', async () => {
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/models/performance/results']));
    await renderLayout('/models/performance/results');

    expect(screen.getByRole('link', { name: 'Models' })).toHaveClass('text-port-accent');
    expect(screen.getByRole('link', { name: 'Performance' })).toHaveClass('text-port-accent');
    expect(within(pinnedSection()).getByRole('link', { name: 'Performance Results' })).toHaveClass('text-port-accent');
    expect(screen.getByRole('link', { name: 'Model Library' })).not.toHaveClass('text-port-accent');
  });

  it('opens LLMs when the Models section label is clicked', async () => {
    await renderLayout();

    fireEvent.click(screen.getByRole('link', { name: 'Models' }));

    expect(screen.getByTestId('current-path')).toHaveTextContent('/models/llms');
  });
});

describe('Layout — persistent mobile touch targets', () => {
  const expectAtLeast44px = (element) => {
    expect(element.className).toContain('min-w-[44px]');
    expect(element.className).toContain('min-h-[44px]');
  };

  it('keeps navigation and header controls 44px through the mobile layout', async () => {
    await renderLayout();

    const openMenu = screen.getByRole('button', { name: 'Open navigation menu' });
    const closeMenu = screen.getByRole('button', { name: 'Close sidebar' });
    expectAtLeast44px(openMenu);
    expectAtLeast44px(closeMenu);
    expect(openMenu.closest('header')?.className).toContain('lg:hidden');
    expect(closeMenu.className).toContain('lg:hidden');

    const searchButtons = screen.getAllByRole('button', { name: 'Open command palette' });
    expect(searchButtons).toHaveLength(2);
    searchButtons.forEach(expectAtLeast44px);
    expect(within(screen.getByRole('banner')).getByRole('button', { name: 'Open command palette' })).toBeInTheDocument();
    const voiceCall = within(screen.getByRole('banner')).getByRole('link', { name: 'Open Voice Call' });
    expectAtLeast44px(voiceCall);
    expect(voiceCall).toHaveAttribute('href', '/voice/call');
    expect(screen.queryByRole('link', { name: 'Ambient display' })).not.toBeInTheDocument();

    const themeToggles = screen.getAllByRole('button', { name: 'Toggle day/night mode' });
    expect(themeToggles).toHaveLength(2);
    themeToggles.forEach((toggle) => {
      expectAtLeast44px(toggle);
      expect(toggle.className).toContain('lg:min-w-0');
      expect(toggle.className).toContain('lg:min-h-0');
      expect(toggle.className).not.toContain('sm:min-w-0');
      expect(toggle.className).not.toContain('sm:min-h-0');
    });
  });

  it('opens the command palette from the mobile header search button', async () => {
    await renderLayout();
    const dispatchSpy = vi.spyOn(document, 'dispatchEvent');

    fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'Open command palette' }));

    expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({ type: CMD_K_SEARCH_OPEN_EVENT }));
    dispatchSpy.mockRestore();
  });

  it('renders NotificationDropdown in both mobile topbar and desktop sidebar footer with correct placement', async () => {
    await renderLayout();

    const mobileDropdown = within(screen.getByRole('banner')).getByTestId('notification-dropdown');
    expect(mobileDropdown).toBeInTheDocument();
    expect(mobileDropdown).toHaveAttribute('data-position', 'below');

    const sidebar = document.getElementById('app-sidebar');
    const desktopDropdown = within(sidebar).getByTestId('notification-dropdown');
    expect(desktopDropdown).toBeInTheDocument();
    expect(desktopDropdown).toHaveAttribute('data-position', 'above');
  });

  it('expands section children when the mobile sidebar opens from a collapsed desktop preference', async () => {
    localStorage.setItem('portos-sidebar-collapsed', 'true');
    await renderLayout('/');

    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Expand Create' })));

    expect(screen.getByRole('link', { name: 'Start a Story' })).toHaveAttribute('href', '/start-story');
  });

  it('enlarges grandchild navigation links to at least 44px on mobile viewports while staying compact on desktop', async () => {
    api.listPipelineSeriesNames.mockResolvedValue([{ id: 'example', name: 'Example Series' }]);
    api.listUniverseNames.mockResolvedValue([{ id: 'example', name: 'Example Universe' }]);
    api.listMusicVideoProjectNames.mockResolvedValue([{ id: 'example', name: 'Example Video' }]);
    await renderLayout('/');

    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Expand Create' })));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Expand Series Pipeline' }));
      fireEvent.click(screen.getByRole('button', { name: 'Expand Universes' }));
      fireEvent.click(screen.getByRole('button', { name: 'Expand Music Video' }));
    });

    const seriesLink = screen.getByRole('link', { name: 'Example Series' });
    const universeLink = screen.getByRole('link', { name: 'Example Universe' });
    const videoLink = screen.getByRole('link', { name: 'Example Video' });

    for (const link of [seriesLink, universeLink, videoLink]) {
      expect(link.className).toContain('min-h-[44px]');
      expect(link.className).toContain('flex');
      expect(link.className).toContain('items-center');
      expect(link.className).toContain('lg:min-h-0');
      expect(link.className).toContain('pointer-coarse:min-h-11');
      expect(within(link.parentElement).getByRole('button', { name: /^Pin / })).toBeInTheDocument();
    }
  });

  it('keeps primary and working-set links plus section toggles at least 44px', async () => {
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/review']));
    await renderLayout('/');
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }));

    const reviewLinks = screen.getAllByRole('link', { name: /Review Hub/ });
    const createSection = screen.getByRole('link', { name: 'Create', exact: true });
    for (const link of reviewLinks) {
      expect(link.className).toContain('min-h-[44px]');
      expect(link.className).toContain('items-center');
      expect(link.className).toContain('lg:min-h-0');
      expect(link.className).toContain('pointer-coarse:min-h-11');
    }
    expect(createSection.className).toContain('min-h-[44px]');
    expect(createSection.className).toContain('lg:min-h-0');
    expect(createSection.className).toContain('pointer-coarse:min-h-11');
  });

  it('enlarges collapsed flyout grandchild navigation links on coarse viewports while staying compact on desktop', async () => {
    localStorage.setItem('portos-sidebar-collapsed', 'true');
    api.listPipelineSeriesNames.mockResolvedValue([{ id: 'example', name: 'Example Series' }]);
    await renderLayout('/');

    const createButton = screen.getByRole('link', { name: 'Create' });
    await act(async () => fireEvent.mouseEnter(createButton.parentElement));

    const flyoutNav = screen.getByRole('navigation', { name: 'Create pages' });
    const seriesFlyoutLink = within(flyoutNav).getByRole('link', { name: 'Example Series' });

    expect(seriesFlyoutLink.className).toContain('min-h-[44px]');
    expect(seriesFlyoutLink.className).toContain('flex');
    expect(seriesFlyoutLink.className).toContain('items-center');
    expect(seriesFlyoutLink.className).toContain('lg:min-h-0');
    expect(seriesFlyoutLink.className).toContain('lg:block');
    expect(seriesFlyoutLink.className).toContain('pointer-coarse:min-h-11');
  });
});

describe('Layout — nav footer', () => {
  it('opens release notes with a direct link to /capabilities', async () => {
    localStorage.setItem('portos-sidebar-collapsed', 'true');
    await renderLayout();
    const version = screen.getByRole('button', { name: /PortOS vtest: What's new and setup/ });
    fireEvent.click(version);

    const guide = within(await screen.findByRole('dialog', { name: "What's new and setup" }));
    expect(guide.getByRole('region', { name: 'Installed release notes' })).toBeInTheDocument();
    expect(guide.getByRole('link', { name: 'Setup & Capabilities' })).toHaveAttribute('href', '/capabilities');
    expect(guide.getByRole('link', { name: 'Manage updates' })).toHaveAttribute('href', '/apps/portos-default/update');
    expect(guide.queryByRole('button', { name: '2. Set up features' })).not.toBeInTheDocument();

    fireEvent.click(guide.getByRole('link', { name: 'Setup & Capabilities' }));
    expect(screen.getByTestId('current-path')).toHaveTextContent('/capabilities');
    expect(screen.queryByRole('dialog', { name: "What's new and setup" })).not.toBeInTheDocument();
  });

  it('closes the release guide and navigates to Manage updates', async () => {
    await renderLayout();
    fireEvent.click(screen.getByRole('button', { name: /PortOS vtest:/ }));
    const guide = within(await screen.findByRole('dialog', { name: "What's new and setup" }));
    fireEvent.click(guide.getByRole('link', { name: 'Manage updates' }));
    await waitFor(() => {
      expect(screen.getByTestId('current-path')).toHaveTextContent('/apps/portos-default/update');
      expect(screen.queryByRole('dialog', { name: "What's new and setup" })).not.toBeInTheDocument();
    });
    await act(async () => {});
  });

  it('closes the release guide before the mobile sidebar and returns focus to the version', async () => {
    desktopMedia.matches = false;
    await renderLayout();
    const menu = screen.getByRole('button', { name: 'Open navigation menu' });
    fireEvent.click(menu);
    const version = screen.getByRole('button', { name: /PortOS vtest:/ });
    fireEvent.click(version);

    const guide = within(await screen.findByRole('dialog', { name: "What's new and setup" }));
    const close = guide.getByRole('button', { name: 'Close' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Escape' });
    expect(version).toHaveFocus();
    expect(menu).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(version, { key: 'Escape' });
    expect(menu).toHaveFocus();
    expect(menu).toHaveAttribute('aria-expanded', 'false');
  });

  it('opens the command palette from the footer search button', async () => {
    await renderLayout();
    const dispatchSpy = vi.spyOn(document, 'dispatchEvent');
    const footer = screen.getByText(/^vtest$/).closest('.border-t');

    const searchButton = within(footer).getByRole('button', { name: 'Open command palette' });
    fireEvent.click(searchButton);

    expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({ type: CMD_K_SEARCH_OPEN_EVENT }));
    dispatchSpy.mockRestore();
  });

  it('renders a compact footer layout preventing controls from overflowing the sidebar', async () => {
    await renderLayout();

    const version = screen.getByText(/^vtest$/);
    expect(version.className).toContain('text-xs');
    expect(version.className).toContain('shrink-0');

    const footer = version.closest('.border-t');
    expect(footer).toBeTruthy();
    expect(footer.className).toContain('px-3');
    expect(footer.className).toContain('py-2.5');

    const row = version.parentElement;
    expect(row.className).toContain('pointer-fine:lg:flex-row');
    expect(row.className).toContain('pointer-fine:lg:justify-between');

    const iconsContainer = row.querySelector('.flex.items-center');
    expect(iconsContainer.className).toContain('gap-0.5');
    expect(iconsContainer.className).toContain('min-w-0');
    expect(iconsContainer.className).toContain('max-w-full');
    expect(iconsContainer.className).toContain('flex-wrap');
    expect(iconsContainer.className).toContain('pointer-fine:lg:flex-nowrap');
  });
});

describe('Layout — dynamic third-level navigation', () => {
  it('collapses and expands the Series and Universes children', async () => {
    api.listPipelineSeriesNames.mockResolvedValue([{ id: 'series-1', name: 'Example Series' }]);
    api.listUniverseNames.mockResolvedValue([{ id: 'universe-1', name: 'Example Universe' }]);

    await renderLayout('/media');

    // Third-level dynamic lists start collapsed until expanded or navigated into.
    expect(screen.queryByRole('link', { name: 'Example Series' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Example Universe' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Expand Series Pipeline' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand Universes' }));

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Example Series' })).toHaveAttribute('href', '/pipeline/series/series-1');
      expect(screen.getByRole('link', { name: 'Example Universe' })).toHaveAttribute('href', '/universes/universe-1');
    });

    const collapseSeries = screen.getByRole('button', { name: 'Collapse Series Pipeline' });
    const collapseUniverses = screen.getByRole('button', { name: 'Collapse Universes' });
    fireEvent.click(collapseSeries);
    fireEvent.click(collapseUniverses);
    expect(screen.queryByRole('link', { name: 'Example Series' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Example Universe' })).toBeNull();
  });

  it('lists music video projects under Music Video with theme-aware status icons and highlights the open project', async () => {
    api.listMusicVideoProjectNames.mockResolvedValue([
      { id: 'mv-1', name: 'Example Video', isCompleted: true },
      { id: 'mv-2', name: null, isCompleted: false },
    ]);

    await renderLayout('/music-video/mv-1/shots');

    const project = await screen.findByRole('link', { name: 'Example Video' });
    expect(project).toHaveAttribute('href', '/music-video/mv-1');
    expect(project).toHaveAttribute('aria-current', 'page');
    expect(project).toHaveAttribute('title', 'Example Video (Completed)');
    expect(project.querySelector('svg')).toHaveClass('text-port-success');

    const untitled = screen.getByRole('link', { name: '(untitled music video)' });
    expect(untitled).toHaveAttribute('href', '/music-video/mv-2');
    expect(untitled).toHaveAttribute('title', '(untitled music video) (In progress)');
    expect(untitled.querySelector('svg')).toHaveClass('text-port-warning');

    fireEvent.click(screen.getByRole('button', { name: 'Collapse Music Video' }));
    expect(screen.queryByRole('link', { name: 'Example Video' })).toBeNull();
  });

  it('opens Create on a catalog record and nests hub pages under their hub', async () => {
    await renderLayout('/casting/example-cast-member');

    expect(screen.getByRole('button', { name: 'Collapse Create' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Catalog' })).toHaveClass('text-port-accent');
    expect(screen.getByRole('link', { name: 'Media Gen' })).toHaveAttribute('href', '/media');
    expect(screen.getByRole('link', { name: 'Casting' })).toHaveAttribute('href', '/catalog/casting');
    expect(screen.getByRole('link', { name: 'Writers Room' })).toHaveAttribute('href', '/writers-room');
    // World Builder lives under 3D, and its project tabs get no rows of their own.
    fireEvent.click(screen.getByRole('button', { name: 'Expand 3D' }));
    expect(screen.getAllByRole('link', { name: /^World Builder/ })).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Collapse Catalog' }));
    expect(screen.queryByRole('link', { name: 'Casting' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand Catalog' }));
    expect(screen.getByRole('link', { name: 'Casting' })).toHaveAttribute('href', '/catalog/casting');
  });

  it('updates dynamic apps navigation when apps:changed is emitted', async () => {
    let appsChangedHandler;
    socket.on.mockImplementation((event, handler) => {
      if (event === 'apps:changed') appsChangedHandler = handler;
    });
    api.getApps.mockResolvedValueOnce([]);
    await renderLayout('/apps');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Expand Apps' })));

    expect(screen.queryByRole('link', { name: 'Super New App' })).not.toBeInTheDocument();

    api.getApps.mockResolvedValueOnce([{ id: 'super-new-app', name: 'Super New App' }]);
    await act(async () => {
      appsChangedHandler?.();
    });

    expect(await screen.findByRole('link', { name: 'Super New App' })).toBeInTheDocument();
  });
});

// The sidebar's section grouping used to be three numeric slices into a single
// flat SECTION_ORDER array, so inserting a section at its alphabetical position
// silently pushed a real section (e.g. Settings) past the "More" divider with
// nothing to catch it. The groups are named lists now; this locks the two
// invariants that made the slices fragile.
describe('Layout — sidebar section grouping', () => {
  const alphabetical = (list) => [...list].sort((a, b) => a.localeCompare(b));

  // The two lists are one alphabetical run split by the standalone Goals row, so
  // splicing that row's label back in at the split point must re-form a sorted
  // list. That pins BOTH the ordering within each list and where the split sits:
  // moving a section across the Goals boundary lands it out of order here, which
  // per-list sort checks would happily accept.
  it('reads as one alphabetical run through the Goals group', () => {
    const goalsLabel = NAV_COMMANDS.find((command) => command.path === '/goals/list').label;
    const run = [...SECTIONS_BEFORE_GOALS, goalsLabel, ...SECTIONS_AFTER_GOALS];
    expect(run).toEqual(alphabetical(run));
  });

  // SECTIONS_BELOW_MORE is deliberately NOT part of that run — it is the
  // below-the-fold bucket — so it is exempt from the sort check but still has to
  // be disjoint and complete.
  it('groups every presented section exactly once', () => {
    const grouped = [...SECTIONS_BEFORE_GOALS, ...SECTIONS_AFTER_GOALS, ...SECTIONS_BELOW_MORE];
    expect(new Set(grouped).size).toBe(grouped.length);

    // Main is pinned above the named lists. Goals is explicitly inserted
    // between the first two lists, so neither belongs to a named list.
    const UNGROUPED_SECTIONS = new Set(['Main', 'Goals']);
    const sectionByPath = new Map(NAV_COMMANDS.map((command) => [command.path, command.section]));
    const presented = new Set(
      Object.keys(NAV_PRESENTATION)
        .map((path) => sectionByPath.get(path))
        .filter((section) => section && !UNGROUPED_SECTIONS.has(section)),
    );
    expect(alphabetical([...presented])).toEqual(alphabetical(grouped));
  });
});

describe('Layout — keyboard navigation shell', () => {
  it('moves skip-link focus into main content', async () => {
    // <main> belongs to the route's shell (PageShell.jsx), not to Layout itself.
    render(
      <MemoryRouter initialEntries={['/brain/inbox']}>
        <Routes>
          <Route element={<Layout />}>
            <Route element={<PaddedMain />}>
              <Route path="*" element={<div>Page</div>} />
            </Route>
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await act(async () => {});
    const skipLink = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skipLink).toHaveClass('focus:bg-port-accent', 'focus:text-port-on-accent');
    expect(skipLink).not.toHaveClass('focus:outline-hidden');
    skipLink.focus();
    fireEvent.click(skipLink);
    expect(screen.getByRole('main')).toHaveFocus();
    expect(screen.getByRole('main')).toHaveAttribute('tabindex', '-1');
  });

  it('hides closed mobile links, traps open navigation, and restores the menu button on dismissal', async () => {
    desktopMedia.matches = false;
    const { container } = await renderLayout();
    const sidebar = container.querySelector('#app-sidebar');
    const opener = screen.getByRole('button', { name: 'Open navigation menu' });
    expect(sidebar).toHaveAttribute('inert');
    expect(sidebar).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();

    fireEvent.click(opener);
    expect(sidebar).not.toHaveAttribute('inert');
    expect(sidebar).not.toHaveAttribute('aria-hidden');
    expect(screen.getByRole('dialog', { name: 'Navigation menu' })).toBe(sidebar);
    expect(sidebar).toHaveAttribute('aria-modal', 'true');
    const mainWrapper = opener.closest('header').parentElement;
    expect(mainWrapper).toHaveAttribute('inert');
    expect(mainWrapper).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getAllByRole('button', { name: 'Close sidebar' })).toHaveLength(1);
    expect(sidebar.contains(document.activeElement)).toBe(true);
    const first = document.activeElement;
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    const last = document.activeElement;
    expect(last).not.toBe(first);
    expect(sidebar.contains(last)).toBe(true);
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'Escape' });
    expect(opener).toHaveFocus();
    expect(opener).toHaveAttribute('aria-expanded', 'false');
    expect(sidebar).toHaveAttribute('inert');
    expect(sidebar).not.toHaveAttribute('role');
    expect(sidebar).not.toHaveAttribute('aria-modal');
    expect(mainWrapper).not.toHaveAttribute('inert');
    expect(mainWrapper).not.toHaveAttribute('aria-hidden');

    fireEvent.click(opener);
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Close sidebar' }));
    expect(opener).toHaveFocus();
    fireEvent.click(opener);
    fireEvent.click(screen.getByTestId('mobile-nav-scrim'));
    expect(opener).toHaveFocus();
    expect(sidebar).toHaveAttribute('inert');
  });

  it('hands off keyboard focus to each new page and restores the opener for the current page', async () => {
    desktopMedia.matches = false;
    localStorage.setItem(PINNED_KEY, JSON.stringify(['/apps/create']));
    const user = userEvent.setup();
    // A lazy page whose chunk is still loading, as every App.jsx page starts out.
    const appsChunk = Promise.withResolvers();
    const AppsPage = lazy(() => appsChunk.promise);
    const router = createMemoryRouter(createRoutesFromElements(
      <Route element={<Layout />}>
        <Route element={<PaddedMain />}>
          <Route index element={<h1>Dashboard</h1>} />
          <Route path="apps/create" element={<><h1>Create App</h1><button type="button">Save app</button></>} />
        </Route>
        <Route element={<FullWidthMain />}>
          <Route path="apps" element={<AppsPage />} />
        </Route>
      </Route>,
    ));
    render(<RouterProvider router={router} />);
    await act(async () => {});
    const opener = screen.getByRole('button', { name: 'Open navigation menu' });
    const openMenu = async () => {
      opener.focus();
      await user.keyboard('{Enter}');
      return screen.getByRole('dialog', { name: 'Navigation menu' });
    };
    const select = async (item) => {
      item.focus();
      await user.keyboard('{Enter}');
      expect(screen.queryByRole('dialog', { name: 'Navigation menu' })).not.toBeInTheDocument();
    };

    let menu = await openMenu();
    await select(within(menu).getByRole('link', { name: 'Dashboard', exact: true }));
    expect(opener).toHaveFocus();

    menu = await openMenu();
    await select(within(menu).getByRole('link', { name: 'Apps', exact: true }));
    // The new shell's main takes focus while its page chunk loads.
    expect(screen.getByRole('main')).toHaveFocus();
    expect(screen.queryByRole('heading', { name: 'Dashboard' })).not.toBeInTheDocument();
    await act(async () => appsChunk.resolve({ default: () => <><h1>Apps</h1><button type="button">Filter apps</button></> }));
    expect(screen.getByRole('main')).toHaveFocus();
    expect(within(screen.getByRole('main')).getByRole('heading', { name: 'Apps' })).toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Filter apps' })).toHaveFocus();

    menu = await openMenu();
    const pinned = within(menu).getByTestId('pinned-section');
    await select(within(pinned).getByRole('link', { name: 'Create App' }));
    expect(screen.getByRole('main')).toHaveFocus();
    expect(within(screen.getByRole('main')).getByRole('heading', { name: 'Create App' })).toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Save app' })).toHaveFocus();
  });

  it('moves keyboard focus into the new page only when the pressed control left with the old one', async () => {
    const user = userEvent.setup();
    const sectionCode = Promise.withResolvers();
    const Section = lazyDomainRoutes(() => sectionCode.promise);
    function OwnFieldPage() {
      const fieldRef = useRef(null);
      useEffect(() => { fieldRef.current.focus(); }, []);
      return <input ref={fieldRef} aria-label="Example note" />;
    }
    const router = createMemoryRouter(createRoutesFromElements(
      <Route element={<Layout />}>
        <Route element={<PaddedMain />}>
          <Route path="brain/inbox" element={<><Link to="/apps">Example app</Link><Link to="/post/own-field">Example form</Link></>} />
          <Route path="post/own-field" element={<OwnFieldPage />} />
          <Route path="*" element={<button type="button">First control</button>} />
        </Route>
        <Route path="apps" element={<Section />} />
      </Route>,
    ), { initialEntries: ['/brain/inbox'] });
    render(<RouterProvider router={router} />);
    await act(async () => {});
    expect(document.body).toHaveFocus();
    const press = async (link) => {
      link.focus();
      await user.keyboard('{Enter}');
    };

    // The section's placeholder has the focus until its code replaces it with a <main> of its own.
    await press(screen.getByRole('link', { name: 'Example app' }));
    const placeholder = screen.getByRole('main');
    expect(placeholder).toHaveFocus();
    await act(async () => sectionCode.resolve({
      default: () => <main id="main-content" tabIndex={-1}><button type="button">Filter apps</button></main>,
    }));
    expect(placeholder).not.toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Filter apps' })).toHaveFocus();

    // Back, from a control that leaves with its page.
    await act(async () => router.navigate(-1));
    expect(screen.getByRole('main')).toHaveFocus();

    await press(screen.getByRole('link', { name: 'Example form' }));
    expect(screen.getByRole('textbox', { name: 'Example note' })).toHaveFocus();

    const sidebarLink = screen.getByRole('link', { name: 'Dashboard' });
    await press(sidebarLink);
    expect(screen.getByRole('button', { name: 'First control' })).toBeInTheDocument();
    expect(sidebarLink).toHaveFocus();

    // Another query is the same page.
    sidebarLink.blur();
    await act(async () => router.navigate('/?example=1'));
    expect(document.body).toHaveFocus();
  });

  it('dismisses a portaled theme picker before closing its mobile sidebar', async () => {
    desktopMedia.matches = false;
    const { container } = await renderLayout();
    const sidebar = container.querySelector('#app-sidebar');
    const opener = screen.getByRole('button', { name: 'Open navigation menu' });
    fireEvent.click(opener);
    const themeButton = within(sidebar).getByRole('button', { name: 'Switch theme. Current theme: Test' });
    fireEvent.click(themeButton);
    const option = await screen.findByRole('menuitemradio', { name: /Test/ });
    expect(option).toHaveFocus();
    fireEvent.keyDown(option, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    const activeThemeButton = within(sidebar).getByRole('button', { name: 'Switch theme. Current theme: Test' });
    expect(activeThemeButton).toHaveFocus();
    expect(opener).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(activeThemeButton, { key: 'Escape' });
    expect(opener).toHaveFocus();
    expect(sidebar).toHaveAttribute('inert');
  });

  it('keeps desktop navigation accessible and releases the mobile trap on a breakpoint change', async () => {
    const { container } = await renderLayout();
    const sidebar = container.querySelector('#app-sidebar');
    expect(sidebar).not.toHaveAttribute('inert');
    expect(sidebar).not.toHaveAttribute('aria-hidden');
    act(() => {
      desktopMedia.matches = false;
      desktopMedia.dispatchEvent(new Event('change'));
    });
    expect(sidebar).toHaveAttribute('inert');
    const opener = screen.getByRole('button', { name: 'Open navigation menu' });
    fireEvent.click(opener);
    act(() => {
      desktopMedia.matches = true;
      desktopMedia.dispatchEvent(new Event('change'));
    });
    expect(opener).toHaveAttribute('aria-expanded', 'false');
    expect(sidebar).not.toHaveAttribute('inert');
    expect(sidebar).not.toHaveAttribute('aria-hidden');
    const link = within(sidebar).getAllByRole('link')[0];
    link.focus();
    expect(fireEvent.keyDown(link, { key: 'Tab', shiftKey: true })).toBe(true);
    act(() => {
      desktopMedia.matches = false;
      desktopMedia.dispatchEvent(new Event('change'));
    });
    expect(sidebar).toHaveAttribute('inert');
  });
});


describe('Layout — page error containment', () => {
  const renderFailingPage = async (failure) => {
    const Page = () => {
      if (failure.error) throw failure.error;
      return <div>Recovered page</div>;
    };
    const router = createMemoryRouter([{ path: '*', element: (
        <Routes>
          <Route element={<Layout />}>
            <Route element={<PaddedMain />}>
              <Route path="broken" element={<Page />} />
              <Route index element={<div>Dashboard page</div>} />
            </Route>
          </Route>
        </Routes>
    ) }], { initialEntries: ['/broken'] });
    render(<RouterProvider router={router} />);
    await act(async () => {});
    return router;
  };

  it('keeps command-palette access usable and retries the failed page', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = { error: new Error('Malformed page record') };
    try {
      await renderFailingPage(failure);
      expect(screen.getByRole('heading', { name: 'This page hit an error' })).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent('/broken');
      expect(screen.getByText('Malformed page record').closest('details')).not.toHaveAttribute('open');
      expect(screen.getByTestId('command-palette')).toBeInTheDocument();
      const opened = vi.fn();
      document.addEventListener(CMD_K_SEARCH_OPEN_EVENT, opened, { once: true });
      fireEvent.click(screen.getAllByRole('button', { name: 'Open command palette' })[0]);
      expect(opened).toHaveBeenCalledOnce();

      failure.error = null;
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(screen.getByText('Recovered page')).toBeInTheDocument();
    } finally {
      errorLog.mockRestore();
    }
  });

  it('resets failures on sidebar and same-path search navigation', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const failure = { error: new Error('Broken record') };
      const router = await renderFailingPage(failure);
      fireEvent.click(screen.getByRole('link', { name: 'Dashboard' }));
      expect(screen.getByText('Dashboard page')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await act(async () => router.navigate('/broken'));
      expect(screen.getByRole('alert')).toBeInTheDocument();
      failure.error = null;
      await act(async () => router.navigate('/broken?record=fixed'));
      expect(screen.getByText('Recovered page')).toBeInTheDocument();
    } finally {
      errorLog.mockRestore();
    }
  });

  it('keeps automatic stale-chunk recovery and cache-purging retry inside the shell', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    reloadOnceForStaleChunk.mockResolvedValue(false);
    try {
      await renderFailingPage({ error: new Error('Failed to fetch dynamically imported module') });
      expect(reloadOnceForStaleChunk).toHaveBeenCalledOnce();
      expect(screen.getByTestId('command-palette')).toBeInTheDocument();
      reloadOnceForStaleChunk.mockResolvedValue(true);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
      expect(reloadOnceForStaleChunk).toHaveBeenLastCalledWith({ forceCachePurge: true });
      const reload = vi.fn();
      vi.stubGlobal('location', { reload });
      reloadOnceForStaleChunk.mockResolvedValue(false);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      errorLog.mockRestore();
    }
  });
});
