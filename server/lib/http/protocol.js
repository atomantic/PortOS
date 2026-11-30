/**
 * HTTP protocol helpers shared by the owned framework: errors, URL parsing, validators, media types, MIME lookup and dispositions.
 *
 * One module on purpose: every suite that builds an app reaches this file, and
 * the server import-growth guard (scripts/lib/importGrowth.js) prices each
 * module per suite, so the framework's leaf helpers live together instead of
 * as eight separate modules. Each section names the upstream package it ports
 * (all MIT, see LICENSE.upstream) and keeps that package's rules exactly.
 */

// The framework takes Node built-ins from process.getBuiltinModule, not ESM
// imports: express reached them through CommonJS require, which a suite's
// vi.mock('fs') / vi.mock('node:http') / vi.mock('crypto') never touched, and
// 119 suites mock fs. Loading them this way keeps a mock aimed at the code under
// test from swapping the filesystem, hashing or status table every request uses.
const { createHash } = process.getBuiltinModule('node:crypto');
const { readFileSync } = process.getBuiltinModule('node:fs');
const { STATUS_CODES } = process.getBuiltinModule('node:http');
const { extname } = process.getBuiltinModule('node:path');

// -----------------------------------------------------------------------------
// HTTP error objects in the http-errors shape: a named constructor per status, `status`/`statusCode`/`expose`, and extra fields.
//
// Ported from http-errors 2.0.1 (MIT, see LICENSE.upstream). PortOS's error
// middleware reads `status`, `code`, `constructor.name` and `message`, and the
// body parsers attach `type`, `limit` and friends, so the shape is kept field
// for field. Each status gets one shared prototype (`NotFoundError`,
// `PayloadTooLargeError`, ...) carrying `status`, `statusCode` and `expose`,
// exactly where http-errors puts them; `message` is an own enumerable field and
// `name` an own hidden one.
// -----------------------------------------------------------------------------

/** The reason phrase for a status code (`statuses` and Node agree on every registered code). */
export const statusMessage = (code) => STATUS_CODES[code];

const toIdentifier = (str) => str
  .split(' ')
  .map((token) => token.slice(0, 1).toUpperCase() + token.slice(1))
  .join('')
  .replace(/[^ _0-9a-z]/gi, '');

const toClassName = (name) => (name.slice(-5) === 'Error' ? name : `${name}Error`);

const prototypes = new Map();

// A named function only to carry the class name http-errors gives each status
// (`err.constructor.name` reaches PortOS's error context); it is never called.
function namedPrototype(status) {
  if (prototypes.has(status)) return prototypes.get(status);
  const message = STATUS_CODES[status];
  const codeClass = Math.floor(status / 100);
  let proto = null;
  if (message && (codeClass === 4 || codeClass === 5)) {
    const className = toClassName(toIdentifier(message));
    const ctor = { [className]: function () {} }[className];
    proto = Object.create(Error.prototype);
    Object.defineProperty(proto, 'constructor', { value: ctor, writable: true, configurable: true });
    proto.status = status;
    proto.statusCode = status;
    proto.expose = codeClass === 4;
    ctor.prototype = proto;
  }
  prototypes.set(status, { proto, className: proto?.constructor.name });
  return prototypes.get(status);
}

function namedError(status, msg) {
  const { proto, className } = namedPrototype(status);
  const text = msg != null ? msg : STATUS_CODES[status];
  const err = new Error(text);
  Error.captureStackTrace(err, createHttpError);
  Object.setPrototypeOf(err, proto);
  Object.defineProperty(err, 'message', { enumerable: true, configurable: true, value: text, writable: true });
  Object.defineProperty(err, 'name', { enumerable: false, configurable: true, value: className, writable: true });
  return err;
}

/**
 * `createError([status], [error], [message], [props])` with http-errors' argument rules: an existing Error keeps its
 * identity and gains `status`/`statusCode`/`expose`; otherwise a named error for the status (or its 4xx/5xx class) is made.
 */
export function createHttpError(...args) {
  let err;
  let msg;
  let status = 500;
  let props = {};
  args.forEach((arg, i) => {
    const type = typeof arg;
    if (type === 'object' && arg instanceof Error) {
      err = arg;
      status = err.status || err.statusCode || status;
    } else if (type === 'number' && i === 0) {
      status = arg;
    } else if (type === 'string') {
      msg = arg;
    } else if (type === 'object') {
      props = arg;
    } else {
      throw new TypeError(`argument #${i + 1} unsupported type ${type}`);
    }
  });

  if (typeof status !== 'number' || (!STATUS_CODES[status] && (status < 400 || status >= 600))) {
    status = 500;
  }

  const exact = namedPrototype(status).proto;
  const classStatus = Number(`${String(status).charAt(0)}00`);
  const fallbackStatus = exact ? status : (namedPrototype(classStatus).proto ? classStatus : null);
  if (!err) {
    err = fallbackStatus === null ? new Error(msg || STATUS_CODES[status]) : namedError(fallbackStatus, msg);
    if (fallbackStatus === null) Error.captureStackTrace(err, createHttpError);
  }
  const proto = fallbackStatus === null ? null : namedPrototype(fallbackStatus).proto;
  if (!proto || !Object.prototype.isPrototypeOf.call(proto, err) || err.status !== status) {
    err.expose = status < 500;
    err.status = status;
    err.statusCode = status;
  }
  for (const key in props) {
    if (key !== 'status' && key !== 'statusCode') err[key] = props[key];
  }
  return err;
}

// -----------------------------------------------------------------------------
// HTML escaping and the minimal error/redirect page the HTTP framework sends (finalhandler, static redirects).
//
// Ported from escape-html 1.0.3 and the `createHtmlDocument` shared by
// finalhandler 2.1.1, send 1.2.1 and serve-static 2.2.1 (MIT, see
// LICENSE.upstream).
// -----------------------------------------------------------------------------

const HTML_ESCAPES = { '"': '&quot;', '&': '&amp;', "'": '&#39;', '<': '&lt;', '>': '&gt;' };

/** Escape `"`, `&`, `'`, `<` and `>` for HTML text and attribute values. */
export const escapeHtml = (value) => `${value}`.replace(/["&'<>]/g, (ch) => HTML_ESCAPES[ch]);

/** The `<!DOCTYPE html>` page with a `<pre>` body; `body` must already be escaped. */
export const createHtmlDocument = (title, body) => '<!DOCTYPE html>\n'
  + '<html lang="en">\n'
  + '<head>\n'
  + '<meta charset="utf-8">\n'
  + `<title>${title}</title>\n`
  + '</head>\n'
  + '<body>\n'
  + `<pre>${body}</pre>\n`
  + '</body>\n'
  + '</html>\n';

// -----------------------------------------------------------------------------
// Run a callback once an HTTP request or response is finished (ended, or its socket errored or closed).
//
// Ported from on-finished 2.4.1 (MIT, see LICENSE.upstream). The body parsers
// use it to skip a body that was already read and to drain one before answering
// an error, and file serving uses it to stop a read stream when the client goes
// away. Listeners share one hook per message, and every callback runs at most
// once, with the error that finished the message (if any).
// -----------------------------------------------------------------------------

const HOOK = Symbol('portos.http.onFinished');

/** True once the message is done; undefined for objects that are neither a request nor a response. */
export function isFinished(msg) {
  const socket = msg.socket;
  if (typeof msg.finished === 'boolean') return Boolean(msg.finished || (socket && !socket.writable));
  if (typeof msg.complete === 'boolean') {
    return Boolean(msg.upgrade || !socket || !socket.readable || (msg.complete && !msg.readable));
  }
  return undefined;
}

// First of `msg` end/finish or `socket` error/close wins; every listener is
// then removed.
function attachFinishedListener(msg, callback) {
  const listeners = [];
  let finished = false;
  const onFinish = (error) => {
    if (finished) return;
    finished = true;
    for (const [target, event, fn] of listeners) target.removeListener(event, fn);
    callback(error);
  };
  const listen = (target, events) => {
    for (const event of events) {
      const fn = (arg) => onFinish(event === 'error' ? arg : undefined);
      target.on(event, fn);
      listeners.push([target, event, fn]);
    }
  };
  listen(msg, ['end', 'finish']);
  const onSocket = (socket) => {
    msg.removeListener('socket', onSocket);
    if (!finished) listen(socket, ['error', 'close']);
  };
  if (msg.socket) {
    onSocket(msg.socket);
    return;
  }
  msg.on('socket', onSocket);
}

/** Call `listener(err, msg)` once `msg` is finished: on the next tick of the event loop when it already is. */
export function onFinished(msg, listener) {
  if (isFinished(msg) !== false) {
    setImmediate(listener, null, msg);
    return msg;
  }
  let hook = msg[HOOK];
  if (!hook) {
    const queue = [];
    hook = { queue };
    msg[HOOK] = hook;
    attachFinishedListener(msg, (err) => {
      msg[HOOK] = null;
      for (const fn of queue.splice(0)) fn(err, msg);
    });
  }
  hook.queue.push(listener);
  return msg;
}

// -----------------------------------------------------------------------------
// Request-target parsing (pathname, search, query) and Location-header URL encoding for the HTTP framework.
//
// Ported from parseurl 1.3.3 and encodeurl 2.0.0 (MIT, see LICENSE.upstream).
// parseurl's fast path is kept exactly; its fallback was Node's deprecated
// `url.parse()`, so the parts of that algorithm a request target can reach are
// reimplemented here: surrounding whitespace trimmed, backslashes before the
// query turned into slashes, absolute-form (`http://host/path`) reduced to its
// path, unsafe characters percent-escaped, and the fragment dropped.
// -----------------------------------------------------------------------------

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

// -----------------------------------------------------------------------------
// HTTP validators for the framework: ETag generation, request freshness, Range header parsing and HTTP-date parsing.
//
// Ported from etag 1.8.1, fresh 2.0.0 and range-parser 1.2.1 (MIT, see
// LICENSE.upstream). The ETag formats are kept byte for byte so validators that
// browsers and peers cached before the switch from Express still produce 304s:
// a body tag is `"<length hex>-<sha1 base64, 27 chars>"`, a file tag
// `W/"<size hex>-<mtime ms hex>"`.
// -----------------------------------------------------------------------------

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

// -----------------------------------------------------------------------------
// Extension to Content-Type lookup and default charsets for the HTTP framework, from a mime-db snapshot.
//
// `mimeTypes.json` was generated once from mime-types 3.0.2 over mime-db
// 1.54.0 (both MIT, see LICENSE.upstream) while Express still shipped them:
// `extensions` is `mime.types` (the extension each type wins after mime-types'
// source scoring) and `charsets` every mime-db type with an explicit charset.
// `parity.test.js` digests every extension and type through these functions
// against what mime-types answered. The lookups use own properties only, so an
// extension such as `constructor` is unknown instead of resolving to
// `Object.prototype` (which made mime-types throw).
// -----------------------------------------------------------------------------

// Read as data rather than imported as a JSON module: it is a lookup table, not
// code, and keeping it out of the module graph keeps every suite that reaches
// the framework one module lighter (scripts/lib/importGrowth.js).
const table = JSON.parse(readFileSync(new URL('./mimeTypes.json', import.meta.url), 'utf8'));

/** Extension (lower case, no dot) to Content-Type. */
export const EXTENSION_TYPES = Object.freeze(Object.assign(Object.create(null), table.extensions));

/** Content-Type to its mime-db charset, for the types that declare one. */
export const TYPE_CHARSETS = Object.freeze(Object.assign(Object.create(null), table.charsets));

const EXTRACT_TYPE_REGEXP = /^\s*([^;\s]*)(?:;|\s|$)/;
const TEXT_TYPE_REGEXP = /^text\//i;

/** The default charset for a Content-Type (`UTF-8` for any `text/*`), or false. */
export function charset(type) {
  if (!type || typeof type !== 'string') return false;
  const match = EXTRACT_TYPE_REGEXP.exec(type);
  const known = match && TYPE_CHARSETS[match[1].toLowerCase()];
  if (known) return known;
  if (match && TEXT_TYPE_REGEXP.test(match[1])) return 'UTF-8';
  return false;
}

/** The Content-Type for a file name, path or bare extension, or false when unknown. */
export function lookup(path) {
  if (!path || typeof path !== 'string') return false;
  const extension = extname(`x.${path}`).toLowerCase().slice(1);
  if (!extension) return false;
  return EXTENSION_TYPES[extension] || false;
}

/** A full Content-Type for a type or extension, with the default charset added when none is present; false when unknown. */
export function contentType(str) {
  if (!str || typeof str !== 'string') return false;
  let mime = str.indexOf('/') === -1 ? lookup(str) : str;
  if (!mime) return false;
  if (mime.indexOf('charset') === -1) {
    const cs = charset(mime);
    if (cs) mime += `; charset=${cs.toLowerCase()}`;
  }
  return mime;
}

// -----------------------------------------------------------------------------
// Media-type helpers for the HTTP framework: Content-Type parse/format, charset rewriting, type-is matching and Accept negotiation.
//
// Ported from content-type 2.1.0, media-typer 1.1.0, type-is 2.1.0 and
// negotiator 1.0.0 (MIT, see LICENSE.upstream). Only the behaviours PortOS
// reaches are here: body-parser's `type` option, `res.send`'s charset rewrite,
// and `res.redirect`'s text/html choice.
// -----------------------------------------------------------------------------

const TEXT_REGEXP = /^[\u0009 -~\u0080-\u00FF]*$/;
const TOKEN_REGEXP = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const QUOTE_REGEXP = /[\\"]/g;
const TYPE_REGEXP = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MEDIA_TYPE_REGEXP = /^ *([A-Za-z0-9][A-Za-z0-9!#$&^_-]{0,126})\/([A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}) *$/;

const SP = 32;
const HTAB = 9;
const SEMI = 59;
const EQ = 61;
const DQUOTE = 34;
const BSLASH = 92;

function skipOWS(header, index, len) {
  while (index < len) {
    const char = header.charCodeAt(index);
    if (char !== SP && char !== HTAB) break;
    index++;
  }
  return index;
}

function trailingOWS(header, start, end) {
  while (end > start) {
    const char = header.charCodeAt(end - 1);
    if (char !== SP && char !== HTAB) break;
    end--;
  }
  return end;
}

function skipValue(str, index, len) {
  while (index < len && str.charCodeAt(index) !== SEMI) index++;
  return index;
}

/** Parse a Content-Type header leniently into `{ type, parameters }` (lower-cased type and keys, first value wins). */
export function parseContentType(header, { parameters: withParameters = true } = {}) {
  const len = header.length;
  let index = skipOWS(header, 0, len);
  const valueStart = index;
  index = skipValue(header, index, len);
  const type = header.slice(valueStart, trailingOWS(header, valueStart, index)).toLowerCase();
  const parameters = Object.create(null);
  if (!withParameters) return { type, parameters };
  parameter: while (index < len) {
    index = skipOWS(header, index + 1, len);
    const keyStart = index;
    while (index < len) {
      const code = header.charCodeAt(index);
      if (code === SEMI) continue parameter;
      if (code === EQ) {
        const key = header.slice(keyStart, trailingOWS(header, keyStart, index)).toLowerCase();
        index = skipOWS(header, index + 1, len);
        if (index < len && header.charCodeAt(index) === DQUOTE) {
          index++;
          let value = '';
          while (index < len) {
            const ch = header.charCodeAt(index++);
            if (ch === DQUOTE) {
              index = skipValue(header, index, len);
              if (parameters[key] === undefined) parameters[key] = value;
              break;
            }
            if (ch === BSLASH && index < len) {
              value += header[index++];
              continue;
            }
            value += String.fromCharCode(ch);
          }
          continue parameter;
        }
        const start = index;
        index = skipValue(header, index, len);
        if (parameters[key] === undefined) parameters[key] = header.slice(start, trailingOWS(header, start, index));
        continue parameter;
      }
      index++;
    }
  }
  return { type, parameters };
}

function qstring(str) {
  if (TOKEN_REGEXP.test(str)) return str;
  if (TEXT_REGEXP.test(str)) return `"${str.replace(QUOTE_REGEXP, '\\$&')}"`;
  throw new TypeError(`Invalid parameter value: ${str}`);
}

/** Format `{ type, parameters }` back into a header value; throws on an invalid type or parameter, as content-type does. */
function formatContentType({ type, parameters }) {
  if (!type || !TYPE_REGEXP.test(type)) throw new TypeError(`Invalid type: ${type}`);
  let result = type;
  for (const param of Object.keys(parameters || {})) {
    if (!TOKEN_REGEXP.test(param)) throw new TypeError(`Invalid parameter name: ${param}`);
    result += `; ${param}=${qstring(parameters[param])}`;
  }
  return result;
}

/** Express's `setCharset`: replace (or add) the `charset` parameter. */
export function setCharset(type, charset) {
  if (!type || !charset) return type;
  const parsed = parseContentType(type);
  parsed.parameters.charset = charset;
  return formatContentType(parsed);
}

function normalizeType(value) {
  if (!value) return null;
  const { type } = parseContentType(value, { parameters: false });
  return MEDIA_TYPE_REGEXP.test(type.toLowerCase()) ? type : null;
}

function normalizeExpected(type) {
  if (typeof type !== 'string') return false;
  if (type === 'urlencoded') return 'application/x-www-form-urlencoded';
  if (type === 'multipart') return 'multipart/*';
  if (type[0] === '+') return `*/*${type}`;
  return type.indexOf('/') === -1 ? lookup(type) : type;
}

function mimeMatch(expected, actual) {
  if (expected === false) return false;
  const actualParts = actual.split('/');
  const expectedParts = expected.split('/');
  if (actualParts.length !== 2 || expectedParts.length !== 2) return false;
  if (expectedParts[0] !== '*' && expectedParts[0] !== actualParts[0]) return false;
  if (expectedParts[1].slice(0, 2) === '*+') {
    return expectedParts[1].length <= actualParts[1].length + 1
      && expectedParts[1].slice(1) === actualParts[1].slice(1 - expectedParts[1].length);
  }
  return expectedParts[1] === '*' || expectedParts[1] === actualParts[1];
}

/** Whether a request carries a body: a Transfer-Encoding header or a numeric Content-Length. */
// type-is uses the global isNaN, so an empty Content-Length still counts as a body.
export const hasBody = (req) => req.headers['transfer-encoding'] !== undefined || !Number.isNaN(Number(req.headers['content-length']));

/** type-is: does the request Content-Type match one of `types` (exact, `*` wildcard, `+suffix`, or an extension)? */
export function typeIs(req, types) {
  const actual = normalizeType(req.headers['content-type']);
  if (!actual) return false;
  const list = Array.isArray(types) ? types : [types];
  for (const type of list) {
    if (mimeMatch(normalizeExpected(type), actual)) return true;
  }
  return false;
}

// --- Accept negotiation (negotiator's preferredMediaTypes, provided-list form) ---

const SIMPLE_MEDIA_TYPE_REGEXP = /^\s*([^\s/;]+)\/([^;\s]+)\s*(?:;(.*))?$/;

const quoteCount = (str) => str.split('"').length - 1;

function splitQuoted(str, delimiter) {
  const parts = str.split(delimiter);
  let j = 0;
  for (let i = 1; i < parts.length; i++) {
    if (quoteCount(parts[j]) % 2 === 0) parts[++j] = parts[i];
    else parts[j] += delimiter + parts[i];
  }
  parts.length = j + 1;
  return parts;
}

function parseMediaRange(str, i) {
  const match = SIMPLE_MEDIA_TYPE_REGEXP.exec(str);
  if (!match) return null;
  const params = Object.create(null);
  let q = 1;
  if (match[3]) {
    for (const raw of splitQuoted(match[3], ';').map((p) => p.trim())) {
      const eq = raw.indexOf('=');
      const key = (eq === -1 ? raw : raw.slice(0, eq)).toLowerCase();
      const val = eq === -1 ? undefined : raw.slice(eq + 1);
      const value = val && val[0] === '"' && val[val.length - 1] === '"' ? val.slice(1, -1) : val;
      if (key === 'q') {
        q = Number.parseFloat(value);
        break;
      }
      params[key] = value;
    }
  }
  return { type: match[1], subtype: match[2], params, q, i };
}

function specify(type, spec, index) {
  const p = parseMediaRange(type);
  if (!p) return null;
  let s = 0;
  if (spec.type.toLowerCase() === p.type.toLowerCase()) s |= 4;
  else if (spec.type !== '*') return null;
  if (spec.subtype.toLowerCase() === p.subtype.toLowerCase()) s |= 2;
  else if (spec.subtype !== '*') return null;
  const keys = Object.keys(spec.params);
  if (keys.length > 0) {
    const all = keys.every((k) => spec.params[k] === '*' || (spec.params[k] || '').toLowerCase() === (p.params[k] || '').toLowerCase());
    if (!all) return null;
    s |= 1;
  }
  return { i: index, o: spec.i, q: spec.q, s };
}

/**
 * Express's `req.accepts(types)` for extension names such as `['text', 'html']`: the best acceptable entry, the first
 * entry when there is no Accept header, or false.
 */
export function acceptsType(req, types) {
  if (!req.headers.accept) return types[0];
  const mimes = types.map((t) => (t.indexOf('/') === -1 ? lookup(t) : t));
  const accepted = splitQuoted(req.headers.accept, ',')
    .map((entry, i) => parseMediaRange(entry.trim(), i))
    .filter(Boolean);
  const priorities = mimes.map((type, index) => {
    let priority = { o: -1, q: 0, s: 0 };
    if (!type) return priority;
    for (const spec of accepted) {
      const candidate = specify(type, spec, index);
      if (candidate && (priority.s - candidate.s || priority.q - candidate.q || priority.o - candidate.o) < 0) priority = candidate;
    }
    return priority;
  });
  const best = priorities
    .filter((p) => p.q > 0)
    .sort((a, b) => (b.q - a.q) || (b.s - a.s) || (a.o - b.o) || (a.i - b.i) || 0)[0];
  return best ? types[priorities.indexOf(best)] : false;
}

// -----------------------------------------------------------------------------
// Build a Content-Disposition header (`attachment; filename=...`) with an RFC 8187 `filename*` for non-ASCII names.
//
// Ported from content-disposition 2.0.1 `create()` (MIT, see
// LICENSE.upstream). A printable-ASCII name is sent as a token or quoted
// string; any other name gets a `filename` fallback with each non-ASCII code
// unit replaced by `?`, plus `filename*=UTF-8''<percent-encoded>`. A name that
// looks percent-encoded (`%41`) also gets the extended form, so a client never
// decodes it by mistake.
// -----------------------------------------------------------------------------

const ENCODE_URL_ATTR_CHAR_REGEXP = /[\x00-\x20"'()*,/:;<=>?@[\\\]{}\x7f]/g;
const NON_ASCII_REGEXP = /[^\x20-\x7e]/g;
const DISPOSITION_QUOTE_REGEXP = /[\\"]/g;
const INVALID_FILENAME_REGEXP = /%[0-9A-Fa-f]{2}/;
const DISPOSITION_TEXT_REGEXP = /^[\x20-\x7e\x80-\xff]*$/;
const ASCII_TEXT_REGEXP = /^[\x20-\x7e]*$/;
const DISPOSITION_TOKEN_REGEXP = /^[!#$%&'*+.0-9A-Z^_`a-z|~-]+$/;

const pencode = (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`;
const encodeExtended = (str) => `UTF-8''${encodeURIComponent(str).replace(ENCODE_URL_ATTR_CHAR_REGEXP, pencode)}`;
const dispositionQuote = (str) => `"${str.replace(DISPOSITION_QUOTE_REGEXP, '\\$&')}"`;

function createParameters(filename, fallback = true) {
  if (filename === undefined) return undefined;
  if (typeof fallback === 'string') {
    if (!ASCII_TEXT_REGEXP.test(fallback)) throw new TypeError(`Fallback must be valid US-ASCII: ${fallback}`);
    if (fallback === filename) return { filename };
    return { filename: fallback, 'filename*': encodeExtended(filename) };
  }
  if (ASCII_TEXT_REGEXP.test(filename) && !INVALID_FILENAME_REGEXP.test(filename)) return { filename };
  if (fallback === false) return { 'filename*': encodeExtended(filename) };
  return { filename: filename.replace(NON_ASCII_REGEXP, '?'), 'filename*': encodeExtended(filename) };
}

/** `attachment` (or `options.type`) with the filename parameters; throws on an invalid type or a non-text value. */
export function createContentDisposition(filename, options) {
  const type = options?.type || 'attachment';
  if (!type || !DISPOSITION_TOKEN_REGEXP.test(type)) throw new TypeError(`Invalid type: ${type}`);
  let result = type;
  const parameters = createParameters(filename, options?.fallback);
  for (const param of Object.keys(parameters || {})) {
    const value = parameters[param];
    if (!DISPOSITION_TOKEN_REGEXP.test(param)) throw new TypeError(`Invalid parameter name: ${param}`);
    if (DISPOSITION_TOKEN_REGEXP.test(value)) result += `; ${param}=${value}`;
    else if (DISPOSITION_TEXT_REGEXP.test(value)) result += `; ${param}=${dispositionQuote(value)}`;
    else throw new TypeError(`Invalid parameter value: ${value}`);
  }
  return result;
}
