// Router components: providers, `<Routes>`/`<Route>` trees, `<Outlet>`, `<Navigate>` and per-route error boundaries.
//
// Location updates render inside `startTransition`, as React Router's did, so
// a navigation to a lazy page keeps the current page on screen until the new
// chunk resolves instead of flashing the nearest Suspense fallback.

import { Children, Component, Fragment, isValidElement, startTransition, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createMemoryHistory, rejectExternalNavigation } from './history.js';
import { joinPaths, matchRoutes } from './matching.js';
import { LocationContext, RouteContext, RouteErrorContext, RouterContext } from './context.js';
import { useInRouterContext, useLocation, useNavigate, useResolvedPath, useRouterContext } from './hooks.js';
import { assertSupportedRoute, createRouter } from './router.js';
import { useScrollRestoration } from './useScrollRestoration.js';

/** Declares one route inside `<Routes>` or `createRoutesFromElements`; it never renders itself. */
export function Route() {
  throw new Error('A <Route> is only ever to be used as the child of <Routes> element, never rendered directly. Please wrap your <Route> in a <Routes>.');
}

/** Route objects (`path`, `index`, `element`, `errorElement`, `children`) from `<Route>` elements and fragments. */
export function createRoutesFromElements(children) {
  const routes = [];
  Children.forEach(children, (element) => {
    if (!isValidElement(element)) return;
    if (element.type === Fragment) {
      routes.push(...createRoutesFromElements(element.props.children));
      return;
    }
    if (element.type !== Route) {
      const name = typeof element.type === 'string' ? element.type : element.type.name;
      throw new Error(`[${name}] is not a <Route> component. All component children of <Routes> must be a <Route> or <React.Fragment>`);
    }
    const { props } = element;
    assertSupportedRoute(props);
    const route = { path: props.path, index: props.index, element: props.element, errorElement: props.errorElement };
    if (props.children) route.children = createRoutesFromElements(props.children);
    routes.push(route);
  });
  return routes;
}

// Clears its error when the location changes, so leaving a failed page (or
// retrying it with a new search) renders the route again.
class RouteErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: undefined, location: props.location };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  static getDerivedStateFromProps(props, state) {
    return state.location === props.location ? null : { error: undefined, location: props.location };
  }

  render() {
    if (this.state.error === undefined) return this.props.children;
    return (
      <RouteContext.Provider value={this.props.routeContext}>
        <RouteErrorContext.Provider value={this.state.error}>{this.props.errorElement}</RouteErrorContext.Provider>
      </RouteContext.Provider>
    );
  }
}

function useRenderedRoutes(routes, { errorBoundaries = false } = {}) {
  const { router } = useRouterContext('<Routes>');
  const { matches: parentMatches } = useContext(RouteContext);
  const location = useLocation();
  const routeMatch = parentMatches[parentMatches.length - 1];
  const parentParams = routeMatch ? routeMatch.params : {};
  const parentPathnameBase = routeMatch ? routeMatch.pathnameBase : '/';
  const pathname = location.pathname || '/';
  let remainingPathname = pathname;
  if (parentPathnameBase !== '/') {
    const parentSegments = parentPathnameBase.replace(/^\//, '').split('/');
    remainingPathname = `/${pathname.replace(/^\//, '').split('/').slice(parentSegments.length).join('/')}`;
  }
  const matches = matchRoutes(routes, { pathname: remainingPathname });
  if (!matches) return null;
  // Matching ran on the decoded pathname; re-encode so relative links built from
  // a match agree with the (encoded) location pathname.
  const encode = (value) => router.encodeLocation(value.replace(/%/g, '%25').replace(/\?/g, '%3F').replace(/#/g, '%23')).pathname;
  const renderedMatches = matches.map((match) => ({
    ...match,
    params: { ...parentParams, ...match.params },
    pathname: joinPaths([parentPathnameBase, encode(match.pathname)]),
    pathnameBase: match.pathnameBase === '/' ? parentPathnameBase : joinPaths([parentPathnameBase, encode(match.pathnameBase)]),
  }));
  // Build the branch inside out: each route renders its element with the
  // deeper route's element as its `<Outlet>`.
  let outlet = null;
  for (let index = renderedMatches.length - 1; index >= 0; index -= 1) {
    const match = renderedMatches[index];
    const branch = parentMatches.concat(renderedMatches.slice(0, index + 1));
    let rendered = (
      <RouteContext.Provider value={{ outlet, matches: branch }}>
        {match.route.element ? match.route.element : outlet}
      </RouteContext.Provider>
    );
    if (errorBoundaries && match.route.errorElement) {
      rendered = (
        <RouteErrorBoundary location={location} errorElement={match.route.errorElement} routeContext={{ outlet: null, matches: branch }}>
          {rendered}
        </RouteErrorBoundary>
      );
    }
    outlet = rendered;
  }
  return outlet;
}

// Reuse route objects for the same JSX even when an initial render suspends.
const routesByChildren = new WeakMap();

/** Render the first-ranked `<Route>` among `children` for the current location, nested under the calling route. */
export function Routes({ children }) {
  let routes = routesByChildren.get(children);
  if (!routes) {
    routes = createRoutesFromElements(children);
    if (Array.isArray(children) || isValidElement(children)) routesByChildren.set(children, routes);
  }
  return useRenderedRoutes(routes);
}

/** The child route element of the route that renders it. */
export const Outlet = () => useContext(RouteContext).outlet;

/** Navigate (in an effect) as soon as it renders; `to` resolves against its route. */
export function Navigate({ to, replace, state }) {
  const { router } = useRouterContext('<Navigate>');
  const navigate = useNavigate();
  const path = useResolvedPath(to);
  // Checked here because the effect only sees the resolved, already in-app path.
  rejectExternalNavigation(to, path, router);
  const jsonPath = JSON.stringify(path);
  useEffect(() => {
    navigate(JSON.parse(jsonPath), { replace, state });
  }, [navigate, jsonPath, replace, state]);
  return null;
}

function RouterRoutes({ routes }) {
  return useRenderedRoutes(routes, { errorBoundaries: true });
}

/**
 * Render `router` (from `createBrowserRouter` / `createMemoryRouter`): its
 * route objects, each `errorElement` an error boundary for its subtree.
 */
export function RouterProvider({ router, children }) {
  if (useInRouterContext()) throw new Error('You cannot render a router inside another router. You should never have more than one in your app.');
  const [state, setState] = useState(router.state);
  const renderedState = useRef(state);
  useScrollRestoration(router, state);
  useLayoutEffect(() => router.subscribe((next) => {
    renderedState.current = next;
    startTransition(() => setState(next));
  }), [router]);
  // A navigation that ran between this render and the subscription above would otherwise never reach the screen.
  useLayoutEffect(() => {
    if (renderedState.current === router.state) return;
    renderedState.current = router.state;
    startTransition(() => setState(router.state));
  }, [router]);
  const routerContext = useMemo(() => ({ router, blockers: state.blockers }), [router, state.blockers]);
  const locationContext = useMemo(
    () => ({ location: state.location, navigationType: state.historyAction }),
    [state.location, state.historyAction],
  );
  return (
    <RouterContext.Provider value={routerContext}>
      <LocationContext.Provider value={locationContext}>
        {router.routes ? <RouterRoutes routes={router.routes} /> : children}
      </LocationContext.Provider>
    </RouterContext.Provider>
  );
}

/** A router over an in-memory history for tests; `initialEntries` are paths or `{ pathname, search, hash, state }`. */
export function MemoryRouter({ initialEntries, initialIndex, children }) {
  const routerRef = useRef(null);
  if (!routerRef.current) {
    routerRef.current = createRouter({ history: createMemoryHistory({ initialEntries, initialIndex }) });
  }
  return <RouterProvider router={routerRef.current}>{children}</RouterProvider>;
}
