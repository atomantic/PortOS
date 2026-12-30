/**
 * Pinterest board links: `isPinterestHost(host)` (explicit domain allow-list) and
 * `normalizePinterestFeedUrl(input)` (board URL or `.rss` → `{ feedUrl, boardUrl, isSection }`).
 *
 * `feedUrl` identifies a stored link and is what an older peer syncs from. PortOS does not read the
 * feed itself: it lists only a board's newest ~25 pins, and names them with opaque codes that do not
 * match the pin numbers a board page uses, so its pins cannot be deduplicated.
 */

import { ServerError } from './errorHandler.js';

// Explicit allow-list of Pinterest's REGISTRABLE domains. A registrable-label
// check ("second-to-last label is pinterest") is NOT enough: an attacker can
// register `pinterest.zip`, `pinterest.app`, etc. (real TLDs), and the importer
// would then fetch/download from an arbitrary host the SSRF guard otherwise
// permits (it allows public hosts by design). Pinterest's RSS feeds all live on
// `pinterest.com`; the country domains redirect to it (and safeUrlFetch follows
// one validated redirect), but accept them so a pasted ccTLD board URL still
// works. A host matches when it equals one of these or is a subdomain of one.
const PINTEREST_DOMAINS = Object.freeze([
  'pinterest.com',
  'pinterest.co.uk', 'pinterest.ca', 'pinterest.fr', 'pinterest.de',
  'pinterest.es', 'pinterest.it', 'pinterest.pt', 'pinterest.nl',
  'pinterest.se', 'pinterest.dk', 'pinterest.at', 'pinterest.ch',
  'pinterest.ie', 'pinterest.nz', 'pinterest.co.nz', 'pinterest.ph',
  'pinterest.jp', 'pinterest.co.jp', 'pinterest.co.kr', 'pinterest.cl',
  'pinterest.com.au', 'pinterest.com.mx',
]);

// Accepts pinterest.com, www.pinterest.com, br.pinterest.com, pinterest.co.uk;
// rejects pinterest.zip, pinterest.evil.com, pinterest.com.evil.com,
// evilpinterest.com.
export function isPinterestHost(host) {
  const h = host.toLowerCase();
  return PINTEREST_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

const badUrl = (msg) => new ServerError(msg, { status: 400, code: 'INVALID_PINTEREST_URL' });

/**
 * Normalize a user-supplied Pinterest board URL (or an already-`.rss` feed URL)
 * into `{ feedUrl, boardUrl, isSection }`. Accepts the human board URL and
 * appends `.rss`; passes a `.rss` URL through. Throws a 400 ServerError for a
 * non-URL, a non-http(s) scheme, a non-Pinterest host, or a board-less root path.
 *
 * Pinterest has a feed for a top-level board (`/user/board.rss`) but none for a
 * *section* (`/user/board/section/`), so a section keeps its own `boardUrl` and
 * takes its board's `feedUrl`. Sections of one board therefore share a `feedUrl`.
 */
export function normalizePinterestFeedUrl(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw badUrl('A Pinterest board URL is required');
  }
  let u;
  try { u = new URL(input.trim()); } catch { throw badUrl('Not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw badUrl('Pinterest URL must be http(s)');
  }
  const host = u.hostname.toLowerCase();
  if (!isPinterestHost(host)) {
    throw badUrl('That doesn’t look like a Pinterest board URL');
  }
  // A board lives at /<user>/<board>/ and its feed at /<user>/<board>.rss.
  const path = u.pathname.replace(/\/+$/, '');
  if (!path) {
    throw badUrl('Include the board path, e.g. pinterest.com/user/board');
  }
  const isRss = path.toLowerCase().endsWith('.rss');
  // Logical (no `.rss`) path → segments. A section is anything deeper than
  // /<user>/<board>; the RSS feed always lives at the first two segments.
  const logicalPath = isRss ? path.slice(0, -'.rss'.length) : path;
  const segments = logicalPath.split('/').filter(Boolean);
  if (segments.length < 2 || /^(?:pin|login|session|url_shortener)$/i.test(segments[0])) {
    throw badUrl('Use a Pinterest board URL, not a pin or profile link');
  }
  const isSection = segments.length > 2;
  const feedPath = isSection ? `/${segments.slice(0, 2).join('/')}.rss` : `${logicalPath}.rss`;
  // Keep the section path the user pasted as the displayed board URL.
  return {
    feedUrl: `https://${host}${feedPath}`,
    boardUrl: `https://${host}${logicalPath}/`,
    isSection,
  };
}
