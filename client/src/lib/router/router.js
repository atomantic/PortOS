// Own the current location, apply PUSH/REPLACE/POP navigations to a history, and park ones a blocker refuses.
//
// Navigations commit synchronously: there are no loaders, so nothing sits
// between deciding to navigate and writing history. Blockers are asked from
// newest to oldest and the navigation parks on the first that refuses it, so only
// one is `blocked` at a time. `proceed()` continues that navigation past every
// blocker already answered (`proceeding`); `reset()` or a new navigation forgets
// those answers. A blocked Back/Forward has already moved the URL by the time
// popstate fires, so it is undone with `history.go(-delta)` and redone on
// `proceed()` once that revert lands.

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
  let state = { historyAction: history.action, location: history.location, preserveScroll: false, blockers: new Map() };
  // The locations this page load has seen, by history index. A reload starts it empty.
  const visited = [];
  visited[history.index] = history.location;
  const subscribers = new Set();
  const blockerFunctions = new Map();
  // Keep the initiating POP parked until the browser returns to this entry.
  let pendingPopRevert;
  // The blockers already answered for the Back/Forward that `proceed()` is replaying.
  let pendingRedo;
  // Navigations asked for while a `stepBack` is under way: the browser goes back asynchronously, and an entry pushed
  // before it has landed would be the one it leaves.
  let afterStepBack = null;
  // Identifies the parked navigation, so a repeated or superseded `proceed()` does nothing.
  let parked;

  const updateState = (patch) => {
    state = { ...state, ...patch };
    for (const subscriber of [...subscribers]) subscriber(state);
  };

  const idleBlockers = () => new Map([...state.blockers.keys()].map((key) => [key, IDLE_BLOCKER]));

  const blockingKey = (args, passed) => [...blockerFunctions]
    .reverse()
    .find(([key, shouldBlock]) => !passed.has(key) && shouldBlock(args))?.[0];

  // Park a navigation to `location` on `key`; `resume` receives every blocker answered once it proceeds.
  const park = (key, location, passed, resume) => {
    const token = {};
    parked = token;
    pendingRedo = undefined;
    const proceeding = { state: 'proceeding', proceed: undefined, reset: undefined, location };
    const blockers = new Map([...blockerFunctions.keys()].map((other) => [other, passed.has(other) ? proceeding : IDLE_BLOCKER]));
    blockers.set(key, {
      state: 'blocked',
      location,
      proceed() {
        if (parked !== token) return;
        parked = undefined;
        updateState({ blockers: new Map(state.blockers).set(key, proceeding) });
        resume(new Set(passed).add(key));
      },
      reset() {
        if (parked !== token) return;
        parked = undefined;
        updateState({ blockers: idleBlockers() });
      },
    });
    updateState({ blockers });
  };

  const commit = (historyAction, location, preserveScroll = false) => {
    if (historyAction === NavigationType.Push) history.push(location);
    else if (historyAction === NavigationType.Replace) history.replace(location);
    pendingRedo = undefined;
    if (historyAction === NavigationType.Push) visited.length = history.index;
    visited[history.index] = location;
    const blockers = state.blockers.size > 0 ? idleBlockers() : state.blockers;
    updateState({ historyAction, location, preserveScroll, blockers });
  };

  // `passed` is set only when `proceed()` re-runs a parked navigation.
  function navigate(to, opts = {}, passed = new Set()) {
    if (afterStepBack) {
      afterStepBack.push(() => navigate(to, opts, passed));
      return Promise.resolve();
    }
    if (typeof to === 'number') {
      history.go(to);
      return Promise.resolve();
    }
    const matches = routes ? matchRoutes(routes, state.location) : null;
    const path = resolveTo(to, getResolveToMatches(matches ?? []), state.location.pathname);
    const currentLocation = state.location;
    let nextLocation = createLocation(currentLocation, path, opts.state);
    // An overlay is still the same page: without its history state a page would see it vanish, and come back on closing.
    if (opts.preserveScroll && opts.state === undefined && nextLocation.pathname === currentLocation.pathname) {
      nextLocation.state = currentLocation.state;
    }
    nextLocation = { ...nextLocation, ...history.encodeLocation(nextLocation) };
    rejectExternalNavigation(to, nextLocation, history);
    const previous = visited[history.index - 1];
    if (opts.stepBack && previous && createPath(previous) === createPath(nextLocation)) {
      afterStepBack = [];
      history.go(-1);
      return Promise.resolve();
    }
    const replace = opts.replace === undefined
      ? createPath(currentLocation) === createPath(nextLocation)
      : opts.replace === true;
    const historyAction = replace ? NavigationType.Replace : NavigationType.Push;
    const key = blockingKey({ currentLocation, nextLocation, historyAction }, passed);
    if (key) {
      park(key, nextLocation, passed, (answered) => navigate(to, opts, answered));
      return Promise.resolve();
    }
    commit(historyAction, nextLocation, opts.preserveScroll === true);
    return Promise.resolve();
  }

  const handlePop = (pop) => {
    const waiting = afterStepBack ?? [];
    afterStepBack = null;
    applyPop(pop);
    for (const run of waiting) run();
  };

  const applyPop = ({ action, location, delta }) => {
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
    const passed = pendingRedo?.key === location.key ? pendingRedo.passed : new Set();
    pendingRedo = undefined;
    const key = blockingKey({ currentLocation: state.location, nextLocation: location, historyAction: action }, passed);
    // Without a signed distance there is no history traversal to undo.
    if (key && delta) {
      const reverted = new Promise((finish) => {
        pendingPopRevert = { key: state.location.key, distance: -delta, finish };
      });
      history.go(-delta);
      park(key, location, passed, (answered) => {
        pendingRedo = { key: location.key, passed: answered };
        reverted.then(() => history.go(delta));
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
    /** Steps back to the nearest earlier entry on `pathname` (negative), or 0 when this page load has not seen one. */
    stepsBackTo(pathname) {
      const at = visited.findLastIndex((entry, i) => i < history.index && entry?.pathname === pathname);
      return at < 0 ? 0 : at - history.index;
    },
    createHref: history.createHref,
    createURL: history.createURL,
    encodeLocation: history.encodeLocation,
    // Register (or refresh) a blocker's predicate; its key keeps its place in registration order.
    getBlocker(key, fn) {
      if (blockerFunctions.get(key) !== fn) blockerFunctions.set(key, fn);
      return state.blockers.get(key) || IDLE_BLOCKER;
    },
    // An unmounting blocker drops out without a re-render, unless a navigation was parked on it:
    // nothing can answer that one any more, so the blockers it had passed go idle again.
    deleteBlocker(key) {
      const wasParked = state.blockers.get(key)?.state === 'blocked';
      blockerFunctions.delete(key);
      state.blockers.delete(key);
      if (wasParked) updateState({ blockers: idleBlockers() });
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
