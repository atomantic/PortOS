/**
 * X.com (Twitter) post URL + media — pure helpers (no I/O).
 *
 * Pure x.com/twitter.com post helpers: `parseXPostUrl(input)` (post URL → `{ statusId, canonicalUrl
 * }`, host-gated), lookup URL builders (`buildSyndicationUrl`/`syndicationToken`,
 * `buildFxTwitterUrl`, `buildVxTwitterUrl`, `buildXPostLookupUrls`), `parseXPostResponse(raw,
 * source)`, and `extractXPostMedia(json)` (→ `{ images, video }`). Feeds the mood-board X post
 * importer and the saved-post preview lookup (`services/xSaved/polling.js`).
 *
 * `parseXPostUrl` validates a pasted post URL and reduces it to a status id
 * plus a username-independent canonical URL (the mood-board importer's
 * per-item dedupe key). `buildXPostLookupUrls` orders Twitter's public
 * syndication endpoint first, then the public FxTwitter and VxTwitter JSON
 * embed APIs as fallbacks when X's syndication endpoint returns 403/tombstone.
 * `parseXPostResponse` validates each source's JSON envelope so error payloads
 * fall through rather than reading as "no media". `extractXPostMedia` reads
 * any of those JSON shapes into `{ images, video }`, restricting media URLs
 * from third-party APIs to `https://*.twimg.com`.
 *
 * Kept pure (string/JSON in → data out) so the URL and extraction rules are
 * unit-tested without a network. The fetching/download orchestration lives in
 * `services/moodBoard/xPost.js`.
 */

import { ServerError } from './errorHandler.js';

// Explicit allow-list (mirrors pinterestFeed.js's registrable-domain check) so
// a lookalike host (x.com.evil.com, evil-x.com) can't slip past a loose
// "ends with x.com" test.
const X_DOMAINS = Object.freeze(['x.com', 'twitter.com']);

function isXHost(host) {
  const h = host.toLowerCase();
  return X_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

// Restrict media URLs supplied by third-party embed APIs (FxTwitter/VxTwitter)
// to X's own HTTPS media CDN so a compromised intermediary cannot steer the
// importer's media downloads to an arbitrary host.
function isTwimgUrl(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return false;
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  return h === 'twimg.com' || h.endsWith('.twimg.com');
}

const badUrl = (msg) => new ServerError(msg, { status: 400, code: 'INVALID_X_POST_URL' });

/**
 * Validate + normalize a pasted x.com/twitter.com post URL into
 * `{ statusId, canonicalUrl }`. `canonicalUrl` drops the username segment
 * (`https://x.com/i/status/<id>`, which X itself resolves) so the same post
 * shared under a different handle still dedupes to one board item. Throws a
 * 400 ServerError for a non-URL, non-http(s) scheme, non-X host, or a path
 * that isn't `/<user>/status/<id>` (or `/i/web/status/<id>`).
 */
export function parseXPostUrl(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw badUrl('An x.com post URL is required');
  }
  let u;
  try { u = new URL(input.trim()); } catch { throw badUrl('Not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw badUrl('URL must be http(s)');
  }
  if (!isXHost(u.hostname)) {
    throw badUrl('That doesn’t look like an x.com/twitter.com post URL');
  }
  const match = u.pathname.match(/^\/(?:i\/web|[^/]+)\/status\/(\d+)(?:\/|$)/);
  if (!match) {
    throw badUrl('Include the full post URL, e.g. x.com/user/status/1234567890');
  }
  const statusId = match[1];
  return { statusId, canonicalUrl: `https://x.com/i/status/${statusId}` };
}

/**
 * The syndication endpoint's access token is derived from the status id by a
 * fixed public formula (used by oEmbed-style embed widgets) — not a secret,
 * just an anti-abuse checksum. `Number(statusId)` loses precision for the
 * largest snowflake ids (>2^53), matching the same known limitation every
 * public consumer of this formula has; a resulting fetch failure surfaces as
 * the normal "could not fetch that post" error rather than a crash.
 */
export function syndicationToken(statusId) {
  return ((Number(statusId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

export function buildSyndicationUrl(statusId) {
  return `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(statusId)}&token=${syndicationToken(statusId)}&lang=en`;
}

export function buildFxTwitterUrl(statusId) {
  return `https://api.fxtwitter.com/i/status/${encodeURIComponent(statusId)}`;
}

export function buildVxTwitterUrl(statusId) {
  return `https://api.vxtwitter.com/i/status/${encodeURIComponent(statusId)}`;
}

/**
 * Ordered list of public unauthenticated post-metadata endpoints to try for a
 * status id: first-party Twitter syndication first, then public FxTwitter and
 * VxTwitter embed APIs when syndication refuses the request (e.g. 403).
 */
export function buildXPostLookupUrls(statusId) {
  return [
    { source: 'syndication', url: buildSyndicationUrl(statusId) },
    { source: 'fxtwitter', url: buildFxTwitterUrl(statusId) },
    { source: 'vxtwitter', url: buildVxTwitterUrl(statusId) },
  ];
}

/**
 * Parse and validate one lookup endpoint's raw text response. Distinguishes a
 * valid post payload (even one with no attached media) from an error envelope,
 * tombstone, HTML error page, or malformed JSON so the caller knows whether to
 * fall back to the next endpoint.
 *
 * @returns {{ ok: true, json: object } | { ok: false, unparseable?: boolean }}
 */
export function parseXPostResponse(raw, source = 'syndication') {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false };
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, unparseable: true };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, unparseable: true };
  if (source === 'fxtwitter') {
    const validCode = json.code === undefined || json.code === 200;
    const validTweet = Boolean(json.tweet && typeof json.tweet === 'object' && !Array.isArray(json.tweet));
    return validCode && validTweet ? { ok: true, json } : { ok: false };
  }
  if (source === 'vxtwitter') {
    const valid = !json.error && (Array.isArray(json.media_extended) || typeof json.tweetID === 'string');
    return valid ? { ok: true, json } : { ok: false };
  }
  if (json.error || Array.isArray(json.errors) || json.tombstone || /tombstone/i.test(json.__typename || '')) {
    return { ok: false };
  }
  return { ok: true, json };
}

// Pixel count from a CDN path like `/vid/avc1/720x1280/…mp4`, 0 when absent.
const variantPixels = (url) => {
  const m = String(url).match(/\/(\d{2,5})x(\d{2,5})\//);
  return m ? Number(m[1]) * Number(m[2]) : 0;
};

function pickBestMp4(candidates) {
  const valid = candidates.filter((v) => typeof v.url === 'string' && v.url);
  if (!valid.length) return null;
  const rank = (v) => [Number(v.bitrate) || 0, variantPixels(v.url)];
  return valid.reduce((a, b) => {
    const [ra, rb] = [rank(a), rank(b)];
    return rb[0] > ra[0] || (rb[0] === ra[0] && rb[1] > ra[1]) ? b : a;
  }).url;
}

// The syndication `video.variants` list carries no bitrate (and lists the
// smallest mp4 first); `mediaDetails[].video_info.variants` does. Rank every
// mp4 by bitrate, then by the resolution in its URL, so the sharpest wins.
function bestSyndicationMp4(json) {
  const candidates = [
    ...(Array.isArray(json.video?.variants) ? json.video.variants : [])
      .filter((v) => v?.type === 'video/mp4').map((v) => ({ url: v.src, bitrate: v.bitrate })),
    // Only the first video's encodings: `json.video` describes that one.
    ...((Array.isArray(json.mediaDetails) ? json.mediaDetails : []).find((m) => Array.isArray(m?.video_info?.variants))?.video_info.variants || [])
      .filter((v) => v?.content_type === 'video/mp4').map((v) => ({ url: v.url, bitrate: v.bitrate })),
  ];
  return pickBestMp4(candidates);
}

function extractFxTwitterMedia(tweet) {
  const media = tweet.media && typeof tweet.media === 'object' ? tweet.media : null;
  if (!media) return { images: [], video: null };
  const rawPhotos = Array.isArray(media.photos)
    ? media.photos
    : (Array.isArray(media.all) ? media.all.filter((m) => m?.type === 'photo') : []);
  const images = rawPhotos.map((p) => p?.url).filter(isTwimgUrl);

  const rawVideos = Array.isArray(media.videos)
    ? media.videos
    : (Array.isArray(media.all) ? media.all.filter((m) => m?.type === 'video' || m?.type === 'gif') : []);
  const firstVideo = rawVideos[0];
  if (!firstVideo || typeof firstVideo !== 'object') return { images, video: null };

  const candidates = [
    ...(Array.isArray(firstVideo.variants) ? firstVideo.variants : [])
      .filter((v) => v?.content_type === 'video/mp4' && isTwimgUrl(v.url))
      .map((v) => ({ url: v.url, bitrate: v.bitrate })),
    ...(Array.isArray(firstVideo.formats) ? firstVideo.formats : [])
      .filter((f) => f?.container === 'mp4' && isTwimgUrl(f.url))
      .map((f) => ({ url: f.url, bitrate: f.bitrate })),
  ];
  if (
    isTwimgUrl(firstVideo.url)
    && (firstVideo.format === 'video/mp4' || firstVideo.type === 'gif' || /\.mp4(?:$|\?)/i.test(firstVideo.url))
  ) {
    candidates.push({ url: firstVideo.url, bitrate: 0 });
  }
  const url = pickBestMp4(candidates);
  const poster = isTwimgUrl(firstVideo.thumbnail_url) ? firstVideo.thumbnail_url : null;
  return { images, video: url ? { url, poster } : null };
}

function extractVxTwitterMedia(entries) {
  const images = entries
    .filter((m) => m?.type === 'image')
    .map((m) => m?.url)
    .filter(isTwimgUrl);
  const firstVideo = entries.find((m) => (m?.type === 'video' || m?.type === 'gif') && isTwimgUrl(m?.url));
  const video = firstVideo
    ? { url: firstVideo.url, poster: isTwimgUrl(firstVideo.thumbnail_url) ? firstVideo.thumbnail_url : null }
    : null;
  return { images, video };
}

/**
 * Read a post payload (Twitter syndication, FxTwitter, or VxTwitter JSON) into
 * `{ images: string[], video: {url, poster}|null }`. `video.variants` may list
 * multiple encodings (mp4 + HLS/`application/x-mpegURL`); only mp4 is
 * downloadable via a plain fetch, so the sharpest mp4 (by bitrate, then URL
 * resolution) is picked. Returns `{ images: [], video: null }` for a
 * malformed/empty payload rather than throwing — the caller decides that's "no
 * media" (400), not a parse crash.
 */
export function extractXPostMedia(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { images: [], video: null };
  if (json.tweet && typeof json.tweet === 'object' && !Array.isArray(json.tweet)) {
    return extractFxTwitterMedia(json.tweet);
  }
  if (Array.isArray(json.media_extended)) {
    return extractVxTwitterMedia(json.media_extended);
  }
  const images = Array.isArray(json.photos)
    ? json.photos.map((p) => p?.url).filter((u) => typeof u === 'string' && u)
    : [];
  const url = bestSyndicationMp4(json);
  const poster = typeof json.video?.poster === 'string' ? json.video.poster
    : (Array.isArray(json.mediaDetails) ? json.mediaDetails.find((m) => m?.video_info)?.media_url_https : null) || null;
  return { images, video: url ? { url, poster } : null };
}
