// Browser and in-memory session history for the owned router: keyed locations and PUSH/REPLACE/POP navigation.
//
// The browser history stores `{ usr, key, idx }` in `window.history.state`, the
// same shape React Router wrote, so entries a tab created before this router
// shipped still restore their state and key and still report a POP delta.
// A signed delta lets the router revert a blocked Back/Forward. The
// browser's entry indexes also account for entries created outside the router.
// Adapted from React Router (see LICENSE.react-router).

export const NavigationType = Object.freeze({ Pop: 'POP', Push: 'PUSH', Replace: 'REPLACE' });

const ABSOLUTE_URL = /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i;
const PROTOCOL_RELATIVE_URL = /^[\\/]{2}/;

/** Split `/a?b=1#c` into `{ pathname, search, hash }`, omitting the parts that are absent. */
export function parsePath(path) {
  const parsed = {};
  if (!path) return parsed;
  let rest = path;
  const hashIndex = rest.indexOf('#');
  if (hashIndex >= 0) {
    parsed.hash = rest.slice(hashIndex);
    rest = rest.slice(0, hashIndex);
  }
  const searchIndex = rest.indexOf('?');
  if (searchIndex >= 0) {
    parsed.search = rest.slice(searchIndex);
    rest = rest.slice(0, searchIndex);
  }
  if (rest) parsed.pathname = rest;
  return parsed;
}

/** Join `{ pathname, search, hash }` back into one path string. */
export function createPath({ pathname = '/', search = '', hash = '' }) {
  let path = pathname;
  if (search && search !== '?') path += search.charAt(0) === '?' ? search : `?${search}`;
  if (hash && hash !== '#') path += hash.charAt(0) === '#' ? hash : `#${hash}`;
  return path;
}

const createKey = () => Math.random().toString(36).slice(2, 10);

/** A full location for `to`, inheriting `current`'s pathname when `to` names only a search or hash. */
export function createLocation(current, to, state = null, key) {
  return {
    pathname: typeof current === 'string' ? current : current.pathname,
    search: '',
    hash: '',
    ...(typeof to === 'string' ? parsePath(to) : to),
    state,
    key: to?.key || key || createKey(),
  };
}

const hrefFor = (to) => (typeof to === 'string' ? to : createPath(to));

function urlFor(origin, to) {
  // A trailing space would be trimmed by the URL parser; keep it as part of the path.
  let href = hrefFor(to).replace(/ $/, '%20');
  if (PROTOCOL_RELATIVE_URL.test(href)) href = origin + href;
  return new URL(href, origin);
}

/** History backed by `window.history` and `popstate`. */
export function createBrowserHistory() {
  const win = window;
  const globalHistory = win.history;
  // Restoration mode belongs to each history entry. Fragment entries keep the
  // browser's native scroll behavior, including when revisiting an anchor.
  const setScrollRestoration = (hash) => {
    const mode = hash ? 'auto' : 'manual';
    if (globalHistory.scrollRestoration !== mode) globalHistory.scrollRestoration = mode;
  };
  setScrollRestoration(win.location.hash);
  const origin = win.location.origin !== 'null' ? win.location.origin : win.location.href;
  let action = NavigationType.Pop;
  let listener = null;
  const readIndex = () => {
    const idx = globalHistory.state?.idx;
    return Number.isInteger(idx) ? idx : null;
  };
  const readEntryIndex = () => win.navigation?.currentEntry?.index ?? -1;
  let index = readIndex();
  let entryIndex = readEntryIndex();
  let length = globalHistory.length;
  if (index == null) {
    index = 0;
    globalHistory.replaceState({ ...globalHistory.state, idx: index }, '');
  }

  const readLocation = () => {
    const { pathname, search, hash } = win.location;
    const state = globalHistory.state;
    return createLocation('', { pathname, search, hash }, state?.usr || null, state?.key || 'default');
  };

  const historyState = (location, idx) => ({ usr: location.state, key: location.key, idx });

  const handlePop = () => {
    action = NavigationType.Pop;
    const nextEntryIndex = readEntryIndex();
    let nextIndex = readIndex();
    let delta = nextIndex == null || index == null ? null : nextIndex - index;
    if (entryIndex >= 0 && nextEntryIndex >= 0) delta = nextEntryIndex - entryIndex;

    let location = readLocation();
    if (nextIndex == null && index != null) {
      // Legacy browsers only expose the history length and entry state. A
      // growing history signals a native fragment push; otherwise assume Back.
      delta ??= globalHistory.length > length ? 1 : -1;
      nextIndex = index + delta;
      location = { ...location, key: createKey() };
      globalHistory.replaceState(historyState(location, nextIndex), '');
    }
    setScrollRestoration(location.hash);
    index = nextIndex;
    entryIndex = nextEntryIndex;
    length = globalHistory.length;
    listener?.({ action, location, delta });
  };

  return {
    get action() { return action; },
    get location() { return readLocation(); },
    get index() { return index; },
    createHref: hrefFor,
    createURL: (to) => urlFor(origin, to),
    encodeLocation(to) {
      const url = urlFor(origin, to);
      return { pathname: url.pathname, search: url.search, hash: url.hash };
    },
    listen(fn) {
      if (listener) throw new Error('A browser history accepts only one listener');
      listener = fn;
      win.addEventListener('popstate', handlePop);
      return () => {
        win.removeEventListener('popstate', handlePop);
        listener = null;
      };
    },
    push(location) {
      action = NavigationType.Push;
      index = (readIndex() ?? index ?? 0) + 1;
      const url = createPath(location);
      try {
        globalHistory.pushState(historyState(location, index), '', url);
        setScrollRestoration(location.hash);
        entryIndex = readEntryIndex();
        length = globalHistory.length;
      } catch (error) {
        // Unserializable state is a caller bug; anything else (Safari's
        // pushState rate limit) still has to reach the destination.
        if (error instanceof DOMException && error.name === 'DataCloneError') throw error;
        win.location.assign(url);
      }
    },
    replace(location) {
      action = NavigationType.Replace;
      index = readIndex() ?? index;
      globalHistory.replaceState(historyState(location, index), '', createPath(location));
      setScrollRestoration(location.hash);
      entryIndex = readEntryIndex();
      length = globalHistory.length;
    },
    go: (delta) => globalHistory.go(delta),
  };
}

/** History held in an array, for tests and other non-browser hosts. `go()` notifies synchronously. */
export function createMemoryHistory({ initialEntries = ['/'], initialIndex } = {}) {
  const origin = 'http://localhost';
  const entries = initialEntries.map((entry, i) => createLocation(
    '/',
    entry,
    typeof entry === 'string' ? null : entry.state,
    i === 0 ? 'default' : undefined,
  ));
  const clamp = (n) => Math.min(Math.max(n, 0), entries.length - 1);
  let index = clamp(initialIndex == null ? entries.length - 1 : initialIndex);
  let action = NavigationType.Pop;
  let listener = null;

  return {
    get action() { return action; },
    get location() { return entries[index]; },
    get index() { return index; },
    createHref: hrefFor,
    createURL: (to) => urlFor(origin, to),
    encodeLocation(to) {
      const path = typeof to === 'string' ? parsePath(to) : to;
      return { pathname: path.pathname || '', search: path.search || '', hash: path.hash || '' };
    },
    listen(fn) {
      listener = fn;
      return () => { listener = null; };
    },
    push(location) {
      action = NavigationType.Push;
      index += 1;
      entries.splice(index, entries.length, location);
    },
    replace(location) {
      action = NavigationType.Replace;
      entries[index] = location;
    },
    go(delta) {
      action = NavigationType.Pop;
      const nextIndex = clamp(index + delta);
      const actualDelta = nextIndex - index;
      index = nextIndex;
      listener?.({ action, location: entries[nextIndex], delta: actualDelta });
    },
  };
}

/** True when `to` names a scheme or a protocol-relative URL rather than an in-app path. */
export const isAbsoluteUrl = (to) => ABSOLUTE_URL.test(to);

/**
 * Throw when navigating to `to` (resolved to `resolvedPath`) would leave the
 * app's origin. `navigate()` is for in-app paths only; an external target
 * belongs in a plain `<a href>`, and a `pushState` to another origin would
 * throw anyway. `history` is anything with `createHref` and `createURL`.
 */
export function rejectExternalNavigation(to, resolvedPath, history) {
  const currentUrl = history.createURL('/');
  let originalUrl = null;
  try {
    originalUrl = new URL(hrefFor(to), currentUrl);
  } catch {
    // An unparseable target is judged by its resolved form below.
  }
  const resolvedUrl = new URL(history.createHref(resolvedPath), currentUrl);
  if ((originalUrl && originalUrl.origin !== currentUrl.origin) || resolvedUrl.origin !== currentUrl.origin) {
    throw new Error('External navigation is not allowed');
  }
}
