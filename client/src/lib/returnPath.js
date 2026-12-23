/** Reads a `returnTo` query param as a same-origin path and names the page it leads back to. */

import { getNavPageForPath } from './navShell.js';

/** The path, query and hash of `returnTo`, or null when it is missing or leads anywhere but this app. */
export function readReturnPath(search) {
  const value = new URLSearchParams(search).get('returnTo');
  if (!value?.startsWith('/') || !URL.canParse(value, window.location.origin)) return null;
  const url = new URL(value, window.location.origin);
  // `/.//host` parses as this origin with the path `//host`, which a link would follow off-site.
  if (url.origin !== window.location.origin || url.pathname.startsWith('//')) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

export function returnPageLabel(path) {
  if (/^\/(?:[?#]|$)/.test(path)) return 'Dashboard';
  return getNavPageForPath(path)?.label || 'where you were';
}
