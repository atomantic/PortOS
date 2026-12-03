// Own the current location, apply PUSH/REPLACE/POP navigations to a history, and park ones a blocker refuses.
//
// Navigations commit synchronously: there are no loaders, so nothing sits
// between deciding to navigate and writing history. Only one blocker is
// consulted, the most recently registered, matching React Router's "a router
// only supports one blocker at a time". A blocked Back/Forward has already
// moved the URL by the time popstate fires, so it is undone with
// `history.go(-delta)` and redone on `proceed()` once that revert lands.

import { createBrowserHistory, createLocation, createMemoryHistory, createPath, NavigationType, rejectExternalNavigation } from './history.js';
import { getResolveToMatches, matchRoutes, resolveTo } from './matching.js';

export const IDLE_BLOCKER = Object.freeze({ state: 'unblocked', proceed: undefined, reset: undefined, location: undefined });

// React Router route options this router does not implement. Ignoring one would
// render a blank or wrongly-matched page instead of failing where it is written.
const UNSUPPORTED_ROUTE_OPTIONS = ['loader', 'action', 'lazy', 'middleware', 'shouldRevalidate', 'Component', 'ErrorBoundary', 'HydrateFallback', 'hydrateFallbackElement', 'caseSensitive'];

/** Throw for a route (object or `<Route>` props) that uses an option this router does not implement. */
export function assertSupportedRoute(route) {
  const unsupported = UNSUPPORTED_ROUTE_OPTIONS.find((option) => route[option] !== undefined);
  if (unsupported) throw new Error(`Route option "${unsupported}" is not supported by client/src/lib/router (route path "${route.path ?? ''}").`);
  if (route.index && route.children) throw new Error('An index route cannot have child routes.');
}

const assertSupportedRoutes = (routes) => {
  for (const route of routes) {
    assertSupportedRoute(route);
    if (route.children) assertSupportedRoutes(route.children);
  }
};

/**
 * A router over `history`. `routes` (route objects: `path`, `index`,
 * `element`, `errorElement`, `children`) are what `<RouterProvider>` renders;
 * a router built for `<MemoryRouter>` has none and renders its children.
 */
export function createRouter({ history, routes = null, scrollRestoration = false }) {
  if (routes) assertSupportedRoutes(routes);
  let state = { historyAction: history.action, location: history.location, blockers: new Map() };
  const subscribers = new Set();
  const blockerFunctions = new Map();
  // Keep the initiating POP parked until the browser returns to this entry.
  let pendingPopRevert;

  const updateState = (patch) => {
    state = { ...state, ...patch };
    for (const subscriber of [...subscribers]) subscriber(state);
  };

  const setBlocker = (key, blocker) => {
    const blockers = new Map(state.blockers);
    blockers.set(key, blocker);
    updateState({ blockers });
  };

  const blockingKey = (args) => {
    if (blockerFunctions.size === 0) return undefined;
    const [key, shouldBlock] = [...blockerFunctions].at(-1);
    if (state.blockers.get(key)?.state === 'proceeding') return undefined;
    return shouldBlock(args) ? key : undefined;
  };

  const commit = (historyAction, location) => {
    if (historyAction === NavigationType.Push) history.push(location);
    else if (historyAction === NavigationType.Replace) history.replace(location);
    let { blockers } = state;
    if (blockers.size > 0) blockers = new Map([...blockers.keys()].map((key) => [key, IDLE_BLOCKER]));
    updateState({ historyAction, location, blockers });
  };

  function navigate(to, opts = {}) {
    if (typeof to === 'number') {
      history.go(to);
      return Promise.resolve();
    }
    const matches = routes ? matchRoutes(routes, state.location) : null;
    const path = resolveTo(to, getResolveToMatches(matches ?? []), state.location.pathname);
    const currentLocation = state.location;
    let nextLocation = createLocation(currentLocation, path, opts.state);
    nextLocation = { ...nextLocation, ...history.encodeLocation(nextLocation) };
    rejectExternalNavigation(to, nextLocation, history);
    const replace = opts.replace === undefined
      ? createPath(currentLocation) === createPath(nextLocation)
      : opts.replace === true;
    const historyAction = replace ? NavigationType.Replace : NavigationType.Push;
    const key = blockingKey({ currentLocation, nextLocation, historyAction });
    if (key) {
      setBlocker(key, {
        state: 'blocked',
        location: nextLocation,
        proceed() {
          setBlocker(key, { state: 'proceeding', proceed: undefined, reset: undefined, location: nextLocation });
          navigate(to, opts);
        },
        reset() { setBlocker(key, IDLE_BLOCKER); },
      });
      return Promise.resolve();
    }
    commit(historyAction, nextLocation);
    return Promise.resolve();
  }

  const handlePop = ({ action, location, delta }) => {
    if (pendingPopRevert) {
      if (location.key === pendingPopRevert.key) {
        const { finish } = pendingPopRevert;
        pendingPopRevert = undefined;
        finish();
      } else if (delta != null) {
        // A second traversal can arrive ahead of our revert. Recompute the
        // distance from the entry the browser actually reached.
        pendingPopRevert.distance -= delta;
        if (pendingPopRevert.distance) history.go(pendingPopRevert.distance);
      }
      return;
    }
    const key = blockingKey({ currentLocation: state.location, nextLocation: location, historyAction: action });
    // Without a signed distance there is no history traversal to undo.
    if (key && delta) {
      const reverted = new Promise((finish) => {
        pendingPopRevert = { key: state.location.key, distance: -delta, finish };
      });
      history.go(-delta);
      setBlocker(key, {
        state: 'blocked',
        location,
        proceed() {
          setBlocker(key, { state: 'proceeding', proceed: undefined, reset: undefined, location });
          reverted.then(() => history.go(delta));
        },
        reset() { setBlocker(key, IDLE_BLOCKER); },
      });
      return;
    }
    commit(action, location);
  };

  const unlisten = history.listen(handlePop);
  return {
    routes,
    scrollRestoration,
    get state() { return state; },
    dispose() {
      unlisten();
      subscribers.clear();
      blockerFunctions.clear();
    },
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    navigate,
    createHref: history.createHref,
    createURL: history.createURL,
    encodeLocation: history.encodeLocation,
    // Register (or refresh) a blocker's predicate; its key keeps its place in registration order.
    getBlocker(key, fn) {
      if (blockerFunctions.get(key) !== fn) blockerFunctions.set(key, fn);
      return state.blockers.get(key) || IDLE_BLOCKER;
    },
    // An unmounting blocker drops out without a re-render; nothing else reads its entry.
    deleteBlocker(key) {
      blockerFunctions.delete(key);
      state.blockers.delete(key);
    },
  };
}

/** A router over `window.history` that renders `routes` through `<RouterProvider>`. */
export function createBrowserRouter(routes) {
  return createRouter({ history: createBrowserHistory(), routes, scrollRestoration: true });
}

/** A router over an in-memory history, for tests: `initialEntries` are paths or `{ pathname, search, hash, state }`. */
export function createMemoryRouter(routes, { initialEntries, initialIndex } = {}) {
  return createRouter({ history: createMemoryHistory({ initialEntries, initialIndex }), routes });
}
