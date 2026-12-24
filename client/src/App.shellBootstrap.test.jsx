import { StrictMode, memo } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation } from './lib/router/index.js';
import { getNavPageForPath } from '../../server/lib/navManifest.js';
import App from './App.jsx';
import { setDocumentTitleInstanceName } from './hooks/useDocumentTitle.js';
import Review from './pages/Review.jsx';
import { ThemeProvider } from './components/ThemeContext.jsx';
import { useSidebarContext } from './components/SidebarContext.jsx';
import { getShellBootstrap } from './services/apiAppShell.js';
import { startShellBootstrap } from './services/shellBootstrap.js';

const mock = vi.hoisted(() => {
  const events = new Map();
  return {
    pageRender: vi.fn(),
    contextRender: vi.fn(),
    appRouteMatches: vi.fn(),
    socket: {
      connected: false,
      on(name, listener) {
        if (!events.has(name)) events.set(name, new Set());
        events.get(name).add(listener);
      },
      off(name, listener) { events.get(name)?.delete(listener); },
      emit: vi.fn(),
      deliver(name, data) { for (const listener of events.get(name) || []) listener(data); },
    },
  };
});
vi.mock('../../server/lib/realtime/client.js', () => ({ io: () => mock.socket }));
vi.mock('./lib/router/matching.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    matchRoutes(routes, location) {
      if (routes.some(route => route.path === '/eidoverse/guest')) mock.appRouteMatches(routes);
      return actual.matchRoutes(routes, location);
    },
  };
});

const SidebarConsumer = memo(function SidebarConsumer() {
  mock.contextRender(useSidebarContext());
  return null;
});

vi.mock('./lib/lazyWithReload', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    lazyWithReload: (loader) => (String(loader).includes('NotificationDropdown')
      ? actual.lazyWithReload(loader)
      : function ActivePage() {
          const { pathname } = useLocation();
          mock.pageRender(pathname);
          return <><h1>{pathname}</h1><SidebarConsumer />{pathname === '/review' && <Review />}</>;
        }),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps cold shell requests bounded and isolates bell and rail updates from the active page', async () => {
  vi.stubGlobal('__APP_VERSION__', 'test');
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  localStorage.setItem('portos-sidebar-collapsed', 'true');
  const bootstrap = {
    settings: { timezone: 'UTC' },
    selfInstance: { name: 'Example' },
    features: { features: [], groups: [] },
    voiceConfig: { enabled: false },
    maintenance: { state: 'normal' },
    passwordRisk: { enabled: true, revision: 'protected' },
    setup: { setup: { complete: true }, capabilities: [] },
    updateStatus: { updateAvailable: false },
    activeProvider: { id: 'example-provider', name: 'Example Provider', defaultModel: 'example-model', effort: 'medium' },
    build: {},
  };
  const shellReads = [
    '/api/music-video/names',
    '/api/notifications?unreadOnly=true&limit=200&includeCount=true',
    '/api/pipeline/series/names',
    '/api/review/queue?view=today',
    '/api/universe-builder/names',
  ];
  const calls = [];
  const shellPaths = new Set([...shellReads, '/api/shell/bootstrap'].map(url => url.split('?')[0]));
  const readShellCalls = () => calls.filter(url => shellPaths.has(url.split('?')[0])).toSorted();
  const responses = {
    '/api/shell/bootstrap': bootstrap,
    '/api/notifications': { notifications: [], count: 0 },
    '/api/review/queue': { items: [], partial: false },
    '/api/music-video/names': [],
    '/api/pipeline/series/names': [],
    '/api/universe-builder/names': [],
    '/api/auth/password-risk': bootstrap.passwordRisk,
    '/api/providers/active': bootstrap.activeProvider,
    '/api/system/build': bootstrap.build,
    '/api/apps': [{ id: 'example', name: 'Example application' }],
  };
  vi.stubGlobal('fetch', async (url) => {
    const { pathname: path, search } = new URL(url, window.location.origin);
    calls.push(path + search);
    return new Response(JSON.stringify(responses[path] ?? {}), { status: responses[path] ? 200 : 404 });
  });

  startShellBootstrap(() => getShellBootstrap({ silent: true }));
  const router = createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/review'] });
  render(<StrictMode><ThemeProvider><RouterProvider router={router} /></ThemeProvider></StrictMode>);
  await act(async () => {});

  expect(document.title).toBe(`${getNavPageForPath('/review').breadcrumb} · PortOS: Example`);
  expect(screen.getByRole('heading', { name: '/review' })).toBeInTheDocument();
  expect(mock.appRouteMatches).toHaveBeenCalled();
  const matchCount = mock.appRouteMatches.mock.calls.length;
  const initialPageRenders = mock.pageRender.mock.calls.length;
  act(() => setDocumentTitleInstanceName('Renamed example'));
  expect(document.title).toBe(`${getNavPageForPath('/review').breadcrumb} · PortOS: Renamed example`);
  expect(mock.appRouteMatches).toHaveBeenCalledTimes(matchCount);
  expect(mock.pageRender).toHaveBeenCalledTimes(initialPageRenders);
  const sidebar = within(document.getElementById('app-sidebar'));
  // The collapsed rail loads the three names only when the Create flyout opens.
  await act(async () => fireEvent.mouseEnter(sidebar.getByRole('link', { name: 'Create', exact: true }).parentElement));
  expect(readShellCalls()).toEqual([...shellReads, '/api/shell/bootstrap'].sort());

  vi.useFakeTimers();
  const connect = async () => act(async () => {
    mock.socket.connected = true;
    mock.socket.deliver('connect');
    await vi.advanceTimersByTimeAsync(150);
  });
  mock.socket.emit.mockClear();
  await connect();
  expect(readShellCalls()).toEqual([...shellReads, '/api/shell/bootstrap'].sort());
  expect(mock.socket.emit.mock.calls.filter(([event]) => event === 'notifications:subscribe')).toHaveLength(1);

  await act(async () => {
    mock.socket.connected = false;
    mock.socket.deliver('disconnect');
  });
  await connect();
  expect(readShellCalls()).toEqual([...shellReads, ...shellReads, '/api/shell/bootstrap'].sort());
  expect(mock.socket.emit.mock.calls.filter(([event]) => event === 'notifications:subscribe')).toHaveLength(2);
  vi.useRealTimers();

  const renderCount = mock.pageRender.mock.calls.length;
  const contextCount = mock.contextRender.mock.calls.length;
  await act(async () => {
    mock.socket.deliver('notifications:added', {
      id: 'n1', title: 'Example notification', timestamp: '2026-01-01T00:00:00Z', read: false,
    });
  });
  await waitFor(() => expect(calls.filter(path => path === '/api/review/queue?view=today')).toHaveLength(3));
  fireEvent.click(sidebar.getByRole('button', { name: /Notifications/ }));
  expect(await screen.findByRole('button', { name: /^Unread: Example notification/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close notifications' }));

  await act(async () => fireEvent.mouseEnter(sidebar.getByRole('link', { name: 'Apps', exact: true }).parentElement));
  const flyout = within(screen.getByRole('navigation', { name: 'Apps pages' }));
  expect(flyout.getByRole('link', { name: 'Example application' })).toHaveAttribute('href', '/apps/example');
  expect(mock.pageRender).toHaveBeenCalledTimes(renderCount);
  expect(mock.contextRender).toHaveBeenCalledTimes(contextCount);

  calls.length = 0;
  for (const path of ['/cos/tasks', '/brain/inbox']) {
    await act(async () => { await router.navigate(path); });
    expect(screen.getByRole('heading', { name: path })).toBeInTheDocument();
  }
  expect(mock.appRouteMatches.mock.calls.length).toBeGreaterThan(matchCount);
  expect(new Set(mock.appRouteMatches.mock.calls.map(([routes]) => routes)).size).toBe(1);
  await act(async () => fireEvent(window, new Event('focus')));
  expect(calls).toEqual([]);
});
