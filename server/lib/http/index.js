/**
 * PortOS's owned HTTP framework: an Express-5-shaped `createApp()` with `json`, `raw`, `static` and `Router`, no third-party code.
 *
 * Call sites import this module where they imported `express`: the default
 * export is callable like `express()` and carries `.json`, `.raw`, `.static`
 * and `.Router`, and the same names are exported individually. This file holds
 * the request and response prototypes and the application (express 5.3.0's
 * `lib/request.js`, `lib/response.js`, `lib/application.js` and finalhandler
 * 2.1.1, MIT, see LICENSE.upstream); `router.js`, `bodyParsers.js`,
 * `staticFiles.js` and `protocol.js` hold the rest. `parity.test.js` holds the
 * behaviour to express 5.3.0's recorded answers; `http.test.js` pins the
 * deliberate differences (no `X-Powered-By`, 415 for UTF-32/UTF-7 JSON, no
 * urlencoded parser) and what a socket test cannot reach.
 */

import { json, raw } from './bodyParsers.js';
import {
  acceptsType, contentType, createContentDisposition, createHtmlDocument, encodeUrl, entityTag, escapeHtml, isFinished,
  isFresh, onFinished, parseOriginalUrl, parseRange, parseUrl, setCharset, statusMessage,
} from './protocol.js';
import { HTTP_METHODS, Router } from './router.js';
import { sendFileStream, serveStatic } from './staticFiles.js';

// Node built-ins come from process.getBuiltinModule (see protocol.js).
const { EventEmitter } = process.getBuiltinModule('node:events');
const { createServer, IncomingMessage, ServerResponse } = process.getBuiltinModule('node:http');
const { basename, extname, isAbsolute, resolve } = process.getBuiltinModule('node:path');
const querystring = process.getBuiltinModule('node:querystring');

// -----------------------------------------------------------------------------
// The request prototype every incoming request gets: `get`, `query`, `path`, `ip`, `secure`, `protocol`, `fresh`, `range` and friends.
//
// Ported from express 5.3.0 `lib/request.js` (MIT, see LICENSE.upstream).
// `req.query` is re-parsed on every read with `node:querystring` (a
// null-prototype object), as Express's default "simple" query parser does.
// `ip`, `protocol` and `hostname` honour the app's `trust proxy fn`; PortOS
// leaves it at its default (`false`), so they describe the socket and the Host
// header and ignore `X-Forwarded-*`.
// -----------------------------------------------------------------------------

/** The X-Forwarded-For chain nearest-first after the socket address, cut at the first untrusted hop (proxy-addr's `alladdrs`). */
function forwardedAddresses(req, trust) {
  const header = req.headers['x-forwarded-for'] || '';
  const proxyAddrs = [];
  let end = header.length;
  let start = header.length;
  for (let i = header.length - 1; i >= 0; i--) {
    switch (header.charCodeAt(i)) {
      case 0x20:
        if (start === end) start = end = i;
        break;
      case 0x2c:
        if (start !== end) proxyAddrs.push(header.substring(start, end));
        start = end = i;
        break;
      default:
        start = i;
        break;
    }
  }
  if (start !== end) proxyAddrs.push(header.substring(start, end));
  const addrs = [req.socket ? req.socket.remoteAddress : req.connection?.remoteAddress, ...proxyAddrs];
  for (let i = 0; i < addrs.length - 1; i++) {
    if (!trust(addrs[i], i)) {
      addrs.length = i + 1;
      break;
    }
  }
  return addrs;
}

const requestProto = Object.create(IncomingMessage.prototype);

const defineGetter = (name, getter) => Object.defineProperty(requestProto, name, { configurable: true, enumerable: true, get: getter });

requestProto.get = function header(name) {
  if (!name) throw new TypeError('name argument is required to req.get');
  if (typeof name !== 'string') throw new TypeError('name must be a string to req.get');
  const lc = name.toLowerCase();
  if (lc === 'referer' || lc === 'referrer') return this.headers.referrer || this.headers.referer;
  return this.headers[lc];
};
requestProto.header = requestProto.get;

/** Parse the Range header against `size` (range-parser rules); undefined without a Range header. */
requestProto.range = function range(size, options) {
  const value = this.get('Range');
  if (!value) return undefined;
  return parseRange(size, value, options);
};

defineGetter('query', function query() {
  const queryparse = this.app.get('query parser fn');
  if (!queryparse) return Object.create(null);
  return queryparse(parseUrl(this).query);
});

defineGetter('protocol', function protocol() {
  const proto = this.socket.encrypted ? 'https' : 'http';
  const trust = this.app.get('trust proxy fn');
  if (!trust(this.socket.remoteAddress, 0)) return proto;
  const header = this.get('X-Forwarded-Proto') || proto;
  const index = header.indexOf(',');
  return index !== -1 ? header.substring(0, index).trim() : header.trim();
});

defineGetter('secure', function secure() {
  return this.protocol === 'https';
});

defineGetter('ip', function ip() {
  const addrs = forwardedAddresses(this, this.app.get('trust proxy fn'));
  return addrs[addrs.length - 1];
});

defineGetter('ips', function ips() {
  const addrs = forwardedAddresses(this, this.app.get('trust proxy fn'));
  addrs.reverse().pop();
  return addrs;
});

defineGetter('path', function path() {
  return parseUrl(this).pathname;
});

defineGetter('host', function host() {
  const trust = this.app.get('trust proxy fn');
  let val = this.get('X-Forwarded-Host');
  if (!val || !trust(this.socket.remoteAddress, 0)) val = this.get('Host');
  else if (val.indexOf(',') !== -1) val = val.substring(0, val.indexOf(',')).trimEnd();
  return val || undefined;
});

defineGetter('hostname', function hostname() {
  const host = this.host;
  if (!host) return undefined;
  const offset = host[0] === '[' ? host.indexOf(']') + 1 : 0;
  const index = host.indexOf(':', offset);
  return index !== -1 ? host.substring(0, index) : host;
});

defineGetter('fresh', function fresh() {
  const method = this.method;
  const res = this.res;
  const status = res.statusCode;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'QUERY') return false;
  if ((status >= 200 && status < 300) || status === 304) {
    return isFresh(this.headers, { etag: res.get('ETag'), 'last-modified': res.get('Last-Modified') });
  }
  return false;
});

defineGetter('stale', function stale() {
  return !this.fresh;
});

defineGetter('xhr', function xhr() {
  return (this.get('X-Requested-With') || '').toLowerCase() === 'xmlhttprequest';
});

// -----------------------------------------------------------------------------
// The response prototype: `status`, `set`, `type`, `send`, `json`, `sendStatus`, `redirect`, `attachment`, `download`, `sendFile` and friends.
//
// Ported from express 5.3.0 `lib/response.js` (MIT, see LICENSE.upstream).
// `send` keeps Express's framing exactly: `Content-Length`, a weak ETag from
// the app's `etag fn`, 304 when the request is fresh, no body for HEAD, 204 or
// 304, and `charset=utf-8` added to text Content-Types. View rendering,
// cookies, JSONP and `res.format` are not implemented (PortOS uses none).
// -----------------------------------------------------------------------------

const responseProto = Object.create(ServerResponse.prototype);

responseProto.status = function status(code) {
  if (!Number.isInteger(code)) {
    throw new TypeError(`Invalid status code: ${JSON.stringify(code)}. Status code must be an integer.`);
  }
  if (code < 100 || code > 999) {
    throw new RangeError(`Invalid status code: ${JSON.stringify(code)}. Status code must be greater than 99 and less than 1000.`);
  }
  this.statusCode = code;
  return this;
};

responseProto.send = function send(body) {
  let chunk = body;
  let encoding;
  const req = this.req;
  switch (typeof chunk) {
    case 'string': {
      encoding = 'utf8';
      const type = this.get('Content-Type');
      if (typeof type === 'string') this.set('Content-Type', setCharset(type, 'utf-8'));
      else this.type('html');
      break;
    }
    case 'boolean':
    case 'number':
    case 'object':
      if (chunk === null) {
        chunk = '';
      } else if (ArrayBuffer.isView(chunk)) {
        if (!this.get('Content-Type')) this.type('bin');
      } else {
        return this.json(chunk);
      }
      break;
  }

  const etagFn = this.app.get('etag fn');
  const generateETag = !this.get('ETag') && typeof etagFn === 'function';
  let len;
  if (chunk !== undefined) {
    if (Buffer.isBuffer(chunk)) {
      len = chunk.length;
    } else if (!generateETag && chunk.length < 1000) {
      len = Buffer.byteLength(chunk, encoding);
    } else {
      chunk = Buffer.from(chunk, encoding);
      encoding = undefined;
      len = chunk.length;
    }
    if (!this.get('Transfer-Encoding')) this.set('Content-Length', len);
  }

  if (generateETag && len !== undefined) {
    const etag = etagFn(chunk, encoding);
    if (etag) this.set('ETag', etag);
  }

  if (req.fresh) this.status(304);

  if (this.statusCode === 204 || this.statusCode === 304) {
    this.removeHeader('Content-Type');
    this.removeHeader('Content-Length');
    this.removeHeader('Transfer-Encoding');
    chunk = '';
  }
  if (this.statusCode === 205) {
    this.set('Content-Length', '0');
    this.removeHeader('Transfer-Encoding');
    chunk = '';
  }

  if (req.method === 'HEAD') this.end();
  else this.end(chunk, encoding);
  return this;
};

function stringify(value, replacer, spaces, escapeJson) {
  let json = replacer || spaces ? JSON.stringify(value, replacer, spaces) : JSON.stringify(value);
  if (escapeJson && typeof json === 'string') {
    json = json.replace(/[<>&]/g, (c) => ({ '<': '\\u003c', '>': '\\u003e', '&': '\\u0026' })[c]);
  }
  return json;
}

responseProto.json = function json(obj) {
  const app = this.app;
  const body = stringify(obj, app.get('json replacer'), app.get('json spaces'), app.get('json escape'));
  if (!this.get('Content-Type')) this.set('Content-Type', 'application/json');
  return this.send(body);
};

responseProto.sendStatus = function sendStatus(statusCode) {
  const body = statusMessage(statusCode) || String(statusCode);
  this.status(statusCode);
  this.type('txt');
  return this.send(body);
};

responseProto.type = function type(value) {
  const ct = value.indexOf('/') === -1 ? (contentType(value) || 'application/octet-stream') : value;
  return this.set('Content-Type', ct);
};
responseProto.contentType = responseProto.type;

responseProto.set = function set(field, val) {
  if (arguments.length === 2) {
    let value = Array.isArray(val) ? val.map(String) : String(val);
    if (field.toLowerCase() === 'content-type') {
      if (Array.isArray(value)) throw new TypeError('Content-Type cannot be set to an Array');
      value = contentType(value);
    }
    this.setHeader(field, value);
  } else {
    for (const key in field) this.set(key, field[key]);
  }
  return this;
};
responseProto.header = responseProto.set;

responseProto.get = function get(field) {
  return this.getHeader(field);
};

responseProto.append = function append(field, val) {
  const prev = this.get(field);
  let value = val;
  if (prev) {
    if (Array.isArray(prev)) value = prev.concat(val);
    else value = Array.isArray(val) ? [prev].concat(val) : [prev, val];
  }
  return this.set(field, value);
};

const VARY_FIELD_NAME_REGEXP = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

// vary splits on commas and trims spaces only.
function parseVaryList(header) {
  return header.split(',').map((part) => part.replace(/^ +| +$/g, ''));
}

/** Add `field` to the Vary header unless already listed (the vary package's rules, including `*`). */
responseProto.vary = function vary(field) {
  const current = this.getHeader('Vary') || '';
  const header = Array.isArray(current) ? current.join(', ') : String(current);
  const fields = Array.isArray(field) ? field : parseVaryList(String(field));
  for (const f of fields) {
    if (!VARY_FIELD_NAME_REGEXP.test(f)) throw new TypeError('field argument contains an invalid header name');
  }
  if (header === '*') return this;
  const vals = parseVaryList(header.toLowerCase());
  if (fields.includes('*') || vals.includes('*')) {
    this.setHeader('Vary', '*');
    return this;
  }
  let val = header;
  for (const f of fields) {
    const lower = f.toLowerCase();
    if (!vals.includes(lower)) {
      vals.push(lower);
      val = val ? `${val}, ${f}` : f;
    }
  }
  if (val) this.setHeader('Vary', val);
  return this;
};

responseProto.location = function location(url) {
  return this.set('Location', encodeUrl(url));
};

responseProto.redirect = function redirect(...args) {
  let address = args[0];
  let status = 302;
  if (args.length === 2) [status, address] = args;
  address = this.location(address).get('Location');
  const reason = statusMessage(status);
  // Express negotiates the body with res.format({ text, html, default }).
  const kind = acceptsType(this.req, ['text', 'html']);
  this.vary('Accept');
  let body = '';
  if (kind === 'text') {
    this.set('Content-Type', 'text/plain');
    body = `${reason}. Redirecting to ${address}`;
  } else if (kind === 'html') {
    this.set('Content-Type', 'text/html');
    body = `<!DOCTYPE html><head><title>${reason}</title></head><body><p>${reason}. Redirecting to ${escapeHtml(address)}</p></body>`;
  }
  this.status(status);
  this.set('Content-Length', Buffer.byteLength(body));
  if (this.req.method === 'HEAD') this.end();
  else this.end(body);
};

responseProto.attachment = function attachment(filename) {
  const name = filename !== undefined ? basename(filename) : undefined;
  if (name) this.type(extname(name));
  this.set('Content-Disposition', createContentDisposition(name));
  return this;
};

// Express's `sendfile()` glue: the callback gets ECONNABORTED when the client
// leaves before the file finished streaming, EISDIR for a directory, and the
// http error otherwise.
function pipeFile(res, path, options, callback) {
  let done = false;
  let streaming;
  const finish = (err) => {
    if (done) return;
    done = true;
    callback(err);
  };
  const aborted = () => {
    const err = new Error('Request aborted');
    err.code = 'ECONNABORTED';
    finish(err);
  };
  onFinished(res, (err) => {
    if (err && err.code === 'ECONNRESET') return aborted();
    if (err) return finish(err);
    if (done) return;
    setImmediate(() => {
      if (streaming !== false && !done) {
        aborted();
        return;
      }
      finish();
    });
  });
  sendFileStream(res.req, res, path, options, {
    onDirectory() {
      const err = new Error('EISDIR, read');
      err.code = 'EISDIR';
      finish(err);
    },
    onError: finish,
    onEnd: () => finish(),
    onFile() {
      streaming = false;
    },
    onStream() {
      streaming = true;
    },
    onHeaders: options.headers
      ? (target) => {
        for (const key of Object.keys(options.headers)) target.setHeader(key, options.headers[key]);
      }
      : undefined,
  });
}

responseProto.sendFile = function sendFile(path, options, callback) {
  let done = callback;
  const req = this.req;
  const next = req.next;
  let opts = options || {};
  if (!path) throw new TypeError('path argument is required to res.sendFile');
  if (typeof path !== 'string') throw new TypeError('path must be a string to res.sendFile');
  if (typeof options === 'function') {
    done = options;
    opts = {};
  }
  if (!opts.root && !isAbsolute(path)) throw new TypeError('path must be absolute or specify root to res.sendFile');
  // Express URI-encodes the path and send decodes it again; kept so a lone
  // surrogate still throws here and `%` round-trips.
  const pathname = encodeURI(path);
  opts.etag = this.app.enabled('etag');
  pipeFile(this, pathname, opts, (err) => {
    if (done) return done(err);
    if (err && err.code === 'EISDIR') return next();
    if (err && err.code !== 'ECONNABORTED' && err.syscall !== 'write') next(err);
  });
};

responseProto.download = function download(path, filename, options, callback) {
  let done = callback;
  let name = filename;
  let opts = options || null;
  if (typeof filename === 'function') {
    done = filename;
    name = null;
    opts = null;
  } else if (typeof options === 'function') {
    done = options;
    opts = null;
  }
  if (typeof filename === 'object' && (typeof options === 'function' || options === undefined)) {
    name = null;
    opts = filename;
  }
  const headers = { 'Content-Disposition': createContentDisposition(basename(name || path)) };
  if (opts?.headers) {
    for (const key of Object.keys(opts.headers)) {
      if (key.toLowerCase() !== 'content-disposition') headers[key] = opts.headers[key];
    }
  }
  opts = Object.create(opts);
  opts.headers = headers;
  const fullPath = !opts.root ? resolve(path) : path;
  return this.sendFile(fullPath, opts, done);
};

// -----------------------------------------------------------------------------
// The application object: settings, `use`/method routing over a root router, `listen`, and the final 404/error responder.
//
// Ported from express 5.3.0 `lib/express.js` and `lib/application.js` plus
// finalhandler 2.1.1 (MIT, see LICENSE.upstream). An app is a
// `(req, res, next)` function, so it can be passed to `http.createServer` or
// mounted inside another app. Two settings differ from Express on purpose:
// `x-powered-by` defaults to off (no `X-Powered-By: Express` header), and only
// the "simple" query parser and a boolean/number/function `trust proxy` are
// supported (anything else throws when set, rather than silently doing less).
// -----------------------------------------------------------------------------

function compileETag(val) {
  if (typeof val === 'function') return val;
  switch (val) {
    case true:
    case 'weak':
      return (body, encoding) => entityTag(Buffer.isBuffer(body) ? body : Buffer.from(body, encoding), { weak: true });
    case 'strong':
      return (body, encoding) => entityTag(Buffer.isBuffer(body) ? body : Buffer.from(body, encoding), { weak: false });
    case false:
      return undefined;
    default:
      throw new TypeError(`unknown value for etag function: ${val}`);
  }
}

function compileQueryParser(val) {
  if (typeof val === 'function') return val;
  switch (val) {
    case true:
    case 'simple':
      return querystring.parse;
    case false:
      return undefined;
    default:
      throw new TypeError(`unsupported value for query parser function: ${val}`);
  }
}

function compileTrust(val) {
  if (typeof val === 'function') return val;
  if (val === true) return () => true;
  if (typeof val === 'number') return (address, i) => i < val;
  if (val === false || val === undefined || val === null) return () => false;
  throw new TypeError(`unsupported value for trust proxy: ${val} (use a boolean, hop count or function)`);
}

// --- finalhandler ------------------------------------------------------------------

function errorStatus(err) {
  if (typeof err.status === 'number' && err.status >= 400 && err.status < 600) return err.status;
  if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600) return err.statusCode;
  return undefined;
}

function resourceName(req) {
  try {
    return parseOriginalUrl(req).pathname;
  } catch {
    return 'resource';
  }
}

function writeFinal(req, res, status, headers, message) {
  const write = () => {
    const body = createHtmlDocument('Error', escapeHtml(message).replaceAll('\n', '<br>').replaceAll('  ', ' &nbsp;'));
    res.statusCode = status;
    if (req.httpVersionMajor < 2) res.statusMessage = statusMessage(status);
    res.removeHeader('Content-Encoding');
    res.removeHeader('Content-Language');
    res.removeHeader('Content-Range');
    for (const [key, value] of Object.entries(headers ?? {})) res.setHeader(key, value);
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
    if (req.method === 'HEAD') res.end();
    else res.end(body, 'utf8');
  };
  if (isFinished(req)) {
    write();
    return;
  }
  req.unpipe();
  onFinished(req, write);
  req.resume();
}

function logUnhandled(err, env) {
  if (env === 'test') return;
  const detail = String(err?.stack || err).replaceAll('\n', ' | ');
  console.error(`❌ Unhandled HTTP error: ${detail}`);
}

/** finalhandler: answer 404 `Cannot <METHOD> <path>` or the error's status; drop the socket when headers already went out. */
function finalHandler(req, res, { env = process.env.NODE_ENV || 'development' } = {}) {
  return (err) => {
    if (!err && res.headersSent) return;
    let status;
    let headers;
    let msg;
    if (err) {
      status = errorStatus(err);
      if (status === undefined) {
        status = res.statusCode;
        if (typeof status !== 'number' || status < 400 || status > 599) status = 500;
      } else if (err.headers && typeof err.headers === 'object') {
        headers = { ...err.headers };
      }
      if (env !== 'production') msg = err.stack || (typeof err.toString === 'function' ? err.toString() : undefined);
      msg ||= statusMessage(status);
      setImmediate(logUnhandled, err, env);
    } else {
      status = 404;
      msg = `Cannot ${req.method} ${encodeUrl(resourceName(req))}`;
    }
    if (res.headersSent) {
      req.socket?.destroy();
      return;
    }
    writeFinal(req, res, status, headers, msg);
  };
}

// --- application ---------------------------------------------------------------------

// A sub-app that never set `trust proxy` inherits its parent's on mount, as in Express.
const TRUST_PROXY_DEFAULT = Symbol('portos.http.trustProxyDefault');

const appProto = {
  init() {
    let router = null;
    this.cache = Object.create(null);
    this.settings = Object.create(null);
    this.locals = Object.create(null);
    this.locals.settings = this.settings;
    this.mountpath = '/';
    this.set('x-powered-by', false);
    this.set('etag', 'weak');
    this.set('env', process.env.NODE_ENV || 'development');
    this.set('query parser', 'simple');
    this.set('trust proxy', false);
    Object.defineProperty(this.settings, TRUST_PROXY_DEFAULT, { configurable: true, value: true });
    this.on('mount', (parent) => {
      if (this.settings[TRUST_PROXY_DEFAULT] === true && typeof parent.settings['trust proxy fn'] === 'function') {
        delete this.settings['trust proxy'];
        delete this.settings['trust proxy fn'];
      }
      Object.setPrototypeOf(this.request, parent.request);
      Object.setPrototypeOf(this.response, parent.response);
      Object.setPrototypeOf(this.settings, parent.settings);
    });
    Object.defineProperty(this, 'router', {
      configurable: true,
      enumerable: true,
      get() {
        router ??= Router({ caseSensitive: this.enabled('case sensitive routing'), strict: this.enabled('strict routing') });
        return router;
      },
    });
  },

  handle(req, res, callback) {
    const done = callback || finalHandler(req, res, { env: this.get('env') });
    if (this.enabled('x-powered-by')) res.setHeader('X-Powered-By', 'Express');
    req.res = res;
    res.req = req;
    Object.setPrototypeOf(req, this.request);
    Object.setPrototypeOf(res, this.response);
    if (!res.locals) res.locals = Object.create(null);
    this.router.handle(req, res, done);
  },

  use(fn, ...rest) {
    let path = '/';
    let fns = [fn, ...rest];
    if (typeof fn !== 'function') {
      let arg = fn;
      while (Array.isArray(arg) && arg.length !== 0) arg = arg[0];
      if (typeof arg !== 'function') {
        path = fn;
        fns = rest;
      }
    }
    fns = fns.flat(Infinity);
    if (fns.length === 0) throw new TypeError('app.use() requires a middleware function');
    const router = this.router;
    for (const handler of fns) {
      if (!handler || !handler.handle || !handler.set) {
        router.use(path, handler);
        continue;
      }
      handler.mountpath = path;
      handler.parent = this;
      router.use(path, function mountedApp(req, res, next) {
        const orig = req.app;
        handler.handle(req, res, (err) => {
          Object.setPrototypeOf(req, orig.request);
          Object.setPrototypeOf(res, orig.response);
          next(err);
        });
      });
      handler.emit('mount', this);
    }
    return this;
  },

  route(path) {
    return this.router.route(path);
  },

  param(name, fn) {
    if (Array.isArray(name)) {
      for (const n of name) this.param(n, fn);
      return this;
    }
    this.router.param(name, fn);
    return this;
  },

  set(setting, ...value) {
    if (value.length === 0) return this.settings[setting];
    const [val] = value;
    this.settings[setting] = val;
    if (setting === 'etag') this.settings['etag fn'] = compileETag(val);
    if (setting === 'query parser') this.settings['query parser fn'] = compileQueryParser(val);
    if (setting === 'trust proxy') {
      this.settings['trust proxy fn'] = compileTrust(val);
      Object.defineProperty(this.settings, TRUST_PROXY_DEFAULT, { configurable: true, value: false });
    }
    return this;
  },

  path() {
    return this.parent ? this.parent.path() + this.mountpath : '';
  },

  enabled(setting) {
    return Boolean(this.set(setting));
  },

  disabled(setting) {
    return !this.set(setting);
  },

  enable(setting) {
    return this.set(setting, true);
  },

  disable(setting) {
    return this.set(setting, false);
  },

  all(path, ...handlers) {
    const route = this.route(path);
    for (const method of HTTP_METHODS) route[method](...handlers);
    return this;
  },

  /** `http.createServer(app).listen(...)`; a trailing callback also receives a listen error, once. */
  listen(...args) {
    const server = createServer(this);
    const last = args.length - 1;
    if (typeof args[last] === 'function') {
      const callback = args[last];
      let called = false;
      args[last] = (...cbArgs) => {
        if (called) return;
        called = true;
        callback(...cbArgs);
      };
      server.once('error', args[last]);
    }
    return server.listen(...args);
  },
};

for (const method of HTTP_METHODS) {
  appProto[method] = function addRoute(path, ...handlers) {
    if (method === 'get' && handlers.length === 0) return this.set(path);
    this.route(path)[method](...handlers);
    return this;
  };
}

/** Create an application: a `(req, res, next)` handler with Express's app API. */
function createApp() {
  const app = function app(req, res, next) {
    app.handle(req, res, next);
  };
  for (const key of Object.getOwnPropertyNames(EventEmitter.prototype)) {
    if (key !== 'constructor' && !Object.hasOwn(app, key)) Object.defineProperty(app, key, Object.getOwnPropertyDescriptor(EventEmitter.prototype, key));
  }
  for (const key of Object.keys(appProto)) app[key] = appProto[key];
  app.request = Object.create(requestProto, { app: { configurable: true, enumerable: true, writable: true, value: app } });
  app.response = Object.create(responseProto, { app: { configurable: true, enumerable: true, writable: true, value: app } });
  app.init();
  return app;
}

const http = Object.assign(createApp, { json, raw, static: serveStatic, Router });

export { createApp, json, raw, Router, serveStatic as static };
export default http;
