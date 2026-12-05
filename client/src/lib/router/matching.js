// Rank and match route trees against a pathname and resolve relative navigation targets against matched routes.
//
// The ranking is React Router's, kept score-for-score because `App.jsx` relies
// on it: each branch scores its segments (static 10, dynamic 3, empty 1, +2 for
// an index route, -2 when it has a splat, plus the segment count) and ties keep
// declaration order among siblings. Optional segments (`:tab?`) explode into
// one branch per present/absent combination. Matching is case-insensitive and
// tolerates a trailing slash. Adapted from React Router (see LICENSE.react-router).

import { parsePath } from './history.js';

const PARAM = /^:[\w-]+$/;
const PARTIAL_PARAM = /^:[\w-]+/;
const DYNAMIC_SEGMENT = 3;
const PARTIAL_DYNAMIC_SEGMENT = 3.5;
const INDEX_ROUTE = 2;
const EMPTY_SEGMENT = 1;
const STATIC_SEGMENT = 10;
const SPLAT_PENALTY = -2;
const compiledBranchesByRoutes = new WeakMap();

export const joinPaths = (paths) => paths.join('/').replace(/[\\/]{2,}/g, '/');

function removeTrailingSlash(path, minLength = 0) {
  let end = path.length;
  while (end > minLength && path.charCodeAt(end - 1) === 47) end -= 1;
  return end === path.length ? path : path.slice(0, end);
}

const normalizePathname = (pathname) => removeTrailingSlash(pathname).replace(/^\/*/, '/');
const normalizeSearch = (search) => (!search || search === '?' ? '' : search.startsWith('?') ? search : `?${search}`);
const normalizeHash = (hash) => (!hash || hash === '#' ? '' : hash.startsWith('#') ? hash : `#${hash}`);

/** Decode each path segment, keeping an encoded `/` (`%2F`) inside its segment. */
export function decodePath(value) {
  try {
    return value.split('/').map((segment) => decodeURIComponent(segment).replace(/\//g, '%2F')).join('/');
  } catch {
    // A malformed escape (`/%E0%A4%A`) still has to match something; match it as typed.
    return value;
  }
}

// Every concrete path an optional-segment pattern stands for, longest first.
function explodeOptionalSegments(path) {
  const [first, ...rest] = path.split('/');
  const isOptional = first.endsWith('?');
  const required = first.replace(/\?$/, '');
  if (rest.length === 0) return isOptional ? [required, ''] : [required];
  const restExploded = explodeOptionalSegments(rest.join('/'));
  const result = restExploded.map((subpath) => (subpath === '' ? required : [required, subpath].join('/')));
  if (isOptional) result.push(...restExploded);
  return result.map((exploded) => (path.startsWith('/') && exploded === '' ? '/' : exploded));
}

function compilePath(path, end = true) {
  const params = [];
  let source = `^${path
    .replace(/\/*\*?$/, '')
    .replace(/^\/*/, '/')
    .replace(/[\\.*+^${}|()[\]]/g, '\\$&')
    .replace(/\/:([\w-]+)(\?)?/g, (match, paramName, isOptional, index, whole) => {
      params.push({ paramName, isOptional: isOptional != null });
      if (!isOptional) return '/([^\\/]+)';
      const nextChar = whole.charAt(index + match.length);
      return nextChar && nextChar !== '/' ? '/([^\\/]*)' : '(?:/([^\\/]*))?';
    })
    .replace(/\/((?:[^/?()[\]*^\\]|\\.)+)\?(?=\/|$|\()/g, '(?:/$1)?')}`;
  if (path.endsWith('*')) {
    params.push({ paramName: '*' });
    source += path === '*' || path === '/*' ? '(.*)$' : '(?:\\/(.+)|\\/*)$';
  } else if (end) {
    source += '\\/*$';
  } else if (path !== '' && path !== '/') {
    source += '(?:(?=\\/|$))';
  }
  return [new RegExp(source, 'i'), params];
}

function execPattern(matcher, compiledParams, pattern, pathname) {
  const match = pathname.match(matcher);
  if (!match) return null;
  const matchedPathname = match[0];
  let pathnameBase = removeTrailingSlash(matchedPathname, 1);
  const captureGroups = match.slice(1);
  const params = {};
  compiledParams.forEach(({ paramName, isOptional }, index) => {
    const value = captureGroups[index];
    if (paramName === '*') {
      pathnameBase = removeTrailingSlash(matchedPathname.slice(0, matchedPathname.length - (value || '').length), 1);
    }
    params[paramName] = isOptional && !value ? undefined : (value || '').replace(/%2F/g, '/');
  });
  return { params, pathname: matchedPathname, pathnameBase, pattern };
}

/** Match the whole of `pathname` against one path pattern (`:param`, optional `:param?`, trailing `*`). */
export function matchPath(path, pathname) {
  const [matcher, compiledParams] = compilePath(path);
  return execPattern(matcher, compiledParams, { path, end: true }, pathname);
}

function computeScore(path, index) {
  const segments = path.split('/');
  let score = segments.length;
  if (segments.includes('*')) score += SPLAT_PENALTY;
  if (index) score += INDEX_ROUTE;
  for (const segment of segments) {
    if (segment === '*') continue;
    if (PARAM.test(segment)) score += DYNAMIC_SEGMENT;
    else if (PARTIAL_PARAM.test(segment)) score += PARTIAL_DYNAMIC_SEGMENT;
    else score += segment === '' ? EMPTY_SEGMENT : STATIC_SEGMENT;
  }
  return score;
}

// Siblings (same parent chain) keep declaration order; other ties are equal.
function compareIndexes(a, b) {
  const siblings = a.length === b.length && a.slice(0, -1).every((n, i) => n === b[i]);
  return siblings ? a[a.length - 1] - b[b.length - 1] : 0;
}

function flattenRoutes(routes, branches = [], parentsMeta = [], parentPath = '', parentHasOptional = false) {
  const flattenRoute = (route, index, hasOptional, relativePathOverride) => {
    const meta = { relativePath: relativePathOverride ?? (route.path || ''), childrenIndex: index, route };
    if (meta.relativePath.startsWith('/')) {
      // An exploded optional parent can produce a prefix this absolute child no longer starts with.
      if (!meta.relativePath.startsWith(parentPath) && hasOptional) return;
      if (!meta.relativePath.startsWith(parentPath)) {
        throw new Error(`Absolute route path "${meta.relativePath}" nested under path "${parentPath}" is not valid. An absolute child route path must start with the combined path of all its parent routes.`);
      }
      meta.relativePath = meta.relativePath.slice(parentPath.length);
    }
    const path = joinPaths([parentPath, meta.relativePath]);
    const routesMeta = parentsMeta.concat(meta);
    if (route.children?.length > 0) {
      if (route.index === true) throw new Error(`Index routes must not have child routes. Please remove all child routes from route path "${path}".`);
      flattenRoutes(route.children, branches, routesMeta, path, hasOptional);
    }
    if (route.path == null && !route.index) return;
    branches.push({
      path,
      score: computeScore(path, route.index),
      routesMeta: routesMeta.map((entry, i) => {
        const [matcher, compiledParams] = compilePath(entry.relativePath, i === routesMeta.length - 1);
        return { ...entry, matcher, compiledParams };
      }),
    });
  };
  routes.forEach((route, index) => {
    if (route.path === '' || !route.path?.includes('?')) flattenRoute(route, index, parentHasOptional);
    else for (const exploded of explodeOptionalSegments(route.path)) flattenRoute(route, index, true, exploded);
  });
  return branches;
}

function matchRouteBranch(branch, pathname) {
  // One params object shared by every match in the branch, so a layout route's
  // `useParams()` also sees its descendants' params.
  const matchedParams = {};
  let matchedPathname = '/';
  const matches = [];
  for (let i = 0; i < branch.routesMeta.length; i += 1) {
    const meta = branch.routesMeta[i];
    const remainingPathname = matchedPathname === '/' ? pathname : pathname.slice(matchedPathname.length) || '/';
    const end = i === branch.routesMeta.length - 1;
    const match = execPattern(meta.matcher, meta.compiledParams, { path: meta.relativePath, end }, remainingPathname);
    if (!match) return null;
    Object.assign(matchedParams, match.params);
    matches.push({
      params: matchedParams,
      pathname: joinPaths([matchedPathname, match.pathname]),
      pathnameBase: normalizePathname(joinPaths([matchedPathname, match.pathnameBase])),
      route: meta.route,
    });
    if (match.pathnameBase !== '/') matchedPathname = joinPaths([matchedPathname, match.pathnameBase]);
  }
  return matches;
}

function rankedBranches(routes) {
  const cached = compiledBranchesByRoutes.get(routes);
  if (cached) return cached;
  const branches = flattenRoutes(routes);
  branches.sort((a, b) => (a.score !== b.score
    ? b.score - a.score
    : compareIndexes(a.routesMeta.map((meta) => meta.childrenIndex), b.routesMeta.map((meta) => meta.childrenIndex))));
  compiledBranchesByRoutes.set(routes, branches);
  return branches;
}

/**
 * The matched branch (root first) for a location in a `{ path, index, children }` route tree, or null.
 * Replace the route array when its configuration changes.
 */
export function matchRoutes(routes, locationArg) {
  const pathname = (typeof locationArg === 'string' ? parsePath(locationArg) : locationArg).pathname || '/';
  const decoded = decodePath(pathname);
  for (const branch of rankedBranches(routes)) {
    const matches = matchRouteBranch(branch, decoded);
    if (matches) return matches;
  }
  return null;
}

function resolvePathname(relativePath, fromPathname) {
  const segments = removeTrailingSlash(fromPathname).split('/');
  for (const segment of relativePath.split('/')) {
    if (segment === '..') {
      if (segments.length > 1) segments.pop();
    } else if (segment !== '.') {
      segments.push(segment);
    }
  }
  return segments.length > 1 ? segments.join('/') : '/';
}

// Resolve `to` (string or partial path) against `fromPathname` the way a relative URL path resolves.
function resolvePath(to, fromPathname) {
  const { pathname: rawPathname, search = '', hash = '' } = typeof to === 'string' ? parsePath(to) : to;
  let pathname = fromPathname;
  if (rawPathname) {
    const toPathname = rawPathname.replace(/[\\/]{2,}/g, '/');
    pathname = toPathname.startsWith('/') || toPathname.startsWith('\\')
      ? resolvePathname(toPathname.slice(1), '/')
      : resolvePathname(toPathname, fromPathname);
  }
  return { pathname, search: normalizeSearch(search), hash: normalizeHash(hash) };
}

/**
 * The pathname each route in a rendered branch contributes as a base for
 * relative links: pathless layout routes are skipped, and the deepest route
 * contributes its whole matched pathname (splat included).
 */
export function getResolveToMatches(matches) {
  const pathMatches = matches.filter((match, index) => index === 0 || (match.route.path && match.route.path.length > 0));
  return pathMatches.map((match, idx) => (idx === pathMatches.length - 1 ? match.pathname : match.pathnameBase));
}

/**
 * Resolve a navigation target. Absolute targets stand alone; relative ones
 * resolve against the deepest route's matched pathname, and each leading `..`
 * steps up one route (not one URL segment). A target with no pathname keeps
 * the current location's pathname.
 */
export function resolveTo(toArg, routePathnames, locationPathname) {
  const to = typeof toArg === 'string' ? parsePath(toArg) : { ...toArg };
  if (typeof toArg !== 'string') {
    for (const [field, char, dest] of [['pathname', '?', 'search'], ['pathname', '#', 'hash'], ['search', '#', 'hash']]) {
      if (to[field]?.includes(char)) {
        throw new Error(`Cannot include a '${char}' character in a manually specified \`to.${field}\` field [${JSON.stringify(to)}]. Please separate it out to the \`to.${dest}\` field.`);
      }
    }
  }
  const isEmptyPath = toArg === '' || to.pathname === '';
  const toPathname = isEmptyPath ? '/' : to.pathname;
  let from;
  if (toPathname == null) {
    from = locationPathname;
  } else {
    let routePathnameIndex = routePathnames.length - 1;
    if (toPathname.startsWith('..')) {
      const toSegments = toPathname.split('/');
      while (toSegments[0] === '..') {
        toSegments.shift();
        routePathnameIndex -= 1;
      }
      to.pathname = toSegments.join('/');
    }
    from = routePathnameIndex >= 0 ? routePathnames[routePathnameIndex] : '/';
  }
  const path = resolvePath(to, from);
  const hasExplicitTrailingSlash = toPathname && toPathname !== '/' && toPathname.endsWith('/');
  const hasCurrentTrailingSlash = (isEmptyPath || toPathname === '.') && locationPathname.endsWith('/');
  if (!path.pathname.endsWith('/') && (hasExplicitTrailingSlash || hasCurrentTrailingSlash)) path.pathname += '/';
  return path;
}
