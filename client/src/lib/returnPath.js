/** Reads a `returnTo` query param as a same-origin path, builds POST launcher links, and names return pages. */

import { getNavPageForPath } from './navShell.js';

const POST_LAUNCHER_PATH = '/post/launcher';

function normalizeReturnPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || !URL.canParse(value, window.location.origin)) return null;
  const url = new URL(value, window.location.origin);
  // `/.//host` parses as this origin with the path `//host`, which a link would follow off-site.
  if (url.origin !== window.location.origin || url.pathname.startsWith('//')) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The path, query and hash of `returnTo`, or null when it is missing or leads anywhere but this app. */
export function readReturnPath(search) {
  return normalizeReturnPath(new URLSearchParams(search).get('returnTo'));
}

/** Builds a same-origin `/post/launcher` link with `start`, `mode`, `drill`, `from`, and a validated `returnTo`. */
export function buildPostLauncherLink({ from, returnTo, start = 'one', mode, drill } = {}) {
  const params = new URLSearchParams();
  if (start) params.set('start', start);
  if (mode === 'train' || mode === 'test') params.set('mode', mode);
  if (typeof drill === 'string' && drill.trim()) params.set('drill', drill.trim());
  if (from) params.set('from', from);
  const safeReturnTo = normalizeReturnPath(returnTo);
  if (safeReturnTo) params.set('returnTo', safeReturnTo);
  const query = params.toString();
  return query ? `${POST_LAUNCHER_PATH}?${query}` : POST_LAUNCHER_PATH;
}

/** Appends a validated same-origin `returnTo` param to `/post/launcher` links; leaves other targets unchanged. */
export function appendPostReturnPath(to, returnTo) {
  const safeTo = normalizeReturnPath(to);
  if (!safeTo) return to;
  const url = new URL(safeTo, window.location.origin);
  if (url.pathname !== POST_LAUNCHER_PATH) return to;
  const safeReturnTo = normalizeReturnPath(returnTo);
  if (safeReturnTo) url.searchParams.set('returnTo', safeReturnTo);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function returnPageLabel(path) {
  if (/^\/(?:[?#]|$)/.test(path)) return 'Dashboard';
  return getNavPageForPath(path)?.label || 'where you were';
}
