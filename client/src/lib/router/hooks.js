// Router hooks: location, params, matching, navigation, search params, navigation blocking and route errors.
//
// `useNavigate()` returns a function whose identity follows the current
// pathname and route branch, the same contract React Router gave every page
// rendered through `<Routes>`: an effect that lists `navigate` re-runs after a
// pathname change, never after a search-only change. Calling it during render
// is ignored (with a warning) because a render may be discarded.

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { rejectExternalNavigation } from './history.js';
import { decodePath, getResolveToMatches, matchPath, resolveTo } from './matching.js';
import { LocationContext, RouteContext, RouteErrorContext, RouterContext } from './context.js';
import { IDLE_BLOCKER } from './router.js';

const outsideRouter = (caller) => new Error(`${caller} may be used only in the context of a router (<RouterProvider> or <MemoryRouter>).`);

/** The enclosing router and its rendered blocker map; throws outside a router. */
export function useRouterContext(caller) {
  const context = useContext(RouterContext);
  if (!context) throw outsideRouter(caller);
  return context;
}

function useLocationContext(caller) {
  const context = useContext(LocationContext);
  if (!context) throw outsideRouter(caller);
  return context;
}

export const useInRouterContext = () => useContext(LocationContext) != null;

/** The current location: `{ pathname, search, hash, state, key }`. */
export const useLocation = () => useLocationContext('useLocation()').location;

/** How the current location was reached: `'PUSH'`, `'REPLACE'` or `'POP'` (initial load, Back/Forward). */
export const useNavigationType = () => useLocationContext('useNavigationType()').navigationType;

/** The params of the deepest matched route, merged with its parents'. */
export function useParams() {
  const { matches } = useContext(RouteContext);
  return matches[matches.length - 1]?.params ?? {};
}

/** Match the whole current pathname against a path pattern; null when it does not match. */
export function useMatch(path) {
  const { pathname } = useLocation();
  return useMemo(() => matchPath(path, decodePath(pathname)), [pathname, path]);
}

/** `to` resolved against the route that renders the caller. */
export function useResolvedPath(to) {
  const { matches } = useContext(RouteContext);
  const { pathname: locationPathname } = useLocation();
  const routePathnamesJson = JSON.stringify(getResolveToMatches(matches));
  return useMemo(
    () => resolveTo(to, JSON.parse(routePathnamesJson), locationPathname),
    [to, routePathnamesJson, locationPathname],
  );
}

const navigateDuringRenderWarning = 'You should call navigate() in a React.useEffect(), not when your component is first rendered.';

/**
 * `navigate(to, { replace, state, preserveScroll })` for a path, or `navigate(delta)` to move through
 * history. `preserveScroll` keeps the scroll position and the history state on a push that stays on the
 * same pathname, for an overlay that opens over the page; other pushes start at the top. `stepBack` closes such an overlay:
 * where the entry before this one is `to`, it goes back there instead of leaving a second copy of the page.
 */
export function useNavigate() {
  const { router } = useRouterContext('useNavigate()');
  const { matches } = useContext(RouteContext);
  const { pathname: locationPathname } = useLocation();
  const routePathnamesJson = JSON.stringify(getResolveToMatches(matches));
  const activeRef = useRef(false);
  useLayoutEffect(() => { activeRef.current = true; });
  return useCallback((to, options = {}) => {
    if (!activeRef.current) {
      console.warn(`⚠️ ${navigateDuringRenderWarning}`);
      return;
    }
    if (typeof to === 'number') {
      router.navigate(to);
      return;
    }
    const path = resolveTo(to, JSON.parse(routePathnamesJson), locationPathname);
    rejectExternalNavigation(to, path, router);
    router.navigate(path, { replace: options.replace, state: options.state, preserveScroll: options.preserveScroll, stepBack: options.stepBack });
  }, [router, routePathnamesJson, locationPathname]);
}

function createSearchParams(init = '') {
  if (typeof init === 'string' || Array.isArray(init) || init instanceof URLSearchParams) return new URLSearchParams(init);
  return new URLSearchParams(Object.keys(init).flatMap((key) => {
    const value = init[key];
    return Array.isArray(value) ? value.map((v) => [key, v]) : [[key, value]];
  }));
}

/**
 * `[searchParams, setSearchParams]` for the current location. The setter takes
 * a string, entry list, object (array values repeat a key), URLSearchParams or
 * a function of a copy of the rendered params, plus `{ replace, state, preserveScroll, stepBack }`. It
 * keeps the pathname and drops the hash.
 */
export function useSearchParams() {
  const { search } = useLocation();
  const searchParams = useMemo(() => createSearchParams(search), [search]);
  const navigate = useNavigate();
  const setSearchParams = useCallback((nextInit, navigateOptions) => {
    const next = createSearchParams(typeof nextInit === 'function' ? nextInit(new URLSearchParams(searchParams)) : nextInit);
    navigate(`?${next}`, navigateOptions);
  }, [navigate, searchParams]);
  return [searchParams, setSearchParams];
}

let blockerId = 0;

/**
 * Park in-app navigations (and Back/Forward) for which `shouldBlock({
 * currentLocation, nextLocation, historyAction })` returns true. Returns `{
 * state: 'unblocked' | 'blocked' | 'proceeding', location, proceed, reset }`;
 * `proceed` and `reset` exist only while blocked.
 */
export function useBlocker(shouldBlock) {
  const { router, blockers } = useRouterContext('useBlocker()');
  const [blockerKey, setBlockerKey] = useState('');
  const blockerFunction = useCallback(
    (args) => (typeof shouldBlock === 'function' ? shouldBlock(args) : !!shouldBlock),
    [shouldBlock],
  );
  const activeBlockerKey = useRef('');
  const activeBlockerRouter = useRef(null);
  useEffect(() => {
    blockerId += 1;
    const key = String(blockerId);
    activeBlockerKey.current = key;
    activeBlockerRouter.current = router;
    setBlockerKey(key);
    return () => {
      activeBlockerKey.current = '';
      activeBlockerRouter.current = null;
      router.deleteBlocker(key);
    };
  }, [router]);
  useLayoutEffect(() => {
    if (blockerKey !== '' && blockerKey === activeBlockerKey.current && router === activeBlockerRouter.current) {
      router.getBlocker(blockerKey, blockerFunction);
    }
  }, [router, blockerKey, blockerFunction]);
  return blockerKey && blockers.has(blockerKey) ? blockers.get(blockerKey) : IDLE_BLOCKER;
}

/** Inside a route's `errorElement`: the error its boundary caught. */
export const useRouteError = () => useContext(RouteErrorContext);

/** True for an HTTP-style error response (`status`, `statusText`, `internal`, `data`) rather than a thrown Error. */
export function isRouteErrorResponse(error) {
  return error != null
    && typeof error.status === 'number'
    && typeof error.statusText === 'string'
    && typeof error.internal === 'boolean'
    && 'data' in error;
}
