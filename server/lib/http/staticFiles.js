/**
 * File serving for `static`, `res.sendFile` and `res.download`: path safety, dotfiles, conditional GET, Range and streaming.
 *
 * Ported from send 1.2.1 and serve-static 2.2.1 (MIT, see LICENSE.upstream).
 * This code serves `/data/*` with host privileges, so the path rules are kept
 * exactly as send applies them, in this order:
 *
 * 1. The URL path is percent-decoded once; a bad escape or a NUL byte is 400.
 * 2. Any `..` segment (either slash) is 403, checked after normalizing against
 *    `root` when there is one and on the raw path when there is not.
 * 3. A segment starting with `.` is a dotfile: `ignore` (default) is 404,
 *    `deny` is 403, `allow` serves it. With a root the rule covers the segments
 *    below the root; for a rootless `sendFile` it covers the whole absolute
 *    path, so a file under any dot directory is refused by default.
 *
 * After that: a directory 301s to the trailing-slash URL (or serves
 * `index.html`), validators are a weak `W/"<size hex>-<mtime hex>"` ETag and
 * Last-Modified, `If-Match`/`If-Unmodified-Since` failures are 412, fresh
 * requests 304, and a single satisfiable `bytes=` range is a 206 (several
 * ranges get the whole file, an unsatisfiable one 416).
 */

import { createReadStream, stat as fsStat } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { etagMatches, isFresh, parseHttpDate, parseRange, parseTokenList, statTag } from './conditional.js';
import { createHtmlDocument, escapeHtml } from './htmlDocument.js';
import { createHttpError, statusMessage } from './httpErrors.js';
import { contentType } from './mimeTypes.js';
import { onFinished } from './onFinished.js';
import { encodeUrl, parseOriginalUrl, parseUrl } from './requestUrl.js';

const BYTES_RANGE_REGEXP = /^ *bytes=/;
const MAX_MAXAGE = 60 * 60 * 24 * 365 * 1000;
const UP_PATH_REGEXP = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const MS_REGEXP = /^(-?(?:\d+)?\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$/i;
const MS_UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000, y: 31557600000 };

/** The `ms` package's string form (`'1y'`, `'2h'`, `'500'`): milliseconds, or undefined when unparseable. */
function parseDuration(str) {
  if (str.length > 100) return undefined;
  const match = MS_REGEXP.exec(str);
  if (!match) return undefined;
  const unit = (match[2] || 'ms').toLowerCase();
  const key = unit.startsWith('ms') || unit.startsWith('milli') || unit.startsWith('msec') ? 'ms' : unit[0];
  return Number.parseFloat(match[1]) * MS_UNITS[key];
}

function normalizeList(val, name) {
  const list = [].concat(val || []);
  for (const entry of list) {
    if (typeof entry !== 'string') throw new TypeError(`${name} must be array of strings or false`);
  }
  return list;
}

function readOptions(opts) {
  const dotfiles = opts.dotfiles !== undefined ? opts.dotfiles : 'ignore';
  if (dotfiles !== 'ignore' && dotfiles !== 'allow' && dotfiles !== 'deny') {
    throw new TypeError('dotfiles option must be "allow", "deny", or "ignore"');
  }
  const rawMaxAge = opts.maxAge || opts.maxage;
  const maxage = Number((typeof rawMaxAge === 'string' ? parseDuration(rawMaxAge) : rawMaxAge) ?? NaN);
  return {
    acceptRanges: opts.acceptRanges !== undefined ? Boolean(opts.acceptRanges) : true,
    cacheControl: opts.cacheControl !== undefined ? Boolean(opts.cacheControl) : true,
    etag: opts.etag !== undefined ? Boolean(opts.etag) : true,
    dotfiles,
    extensions: opts.extensions !== undefined ? normalizeList(opts.extensions, 'extensions option') : [],
    immutable: opts.immutable !== undefined ? Boolean(opts.immutable) : false,
    index: opts.index !== undefined ? normalizeList(opts.index, 'index option') : ['index.html'],
    lastModified: opts.lastModified !== undefined ? Boolean(opts.lastModified) : true,
    maxage: Number.isNaN(maxage) ? 0 : Math.min(Math.max(0, maxage), MAX_MAXAGE),
    root: opts.root ? resolve(opts.root) : null,
    start: opts.start,
    end: opts.end,
  };
}

const containsDotFile = (parts) => parts.some((part) => part.length > 1 && part[0] === '.');

const collapseLeadingSlashes = (str) => {
  let i = 0;
  while (i < str.length && str[i] === '/') i++;
  return i > 1 ? `/${str.slice(i)}` : str;
};

const contentRange = (size, range) => `bytes ${range ? `${range.start}-${range.end}` : '*'}/${size}`;

function decode(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return -1;
  }
}

function writeHtml(res, status, title, body, extraHeaders) {
  const doc = createHtmlDocument(title, body);
  res.statusCode = status;
  for (const [key, value] of Object.entries(extraHeaders || {})) res.setHeader(key, value);
  res.setHeader('Content-Type', 'text/html; charset=UTF-8');
  res.setHeader('Content-Length', Buffer.byteLength(doc));
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(doc);
}

/**
 * Serve the file at URL-encoded `path` (relative to `options.root` when given) on `res`.
 *
 * `hooks` mirror send's events: `onError(httpError)` (without it an HTML error page is written), `onDirectory(ctx)`
 * (without it, a 301 to the slash URL), `onFile(path, stat)`, `onHeaders(res, path, stat)` before validators are set,
 * `onStream(readStream)` and `onEnd()`. Throws a TypeError for invalid options before touching the response.
 */
export function sendFileStream(req, res, path, options = {}, hooks = {}) {
  const opts = readOptions(options);
  const hasTrailingSlash = () => path[path.length - 1] === '/';

  const error = (status, err) => {
    if (hooks.onError) {
      const httpError = !err ? createHttpError(status) : err instanceof Error ? createHttpError(status, err, { expose: false }) : createHttpError(status, err);
      hooks.onError(httpError);
      return;
    }
    for (const header of res.getHeaderNames()) res.removeHeader(header);
    writeHtml(res, status, 'Error', escapeHtml(statusMessage(status) || String(status)), err?.headers);
  };

  const ctx = { req, res, path, hasTrailingSlash, error };

  const onStatError = (err) => {
    if (err.code === 'ENAMETOOLONG' || err.code === 'ENOENT' || err.code === 'ENOTDIR') error(404, err);
    else error(500, err);
  };

  const redirect = (fsPath) => {
    if (hooks.onDirectory) {
      hooks.onDirectory(ctx, fsPath);
      return;
    }
    if (hasTrailingSlash()) {
      error(403);
      return;
    }
    const loc = encodeUrl(collapseLeadingSlashes(`${path}/`));
    writeHtml(res, 301, 'Redirecting', `Redirecting to ${escapeHtml(loc)}`, { Location: loc });
  };

  const stream = (fsPath, range) => {
    const readStream = createReadStream(fsPath, range);
    hooks.onStream?.(readStream);
    readStream.pipe(res);
    const cleanup = () => readStream.destroy();
    onFinished(res, cleanup);
    readStream.on('error', (err) => {
      cleanup();
      onStatError(err);
    });
    readStream.on('end', () => hooks.onEnd?.());
  };

  const isPreconditionFailure = () => {
    const match = req.headers['if-match'];
    if (match) {
      const etag = res.getHeader('ETag');
      return !etag || (match !== '*' && parseTokenList(match).every((m) => !etagMatches(m, etag)));
    }
    const unmodifiedSince = parseHttpDate(req.headers['if-unmodified-since']);
    if (!Number.isNaN(unmodifiedSince)) {
      const lastModified = parseHttpDate(res.getHeader('Last-Modified'));
      return Number.isNaN(lastModified) || lastModified > unmodifiedSince;
    }
    return false;
  };

  const isRangeFresh = () => {
    const ifRange = req.headers['if-range'];
    if (!ifRange) return true;
    if (ifRange.indexOf('"') !== -1) {
      const etag = res.getHeader('ETag');
      return Boolean(etag && ifRange.indexOf(etag) !== -1);
    }
    return parseHttpDate(res.getHeader('Last-Modified')) <= parseHttpDate(ifRange);
  };

  const setValidators = (fsPath, stat) => {
    hooks.onHeaders?.(res, fsPath, stat);
    if (opts.acceptRanges && !res.getHeader('Accept-Ranges')) res.setHeader('Accept-Ranges', 'bytes');
    if (opts.cacheControl && !res.getHeader('Cache-Control')) {
      res.setHeader('Cache-Control', `public, max-age=${Math.floor(opts.maxage / 1000)}${opts.immutable ? ', immutable' : ''}`);
    }
    if (opts.lastModified && !res.getHeader('Last-Modified')) res.setHeader('Last-Modified', stat.mtime.toUTCString());
    if (opts.etag && !res.getHeader('ETag')) res.setHeader('ETag', statTag(stat));
  };

  const send = (fsPath, stat) => {
    let len = stat.size;
    let offset = opts.start || 0;
    if (res.headersSent) {
      error(500, new Error("Can't set headers after they are sent."));
      return;
    }
    setValidators(fsPath, stat);
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', contentType(extname(fsPath)) || 'application/octet-stream');

    const conditional = req.headers['if-match'] || req.headers['if-unmodified-since'] || req.headers['if-none-match'] || req.headers['if-modified-since'];
    if (conditional) {
      if (isPreconditionFailure()) {
        error(412);
        return;
      }
      const cachable = (res.statusCode >= 200 && res.statusCode < 300) || res.statusCode === 304;
      if (cachable && isFresh(req.headers, { etag: res.getHeader('ETag'), 'last-modified': res.getHeader('Last-Modified') })) {
        for (const header of ['Content-Encoding', 'Content-Language', 'Content-Length', 'Content-Range', 'Content-Type']) res.removeHeader(header);
        res.statusCode = 304;
        res.end();
        return;
      }
    }

    len = Math.max(0, len - offset);
    if (opts.end !== undefined) {
      const bytes = opts.end - offset + 1;
      if (len > bytes) len = bytes;
    }

    const rangeHeader = req.headers.range;
    if (opts.acceptRanges && BYTES_RANGE_REGEXP.test(rangeHeader)) {
      let ranges = parseRange(len, rangeHeader, { combine: true });
      if (!isRangeFresh()) ranges = -2;
      if (ranges === -1) {
        res.setHeader('Content-Range', contentRange(len));
        error(416, { headers: { 'Content-Range': res.getHeader('Content-Range') } });
        return;
      }
      if (ranges !== -2 && ranges.length === 1) {
        res.statusCode = 206;
        res.setHeader('Content-Range', contentRange(len, ranges[0]));
        offset += ranges[0].start;
        len = ranges[0].end - ranges[0].start + 1;
      }
    }

    res.setHeader('Content-Length', len);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    stream(fsPath, { start: offset, end: Math.max(offset, offset + len - 1) });
  };

  const serveFile = (fsPath) => {
    let i = 0;
    const tryExtension = (err) => {
      if (opts.extensions.length <= i) {
        if (err) onStatError(err);
        else error(404);
        return;
      }
      const candidate = `${fsPath}.${opts.extensions[i++]}`;
      fsStat(candidate, (statErr, stat) => {
        if (statErr) return tryExtension(statErr);
        if (stat.isDirectory()) return tryExtension();
        hooks.onFile?.(candidate, stat);
        send(candidate, stat);
      });
    };
    fsStat(fsPath, (err, stat) => {
      const endsWithSep = fsPath[fsPath.length - 1] === sep;
      if (err && err.code === 'ENOENT' && !extname(fsPath) && !endsWithSep) return tryExtension(err);
      if (err) return onStatError(err);
      if (stat.isDirectory()) return redirect(fsPath);
      if (endsWithSep) return error(404);
      hooks.onFile?.(fsPath, stat);
      send(fsPath, stat);
    });
  };

  const serveIndex = (dirPath) => {
    let i = -1;
    const next = (err) => {
      if (++i >= opts.index.length) {
        if (err) onStatError(err);
        else error(404);
        return;
      }
      const candidate = join(dirPath, opts.index[i]);
      fsStat(candidate, (statErr, stat) => {
        if (statErr) return next(statErr);
        if (stat.isDirectory()) return next();
        hooks.onFile?.(candidate, stat);
        send(candidate, stat);
      });
    };
    next();
  };

  let fsPath = decode(path);
  if (fsPath === -1 || fsPath.indexOf('\0') !== -1) {
    error(400);
    return;
  }
  let parts;
  if (opts.root !== null) {
    if (fsPath) fsPath = normalize(`.${sep}${fsPath}`);
    if (UP_PATH_REGEXP.test(fsPath)) {
      error(403);
      return;
    }
    parts = fsPath.split(sep);
    fsPath = normalize(join(opts.root, fsPath));
  } else {
    if (UP_PATH_REGEXP.test(fsPath)) {
      error(403);
      return;
    }
    parts = normalize(fsPath).split(sep);
    fsPath = resolve(fsPath);
  }
  if (containsDotFile(parts)) {
    if (opts.dotfiles === 'deny') {
      error(403);
      return;
    }
    if (opts.dotfiles !== 'allow') {
      error(404);
      return;
    }
  }
  if (opts.index.length && hasTrailingSlash()) {
    serveIndex(fsPath);
    return;
  }
  serveFile(fsPath);
}

function redirectToDirectory(ctx) {
  if (ctx.hasTrailingSlash()) {
    ctx.error(404);
    return;
  }
  const original = parseOriginalUrl(ctx.req);
  const loc = encodeUrl(`${original.origin || ''}${collapseLeadingSlashes(`${original.pathname}/`)}${original.search || ''}`);
  writeHtml(ctx.res, 301, 'Redirecting', `Redirecting to ${escapeHtml(loc)}`, { Location: loc });
}

/**
 * serve-static: a middleware serving files under `root` for GET/HEAD. Missing files fall through to `next()` unless
 * `fallthrough: false`; options are send's plus `redirect` and `setHeaders(res, path, stat)`.
 */
export function serveStatic(root, options) {
  if (!root) throw new TypeError('root path required');
  if (typeof root !== 'string') throw new TypeError('root path must be a string');
  const opts = Object.create(options || null);
  const fallthrough = opts.fallthrough !== false;
  const redirect = opts.redirect !== false;
  const setHeaders = opts.setHeaders;
  if (setHeaders && typeof setHeaders !== 'function') throw new TypeError('option setHeaders must be function');
  opts.maxage = opts.maxage || opts.maxAge || 0;
  opts.root = resolve(root);
  const onDirectory = redirect ? redirectToDirectory : (ctx) => ctx.error(404);

  return function serveStaticMiddleware(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (fallthrough) return next();
      res.statusCode = 405;
      res.setHeader('Allow', 'GET, HEAD');
      res.setHeader('Content-Length', '0');
      res.end();
      return;
    }
    let forwardError = !fallthrough;
    const originalUrl = parseOriginalUrl(req);
    let path = parseUrl(req).pathname;
    if (path === '/' && originalUrl.pathname.slice(-1) !== '/') path = '';
    sendFileStream(req, res, path, opts, {
      onDirectory,
      onHeaders: setHeaders,
      onFile: fallthrough ? () => { forwardError = true; } : undefined,
      onError(err) {
        if (forwardError || !(err.statusCode < 500)) next(err);
        else next();
      },
    });
  };
}
