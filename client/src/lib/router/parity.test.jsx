import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  BackLink,
  Link,
  MemoryRouter,
  Navigate,
  NavLink,
  Outlet,
  Route,
  RouterProvider,
  Routes,
  createBrowserRouter,
  createMemoryRouter,
  createRoutesFromElements,
  isRouteErrorResponse,
  registerRoutePrefetcher,
  useBlocker,
  useLocation,
  useMatch,
  useNavigate,
  useNavigationType,
  useParams,
  useRouteError,
  useSearchParams,
} from './index.js';

// The behaviors pages rely on, written against the public API only. Every
// original expectation was first observed against react-router 8.5.3, the package
// this module was written to replace (#20676).

function LocationProbe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  return (
    <output data-testid="location">
      {JSON.stringify({ path: `${location.pathname}${location.search}${location.hash}`, state: location.state, type: navigationType })}
    </output>
  );
}

const readLocation = () => JSON.parse(screen.getByTestId('location').textContent);

const renderRoutes = (routes, entries = ['/']) => {
  const router = createMemoryRouter(createRoutesFromElements(routes), { initialEntries: entries });
  render(<RouterProvider router={router} />);
  return router;
};

const go = (router, to, opts) => act(async () => { await router.navigate(to, opts); });

it('replaces repeated programmatic navigations to the same URL unless explicitly told to push', async () => {
  const current = '/calendar/agenda?view=week#today';
  const router = renderRoutes(<Route path="*" element={<LocationProbe />} />, ['/before', current]);

  await go(router, current);
  await go(router, { pathname: '/calendar/agenda', search: '?view=week', hash: '#today' });
  expect(readLocation()).toMatchObject({ path: current, type: 'REPLACE' });
  await go(router, current, { replace: false });
  expect(readLocation().type).toBe('PUSH');
  await go(router, -1);
  expect(readLocation().path).toBe(current);
  await go(router, -1);
  expect(readLocation().path).toBe('/before');
});

describe('relative links resolve against the route that renders them', () => {
  function Links() {
    return (
      <nav>
        <Link to="overview">child</Link>
        <Link to="..">parent</Link>
        <Link to="../edit">sibling</Link>
        <Link to=".">self</Link>
        <Link to="?tab=notes">search</Link>
        <Link to="#top">hash</Link>
        <Link to={{ pathname: 'details', search: '?x=1' }}>object</Link>
        <Link to="/absolute">absolute</Link>
      </nav>
    );
  }

  it('resolves child, parent, sibling, self, search, hash and object targets', () => {
    renderRoutes(
      <Route path="/" element={<Outlet />}>
        <Route path="items" element={<Outlet />}>
          <Route element={<Outlet />}>
            <Route path=":id" element={<Links />} />
          </Route>
        </Route>
      </Route>,
      ['/items/7?q=1#h'],
    );
    const href = (name) => screen.getByRole('link', { name }).getAttribute('href');
    expect(href('child')).toBe('/items/7/overview');
    // `..` steps up one ROUTE, skipping the pathless layout between them.
    expect(href('parent')).toBe('/items');
    expect(href('sibling')).toBe('/items/edit');
    expect(href('self')).toBe('/items/7');
    expect(href('search')).toBe('/items/7?tab=notes');
    expect(href('hash')).toBe('/items/7#top');
    expect(href('object')).toBe('/items/7/details?x=1');
    expect(href('absolute')).toBe('/absolute');
  });

  it('resolves inside a splat route against the whole matched path', () => {
    renderRoutes(<Route path="files/*" element={<Links />} />, ['/files/a/b']);
    expect(screen.getByRole('link', { name: 'child' }).getAttribute('href')).toBe('/files/a/b/overview');
    expect(screen.getByRole('link', { name: 'parent' }).getAttribute('href')).toBe('/');
  });

  it('keeps an explicit or current trailing slash', () => {
    renderRoutes(<Route path="items/:id" element={<><Link to=".">self</Link><Link to="tab/">slash</Link></>} />, ['/items/7/']);
    expect(screen.getByRole('link', { name: 'self' }).getAttribute('href')).toBe('/items/7/');
    expect(screen.getByRole('link', { name: 'slash' }).getAttribute('href')).toBe('/items/7/tab/');
  });

  it('redirects a relative <Navigate replace> under the matched params', async () => {
    renderRoutes(
      <>
        <Route path="story-builder/:storyId" element={<Navigate to="idea" replace />} />
        <Route path="story-builder/:storyId/:step" element={<LocationProbe />} />
      </>,
      ['/story-builder/s1'],
    );
    await act(async () => {});
    expect(readLocation()).toEqual({ path: '/story-builder/s1/idea', state: null, type: 'REPLACE' });
  });

  it("clears search, hash and state with navigate('.', { replace, state })", async () => {
    function Clearer() {
      const navigate = useNavigate();
      return <button type="button" onClick={() => navigate('.', { replace: true, state: {} })}>clear</button>;
    }
    renderRoutes(<Route path="ingest" element={<><Clearer /><LocationProbe /></>} />, [{ pathname: '/ingest', search: '?draft=1', hash: '#h', state: { handoff: 1 } }]);
    fireEvent.click(screen.getByRole('button', { name: 'clear' }));
    expect(readLocation()).toEqual({ path: '/ingest', state: {}, type: 'REPLACE' });
  });
});

describe('search params', () => {
  function SearchControls({ onRender }) {
    const [params, setParams] = useSearchParams();
    onRender?.(params);
    return (
      <>
        <button type="button" onClick={() => setParams({ q: 'a b&c', tag: ['x', 'y'] })}>object</button>
        <button type="button" onClick={() => setParams((prev) => { prev.set('page', '2'); return prev; }, { replace: true })}>functional</button>
        <button type="button" onClick={() => { setParams((prev) => { prev.set('a', '1'); return prev; }); setParams((prev) => { prev.set('b', '2'); return prev; }); }}>twice</button>
        <button type="button" onClick={() => setParams('?raw=1')}>string</button>
        <button type="button" onClick={() => setParams(new URLSearchParams([['k', 'v'], ['k', 'w']]))}>entries</button>
        <LocationProbe />
      </>
    );
  }

  it('reads repeated keys and decodes values', () => {
    const seen = [];
    renderRoutes(<Route path="list" element={<SearchControls onRender={(p) => seen.push(p)} />} />, ['/list?tag=a&tag=b&q=hello%20world']);
    expect(seen.at(-1).getAll('tag')).toEqual(['a', 'b']);
    expect(seen.at(-1).get('q')).toBe('hello world');
  });

  it('encodes object values, repeating array values, keeping the pathname and dropping the hash', () => {
    renderRoutes(<Route path="list" element={<SearchControls />} />, ['/list?old=1#keep']);
    fireEvent.click(screen.getByRole('button', { name: 'object' }));
    expect(readLocation()).toEqual({ path: '/list?q=a+b%26c&tag=x&tag=y', state: null, type: 'PUSH' });
  });

  it('applies a functional update to a copy of the current params, honoring replace', () => {
    renderRoutes(<Route path="list" element={<SearchControls />} />, ['/list?sort=name']);
    fireEvent.click(screen.getByRole('button', { name: 'functional' }));
    expect(readLocation()).toEqual({ path: '/list?sort=name&page=2', state: null, type: 'REPLACE' });
  });

  it('gives each functional update in one handler the rendered params, so the last call wins', () => {
    renderRoutes(<Route path="list" element={<SearchControls />} />, ['/list?sort=name']);
    fireEvent.click(screen.getByRole('button', { name: 'twice' }));
    expect(readLocation().path).toBe('/list?sort=name&b=2');
  });

  it('accepts a query string and URLSearchParams entries', () => {
    renderRoutes(<Route path="list" element={<SearchControls />} />, ['/list']);
    fireEvent.click(screen.getByRole('button', { name: 'string' }));
    expect(readLocation().path).toBe('/list?raw=1');
    fireEvent.click(screen.getByRole('button', { name: 'entries' }));
    expect(readLocation().path).toBe('/list?k=v&k=w');
  });
});

describe('navigation type', () => {
  function Controls() {
    const navigate = useNavigate();
    return (
      <>
        <button type="button" onClick={() => navigate('/b')}>push</button>
        <button type="button" onClick={() => navigate('/c', { replace: true, state: { from: 'b' } })}>replace</button>
        <button type="button" onClick={() => navigate(-1)}>back</button>
        <Link to="/b">current</Link>
        <LocationProbe />
      </>
    );
  }

  it('reports POP on load, PUSH, REPLACE with state, and POP after back', () => {
    renderRoutes(<Route path="*" element={<Controls />} />, ['/a']);
    expect(readLocation()).toEqual({ path: '/a', state: null, type: 'POP' });
    fireEvent.click(screen.getByRole('button', { name: 'push' }));
    expect(readLocation()).toEqual({ path: '/b', state: null, type: 'PUSH' });
    fireEvent.click(screen.getByRole('button', { name: 'replace' }));
    expect(readLocation()).toEqual({ path: '/c', state: { from: 'b' }, type: 'REPLACE' });
    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(readLocation()).toEqual({ path: '/a', state: null, type: 'POP' });
  });

  it('replaces instead of pushing when a link targets the location on screen', () => {
    renderRoutes(<Route path="*" element={<Controls />} />, ['/b']);
    fireEvent.click(screen.getByRole('link', { name: 'current' }));
    expect(readLocation().type).toBe('REPLACE');
  });
});

describe('links', () => {
  // True when the router took the click over. The document listener runs after
  // React's root listener, then cancels the default so happy-dom never loads the href.
  const routerTookClick = (element, init) => {
    let prevented;
    document.addEventListener('click', (event) => { prevented = event.defaultPrevented; event.preventDefault(); }, { once: true });
    fireEvent.click(element, init);
    return prevented;
  };

  it('leaves modified, non-primary, new-tab and download clicks to the browser', () => {
    renderRoutes(
      <Route path="*" element={<><Link to="/next">next</Link><Link to="/next" target="_blank">tab</Link><Link to="/file" download>file</Link><LocationProbe /></>} />,
      ['/start'],
    );
    const link = screen.getByRole('link', { name: 'next' });
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      expect(routerTookClick(link, init)).toBe(false);
    }
    expect(routerTookClick(screen.getByRole('link', { name: 'tab' }))).toBe(false);
    expect(routerTookClick(screen.getByRole('link', { name: 'file' }))).toBe(false);
    expect(readLocation().path).toBe('/start');
    expect(routerTookClick(link)).toBe(true);
    expect(readLocation().path).toBe('/next');
  });

  it('skips navigation when onClick prevents default, and carries link state', () => {
    renderRoutes(
      <Route path="*" element={<><Link to="/a" onClick={(e) => e.preventDefault()}>blocked</Link><Link to="/b" state={{ from: 'list' }}>stateful</Link><LocationProbe /></>} />,
      ['/start'],
    );
    fireEvent.click(screen.getByRole('link', { name: 'blocked' }));
    expect(readLocation().path).toBe('/start');
    fireEvent.click(screen.getByRole('link', { name: 'stateful' }));
    expect(readLocation()).toEqual({ path: '/b', state: { from: 'list' }, type: 'PUSH' });
  });

  it('marks the active NavLink with a class and aria-current, honoring end', () => {
    renderRoutes(
      <Route path="*" element={(
        <>
          <NavLink to="/" end className="base">home</NavLink>
          <NavLink to="/settings" className="base">settings</NavLink>
          <NavLink to="/settings/general" className={({ isActive }) => (isActive ? 'on' : 'off')}>{({ isActive }) => `general ${isActive}`}</NavLink>
          <NavLink to="/set">prefix</NavLink>
        </>
      )} />,
      ['/settings/general'],
    );
    const home = screen.getByRole('link', { name: 'home' });
    const settings = screen.getByRole('link', { name: 'settings' });
    expect(home.className).toBe('base');
    expect(home).not.toHaveAttribute('aria-current');
    expect(settings.className).toBe('base active');
    expect(settings).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'general true' }).className).toBe('on');
    // A shared string prefix is not a parent path.
    expect(screen.getByRole('link', { name: 'prefix' }).className).toBe('');
  });
});

describe('matching', () => {
  function Params({ label }) {
    return <output data-testid={label}>{JSON.stringify(useParams())}</output>;
  }

  it('ranks static over dynamic over splat, explodes optional segments, and gives layouts the child params', async () => {
    const router = renderRoutes(
      <Route path="/" element={<><Params label="layout" /><Outlet /></>}>
        <Route path="presets/new" element={<p>create</p>} />
        <Route path="presets/:presetId" element={<Params label="edit" />} />
        <Route path="films/:filmId/:tab?/:shotId?" element={<Params label="film" />} />
        <Route path="*" element={<p>not found</p>} />
        <Route index element={<p>home</p>} />
      </Route>,
      ['/presets/new'],
    );
    expect(screen.getByText('create')).toBeInTheDocument();
    await go(router, '/presets/abc');
    expect(JSON.parse(screen.getByTestId('edit').textContent)).toEqual({ presetId: 'abc' });
    expect(JSON.parse(screen.getByTestId('layout').textContent)).toEqual({ presetId: 'abc' });
    await go(router, '/films/f1');
    expect(JSON.parse(screen.getByTestId('film').textContent)).toEqual({ filmId: 'f1' });
    await go(router, '/films/f1/shots/s9');
    expect(JSON.parse(screen.getByTestId('film').textContent)).toEqual({ filmId: 'f1', tab: 'shots', shotId: 's9' });
    await go(router, '/missing/deep');
    expect(screen.getByText('not found')).toBeInTheDocument();
    await go(router, '/');
    expect(screen.getByText('home')).toBeInTheDocument();
    // Case-insensitive, trailing-slash tolerant, decoded params.
    await go(router, '/PRESETS/My%20Preset/');
    expect(JSON.parse(screen.getByTestId('edit').textContent)).toEqual({ presetId: 'My Preset' });
  });

  it('merges a parent splat into descendant <Routes> params and lets a deeper splat replace it', async () => {
    function Section() {
      return (
        <Routes>
          <Route path="manuscript/*" element={<Params label="inner" />} />
          <Route path=":tab" element={<Params label="tab" />} />
        </Routes>
      );
    }
    const router = renderRoutes(<Route path="series/:id/*" element={<Section />} />, ['/series/s1/manuscript/i2/notes']);
    expect(JSON.parse(screen.getByTestId('inner').textContent)).toEqual({ id: 's1', '*': 'i2/notes' });
    await go(router, '/series/s1/overview');
    expect(JSON.parse(screen.getByTestId('tab').textContent)).toEqual({ id: 's1', '*': 'overview', tab: 'overview' });
  });

  it('matches useMatch patterns, including a trailing splat', async () => {
    function Probe() {
      const threejs = useMatch('/3d/threejs/*');
      const exact = useMatch('/devtools/processes/agents');
      return <output data-testid="match">{JSON.stringify({ threejs: threejs && threejs.params, exact: !!exact })}</output>;
    }
    const router = renderRoutes(<Route path="*" element={<Probe />} />, ['/3d/threejs/model-1']);
    expect(JSON.parse(screen.getByTestId('match').textContent)).toEqual({ threejs: { '*': 'model-1' }, exact: false });
    await go(router, '/3d');
    expect(JSON.parse(screen.getByTestId('match').textContent)).toEqual({ threejs: null, exact: false });
    await go(router, '/devtools/processes/agents/');
    expect(JSON.parse(screen.getByTestId('match').textContent)).toEqual({ threejs: null, exact: true });
  });
});

describe('blocking', () => {
  function Guarded({ when = true }) {
    const blocker = useBlocker(({ currentLocation, nextLocation }) => when && currentLocation.pathname !== nextLocation.pathname);
    return (
      <>
        <Link to="/away">away</Link>
        <output data-testid="blocker">{`${blocker.state} ${blocker.location?.pathname ?? ''}`}</output>
        {blocker.state === 'blocked' && (
          <>
            <button type="button" onClick={() => blocker.proceed()}>proceed</button>
            <button type="button" onClick={() => blocker.reset()}>reset</button>
          </>
        )}
        <LocationProbe />
      </>
    );
  }

  const guardedRoutes = (
    <>
      <Route path="/edit" element={<Guarded />} />
      <Route path="/away" element={<LocationProbe />} />
      <Route path="/before" element={<LocationProbe />} />
    </>
  );

  it('parks a link click, then proceeds to it', () => {
    renderRoutes(guardedRoutes, ['/edit']);
    fireEvent.click(screen.getByRole('link', { name: 'away' }));
    expect(screen.getByTestId('blocker').textContent).toBe('blocked /away');
    expect(readLocation().path).toBe('/edit');
    fireEvent.click(screen.getByRole('button', { name: 'proceed' }));
    expect(readLocation()).toEqual({ path: '/away', state: null, type: 'PUSH' });
  });

  it('drops a parked navigation on reset', () => {
    renderRoutes(guardedRoutes, ['/edit']);
    fireEvent.click(screen.getByRole('link', { name: 'away' }));
    fireEvent.click(screen.getByRole('button', { name: 'reset' }));
    expect(screen.getByTestId('blocker').textContent).toBe('unblocked ');
    expect(readLocation().path).toBe('/edit');
  });

  it('parks Back in memory history, keeping the location, and proceeds back', async () => {
    const router = createMemoryRouter(createRoutesFromElements(guardedRoutes), { initialEntries: ['/before', '/edit'] });
    render(<RouterProvider router={router} />);
    await go(router, -1);
    expect(screen.getByTestId('blocker').textContent).toBe('blocked /before');
    expect(router.state.location.pathname).toBe('/edit');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'proceed' })); });
    expect(readLocation()).toEqual({ path: '/before', state: null, type: 'POP' });
  });

  it('lets a navigation through when the predicate declines', () => {
    renderRoutes(<><Route path="/edit" element={<Guarded when={false} />} /><Route path="/away" element={<LocationProbe />} /></>, ['/edit']);
    fireEvent.click(screen.getByRole('link', { name: 'away' }));
    expect(readLocation().path).toBe('/away');
  });
});

describe('browser history', () => {
  const routers = [];
  const browserRouter = (routes) => {
    const router = createBrowserRouter(routes);
    routers.push(router);
    return router;
  };
  afterEach(() => {
    for (const router of routers.splice(0)) router.dispose();
    window.history.replaceState(null, '', '/');
  });

  // Browsers dispatch popstate asynchronously and happy-dom synchronously, so
  // these wait for the outcome rather than counting events.
  it('restores the URL when Back is blocked and moves back on proceed', async () => {
    window.history.replaceState(null, '', '/before');
    function Guarded() {
      const blocker = useBlocker(({ currentLocation, nextLocation }) => currentLocation.pathname !== nextLocation.pathname);
      return blocker.state === 'blocked' ? <button type="button" onClick={() => blocker.proceed()}>proceed</button> : <p>editing</p>;
    }
    const router = browserRouter(createRoutesFromElements(
      <>
        <Route path="/edit" element={<Guarded />} />
        <Route path="/before" element={<LocationProbe />} />
      </>,
    ));
    render(<RouterProvider router={router} />);
    await go(router, '/edit');
    expect(window.location.pathname).toBe('/edit');
    await act(async () => { window.history.back(); });
    const proceed = await screen.findByRole('button', { name: 'proceed' });
    await waitFor(() => expect(window.location.pathname).toBe('/edit'));
    expect(router.state.location.pathname).toBe('/edit');
    await act(async () => { fireEvent.click(proceed); });
    await waitFor(() => expect(window.location.pathname).toBe('/before'));
    expect(readLocation()).toEqual({ path: '/before', state: null, type: 'POP' });
  });

  it('round-trips location state through window.history', async () => {
    window.history.replaceState(null, '', '/one');
    const router = browserRouter([{ path: '*', element: <LocationProbe /> }]);
    render(<RouterProvider router={router} />);
    await go(router, '/two?x=1', { state: { from: 'one' } });
    expect(window.history.state.usr).toEqual({ from: 'one' });
    await go(router, '/three');
    await act(async () => { window.history.back(); });
    await waitFor(() => expect(readLocation()).toEqual({ path: '/two?x=1', state: { from: 'one' }, type: 'POP' }));
  });
});

describe('route errors', () => {
  function Fallback() {
    const error = useRouteError();
    const navigate = useNavigate();
    return (
      <div role="alert">
        {`${isRouteErrorResponse(error) ? `response ${error.status}` : error.message}`}
        <button type="button" onClick={() => navigate('/')}>home</button>
      </div>
    );
  }

  function Thrower({ error }) {
    throw error;
  }

  const errorRoutes = (error) => [{
    path: '/',
    errorElement: <Fallback />,
    element: <><p>shell</p><Outlet /></>,
    children: [
      { index: true, element: <p>dashboard</p> },
      { path: 'broken', element: <Thrower error={error} /> },
    ],
  }];

  it('renders the errorElement with the render error, and recovers on navigation', () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const router = createMemoryRouter(errorRoutes(new Error('Failed to fetch dynamically imported module')), { initialEntries: ['/broken'] });
      render(<RouterProvider router={router} />);
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch dynamically imported module');
      expect(screen.queryByText('shell')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'home' }));
      expect(screen.getByText('dashboard')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      errorLog.mockRestore();
    }
  });

  it('catches an error thrown by a page inside descendant <Routes> at the nearest route errorElement', () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const router = createMemoryRouter([{
        path: '*',
        errorElement: <Fallback />,
        element: <Routes><Route path="page" element={<Thrower error={{ status: 503, statusText: 'Service Unavailable', internal: false, data: null }} />} /></Routes>,
      }], { initialEntries: ['/page'] });
      render(<RouterProvider router={router} />);
      expect(screen.getByRole('alert')).toHaveTextContent('response 503');
    } finally {
      errorLog.mockRestore();
    }
  });

  it('tells error responses from thrown errors', () => {
    expect(isRouteErrorResponse({ status: 404, statusText: 'Not Found', internal: true, data: 'x' })).toBe(true);
    expect(isRouteErrorResponse(new Error('boom'))).toBe(false);
    expect(isRouteErrorResponse({ status: 500, statusText: 'x' })).toBe(false);
    expect(isRouteErrorResponse(null)).toBe(false);
  });
});

describe('memory router', () => {
  it('starts at initialIndex and keeps entry state', () => {
    function Back() {
      const navigate = useNavigate();
      return <button type="button" onClick={() => navigate(1)}>forward</button>;
    }
    render(
      <MemoryRouter initialEntries={['/a', { pathname: '/b', search: '?q=1', state: { s: 1 } }]} initialIndex={0}>
        <Back />
        <LocationProbe />
      </MemoryRouter>,
    );
    expect(readLocation()).toEqual({ path: '/a', state: null, type: 'POP' });
    fireEvent.click(screen.getByRole('button', { name: 'forward' }));
    expect(readLocation()).toEqual({ path: '/b?q=1', state: { s: 1 }, type: 'POP' });
  });

  it('keeps navigate across a search change and renews it after a pathname change', () => {
    const identities = new Set();
    function Page() {
      const navigate = useNavigate();
      const [, rerender] = useState(0);
      identities.add(navigate);
      return (
        <>
          <button type="button" onClick={() => navigate('/other')}>path</button>
          <button type="button" onClick={() => navigate('?q=1')}>search</button>
          <button type="button" onClick={() => rerender((n) => n + 1)}>rerender</button>
        </>
      );
    }
    render(<MemoryRouter initialEntries={['/start']}><Routes><Route path="*" element={<Page />} /></Routes></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'rerender' }));
    fireEvent.click(screen.getByRole('button', { name: 'search' }));
    expect(identities.size).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'path' }));
    expect(identities.size).toBe(2);
  });

  it('prefetches internal link routes on debounced hover and immediate focus, canceling on mouseLeave', () => {
    vi.useFakeTimers();
    const prefetch = vi.fn();
    registerRoutePrefetcher(prefetch);
    try {
      render(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="*" element={(
              <>
                <Link to="/brain/inbox">Brain</Link>
                <Link to="/cos/dashboard">CoS</Link>
                <Link to="https://example.com/out">External</Link>
              </>
            )} />
          </Routes>
        </MemoryRouter>,
      );

      const brain = screen.getByRole('link', { name: 'Brain' });
      const cos = screen.getByRole('link', { name: 'CoS' });
      const external = screen.getByRole('link', { name: 'External' });

      // Brief hover canceled before debounce fires nothing.
      fireEvent.mouseEnter(brain);
      vi.advanceTimersByTime(40);
      fireEvent.mouseLeave(brain);
      vi.advanceTimersByTime(100);
      expect(prefetch).not.toHaveBeenCalled();

      // Sustained hover prefetches the resolved pathname.
      fireEvent.mouseEnter(brain);
      vi.advanceTimersByTime(80);
      expect(prefetch).toHaveBeenCalledWith('/brain/inbox');

      // Keyboard focus prefetches immediately; external anchors are ignored.
      fireEvent.focus(cos);
      expect(prefetch).toHaveBeenCalledWith('/cos/dashboard');
      fireEvent.focus(external);
      expect(prefetch).toHaveBeenCalledTimes(2);
    } finally {
      registerRoutePrefetcher(null);
      vi.useRealTimers();
    }
  });
});

describe('BackLink', () => {
  const routes = <Route path="*" element={<><LocationProbe /><BackLink to="/list">Back</BackLink></>} />;
  const click = (init) => act(async () => { fireEvent.click(screen.getByRole('link', { name: 'Back' }), init); });

  it('returns to the last visit of the list with its search, past the entries in between', async () => {
    const router = renderRoutes(routes, ['/list']);
    await go(router, '/list?q=harbor');
    await go(router, '/list?q=harbor&sort=name', { replace: true });
    await go(router, '/list/1');
    await go(router, '/list/1?preview=a');
    await go(router, '/list/1', { replace: true });
    await click();
    expect(readLocation()).toMatchObject({ path: '/list?q=harbor&sort=name', type: 'POP' });
    // Forward entries are still there, so the click went back instead of adding an entry.
    await go(router, 1);
    expect(readLocation().path).toBe('/list/1');
  });

  it('forgets the entries a push cut off', async () => {
    const router = renderRoutes(routes, ['/start']);
    await go(router, '/list?q=old');
    await go(router, -1);
    await go(router, '/list/1');
    await click();
    expect(readLocation()).toMatchObject({ path: '/list', type: 'PUSH' });
  });

  it('opens its target when this page load has not seen the list', async () => {
    // As after a reload: the older entry exists, but the router did not see it.
    renderRoutes(routes, ['/list?q=harbor', '/list/1']);
    await click();
    expect(readLocation()).toMatchObject({ path: '/list', type: 'PUSH' });
  });

  it('leaves a modified click to the browser', async () => {
    const router = renderRoutes(routes, ['/list?q=harbor']);
    await go(router, '/list/1');
    const link = screen.getByRole('link', { name: 'Back' });
    expect(link).toHaveAttribute('href', '/list');
    let prevented;
    const stop = (event) => { prevented = event.defaultPrevented; event.preventDefault(); };
    window.addEventListener('click', stop);
    await click({ metaKey: true });
    window.removeEventListener('click', stop);
    expect(prevented).toBe(false);
    expect(readLocation().path).toBe('/list/1');
  });
});
