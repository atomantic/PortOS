/**
 * Request-target parsing (pathname, search, query) and Location-header URL encoding for the HTTP framework.
 *
 * Ported from parseurl 1.3.3 and encodeurl 2.0.0 (MIT, see LICENSE.upstream).
 * parseurl's fast path is kept exactly; its fallback was Node's deprecated
 * `url.parse()`, so the parts of that algorithm a request target can reach are
 * reimplemented here: surrounding whitespace trimmed, backslashes before the
 * query turned into slashes, absolute-form (`http://host/path`) reduced to its
 * path, unsafe characters percent-escaped, and the fragment dropped.
 */

const AUTO_ESCAPE = {
  '\t': '%09', '\n': '%0A', '\r': '%0D', ' ': '%20', '"': '%22', "'": '%27', '<': '%3C', '>': '%3E',
  '\\': '%5C', '^': '%5E', '`': '%60', '{': '%7B', '|': '%7C', '}': '%7D',
};
const AUTO_ESCAPE_REGEXP = /[\t\n\r "'<>\\^`{|}]/g;
const ABSOLUTE_FORM_REGEXP = /^[a-z0-9.+-]+:\/\/[^/?#]*/i;
// url.parse() trims the characters it treats as whitespace: tab, LF, VT, FF,
// CR, space, NBSP and the BOM.
const EDGE_WHITESPACE_REGEXP = /^[\t\n\v\f\r \u00A0\uFEFF]+|[\t\n\v\f\r \u00A0\uFEFF]+$/g;

function legacyParse(input) {
  let rest = input.replace(EDGE_WHITESPACE_REGEXP, '');
  const stop = rest.search(/[?#]/);
  const head = stop === -1 ? rest : rest.slice(0, stop);
  rest = head.replace(/\\/g, '/') + (stop === -1 ? '' : rest.slice(stop));
  const absolute = ABSOLUTE_FORM_REGEXP.exec(rest);
  if (absolute) rest = rest.slice(absolute[0].length);
  rest = rest.replace(AUTO_ESCAPE_REGEXP, (ch) => AUTO_ESCAPE[ch]);
  const hash = rest.indexOf('#');
  if (hash !== -1) rest = rest.slice(0, hash);
  const qm = rest.indexOf('?');
  const pathname = (qm === -1 ? rest : rest.slice(0, qm)) || (absolute ? '/' : null);
  const search = qm === -1 ? null : rest.slice(qm);
  const query = qm === -1 ? null : rest.slice(qm + 1);
  // `origin` (scheme and authority of an absolute-form target) is what
  // url.format() would put back in a serve-static redirect.
  return { pathname, search, query, path: (pathname || '') + (search || ''), origin: absolute ? absolute[0] : '' };
}

function fastParse(str) {
  if (typeof str !== 'string' || str.charCodeAt(0) !== 0x2f) return legacyParse(String(str));
  let pathname = str;
  let query = null;
  let search = null;
  for (let i = 1; i < str.length; i++) {
    switch (str.charCodeAt(i)) {
      case 0x3f:
        if (search === null) {
          pathname = str.substring(0, i);
          query = str.substring(i + 1);
          search = str.substring(i);
        }
        break;
      case 0x09:
      case 0x0a:
      case 0x0c:
      case 0x0d:
      case 0x20:
      case 0x23:
      case 0xa0:
      case 0xfeff:
        return legacyParse(str);
    }
  }
  return { pathname, search, query, path: str, origin: '' };
}

const cache = new WeakMap();

function cachedParse(req, field, url) {
  const entries = cache.get(req) || {};
  const hit = entries[field];
  if (hit && hit.raw === url) return hit.parsed;
  const parsed = fastParse(url);
  entries[field] = { raw: url, parsed };
  cache.set(req, entries);
  return parsed;
}

/** `{ pathname, search, query, path, origin }` of `req.url`, cached per request until the url changes; undefined without a url. */
export function parseUrl(req) {
  if (req.url === undefined) return undefined;
  return cachedParse(req, 'url', req.url);
}

/** The same parse of `req.originalUrl` (falling back to `req.url`), as finalhandler and serve-static use. */
export function parseOriginalUrl(req) {
  if (typeof req.originalUrl !== 'string') return parseUrl(req);
  return cachedParse(req, 'originalUrl', req.originalUrl);
}

const ENCODE_CHARS_REGEXP = /(?:[^\x21\x23-\x3B\x3D\x3F-\x5F\x61-\x7A\x7C\x7E]|%(?:[^0-9A-Fa-f]|[0-9A-Fa-f][^0-9A-Fa-f]|$))+/g;
const UNMATCHED_SURROGATE_PAIR_REGEXP = /(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF]([^\uDC00-\uDFFF]|$)/g;

/** Percent-encode a URL for a Location header without double-encoding existing valid escapes. */
export function encodeUrl(url) {
  return String(url)
    .replace(UNMATCHED_SURROGATE_PAIR_REGEXP, '$1\uFFFD$2')
    .replace(ENCODE_CHARS_REGEXP, encodeURI);
}
