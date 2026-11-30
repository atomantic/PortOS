/**
 * The application object: settings, `use`/method routing over a root router, `listen`, and the final 404/error responder.
 *
 * Ported from express 5.3.0 `lib/express.js` and `lib/application.js` plus
 * finalhandler 2.1.1 (MIT, see LICENSE.upstream). An app is a
 * `(req, res, next)` function, so it can be passed to `http.createServer` or
 * mounted inside another app. Two settings differ from Express on purpose:
 * `x-powered-by` defaults to off (no `X-Powered-By: Express` header), and only
 * the "simple" query parser and a boolean/number/function `trust proxy` are
 * supported (anything else throws when set, rather than silently doing less).
 */

import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import querystring from 'node:querystring';
import { entityTag } from './conditional.js';
import { createHtmlDocument, escapeHtml } from './htmlDocument.js';
import { statusMessage } from './httpErrors.js';
import { isFinished, onFinished } from './onFinished.js';
import requestProto from './request.js';
import { encodeUrl, parseOriginalUrl } from './requestUrl.js';
import responseProto from './response.js';
import { HTTP_METHODS, Router } from './router.js';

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
export function createApp() {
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
