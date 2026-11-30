/**
 * HTTP validators for the framework: ETag generation, request freshness, Range header parsing and HTTP-date parsing.
 *
 * Ported from etag 1.8.1, fresh 2.0.0 and range-parser 1.2.1 (MIT, see
 * LICENSE.upstream). The ETag formats are kept byte for byte so validators that
 * browsers and peers cached before the switch from Express still produce 304s:
 * a body tag is `"<length hex>-<sha1 base64, 27 chars>"`, a file tag
 * `W/"<size hex>-<mtime ms hex>"`.
 */

import { createHash } from 'node:crypto';

const EMPTY_ENTITY_TAG = '"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"';

/** Tag for a response body (Buffer or string), weak unless `{ weak: false }`. */
export function entityTag(entity, { weak = true } = {}) {
  let tag = EMPTY_ENTITY_TAG;
  if (entity.length !== 0) {
    const hash = createHash('sha1').update(entity, 'utf8').digest('base64').substring(0, 27);
    const len = typeof entity === 'string' ? Buffer.byteLength(entity, 'utf8') : entity.length;
    tag = `"${len.toString(16)}-${hash}"`;
  }
  return weak ? `W/${tag}` : tag;
}

/** Weak tag for a file from its `fs.Stats` (size and mtime). */
export const statTag = (stat) => `W/"${stat.size.toString(16)}-${stat.mtime.getTime().toString(16)}"`;

/** `Date.parse` that yields NaN (not a throw) for a missing header. */
export function parseHttpDate(date) {
  const timestamp = date && Date.parse(date);
  return typeof timestamp === 'number' ? timestamp : NaN;
}

/** Split a comma-separated header (If-Match, If-None-Match) into tokens, skipping blanks. */
export function parseTokenList(str) {
  let end = 0;
  const list = [];
  let start = 0;
  for (let i = 0, len = str.length; i < len; i++) {
    switch (str.charCodeAt(i)) {
      case 0x20:
        if (start === end) start = end = i + 1;
        break;
      case 0x2c:
        if (start !== end) list.push(str.substring(start, end));
        start = end = i + 1;
        break;
      default:
        end = i + 1;
        break;
    }
  }
  if (start !== end) list.push(str.substring(start, end));
  return list;
}

/** An If-Match/If-None-Match entry equals `etag` when either side may carry the weak `W/` prefix. */
export const etagMatches = (match, etag) => match === etag || match === `W/${etag}` || `W/${match}` === etag;

const CACHE_CONTROL_NO_CACHE_REGEXP = /(?:^|,)\s*?no-cache\s*?(?:,|$)/;

/** The `fresh` package: does a conditional GET's validator still match the response's ETag / Last-Modified? */
export function isFresh(reqHeaders, resHeaders) {
  const modifiedSince = reqHeaders['if-modified-since'];
  const noneMatch = reqHeaders['if-none-match'];
  if (!modifiedSince && !noneMatch) return false;
  const cacheControl = reqHeaders['cache-control'];
  if (cacheControl && CACHE_CONTROL_NO_CACHE_REGEXP.test(cacheControl)) return false;
  if (noneMatch) {
    if (noneMatch === '*') return true;
    const etag = resHeaders.etag;
    if (!etag) return false;
    return parseTokenList(noneMatch).some((match) => etagMatches(match, etag));
  }
  const lastModified = resHeaders['last-modified'];
  return Boolean(lastModified) && parseHttpDate(lastModified) <= parseHttpDate(modifiedSince);
}

function combineRanges(ranges) {
  const ordered = ranges.map((range, index) => ({ start: range.start, end: range.end, index })).sort((a, b) => a.start - b.start);
  let j = 0;
  for (let i = 1; i < ordered.length; i++) {
    const range = ordered[i];
    const current = ordered[j];
    if (range.start > current.end + 1) {
      ordered[++j] = range;
    } else if (range.end > current.end) {
      current.end = range.end;
      current.index = Math.min(current.index, range.index);
    }
  }
  ordered.length = j + 1;
  const combined = ordered.sort((a, b) => a.index - b.index).map(({ start, end }) => ({ start, end }));
  combined.type = ranges.type;
  return combined;
}

/**
 * range-parser: an array of `{ start, end }` with a `type` property, `-1` when no range is satisfiable, `-2` when the
 * header is malformed (no `=`).
 */
export function parseRange(size, str, options) {
  if (typeof str !== 'string') throw new TypeError('argument str must be a string');
  const index = str.indexOf('=');
  if (index === -1) return -2;
  const ranges = [];
  ranges.type = str.slice(0, index);
  for (const part of str.slice(index + 1).split(',')) {
    const range = part.split('-');
    let start = Number.parseInt(range[0], 10);
    let end = Number.parseInt(range[1], 10);
    if (Number.isNaN(start)) {
      start = size - end;
      end = size - 1;
    } else if (Number.isNaN(end)) {
      end = size - 1;
    }
    if (end > size - 1) end = size - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start < 0) continue;
    ranges.push({ start, end });
  }
  if (ranges.length < 1) return -1;
  return options?.combine ? combineRanges(ranges) : ranges;
}
