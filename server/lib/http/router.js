/**
 * The HTTP router: layer stack, mount-prefix stripping, params, `next('route'/'router')`, HEAD/OPTIONS handling and error dispatch.
 *
 * Ported from router 2.2.0 (`index.js`, `lib/layer.js`, `lib/route.js`; MIT,
 * see LICENSE.upstream), the router Express 5 uses. The behaviours PortOS
 * leans on are kept exactly:
 *
 * - A handler's returned promise that rejects is forwarded to `next(err)`, so
 *   route handlers need no try/catch (root AGENTS.md "Error handling").
 * - Four-argument functions are error handlers; they are skipped while there
 *   is no error, and other handlers are skipped while there is one.
 * - Matching is case-insensitive with an optional trailing slash; `use()`
 *   matches a path prefix on a segment boundary and strips it from `req.url`
 *   (restored afterwards), extending `req.baseUrl`.
 * - A malformed `%` escape in a param fails the request with a 400 URIError.
 * - `router.param(name, fn)` runs once per distinct value per request.
 * - HEAD falls back to GET routes; an unanswered OPTIONS gets an `Allow` reply.
 *
 * `router.stack` keeps router's layer shape (`handle`, `name`, `route` with
 * `path`, `methods` and its own `stack`) for code that inspects routes.
 */

import { METHODS } from 'node:http';
import { matchPattern } from './pathPattern.js';
import { parseUrl } from './requestUrl.js';

/** Lower-case names of every HTTP method Node knows, as the router's method helpers. */
export const HTTP_METHODS = METHODS.map((method) => method.toLowerCase());

const TRAILING_SLASH_REGEXP = /\/+$/;
const MATCHING_GROUP_REGEXP = /\((?:\?<(.*?)>)?(?!\?)/g;

const isPromise = (value) => Boolean(value) && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';

function decodeParam(val) {
  if (typeof val !== 'string' || val.length === 0) return val;
  try {
    return decodeURIComponent(val);
  } catch (err) {
    if (err instanceof URIError) {
      err.message = `Failed to decode param '${val}'`;
      err.status = 400;
    }
    throw err;
  }
}

function loosen(path) {
  if (path instanceof RegExp || path === '/') return path;
  return Array.isArray(path) ? path.map(loosen) : String(path).replace(TRAILING_SLASH_REGEXP, '');
}

function regexpMatcher(pattern) {
  const keys = [];
  let name = 0;
  MATCHING_GROUP_REGEXP.lastIndex = 0;
  let m = MATCHING_GROUP_REGEXP.exec(pattern.source);
  while (m) {
    keys.push(m[1] || name++);
    m = MATCHING_GROUP_REGEXP.exec(pattern.source);
  }
  return (p) => {
    const match = pattern.exec(p);
    if (!match) return false;
    const params = {};
    for (let i = 1; i < match.length; i++) {
      const val = decodeParam(match[i]);
      if (val !== undefined) params[keys[i - 1]] = val;
    }
    return { params, path: match[0] };
  };
}

function invoke(fn, args, next) {
  try {
    const ret = fn(...args);
    if (isPromise(ret)) ret.then(null, (error) => next(error || new Error('Rejected promise')));
  } catch (err) {
    next(err);
  }
}

/** One stack entry: a handler plus the path matcher(s) it is registered under. */
function createLayer(path, options, fn) {
  const opts = options || {};
  const matcher = (p) => (p instanceof RegExp
    ? regexpMatcher(p)
    : matchPattern(opts.strict ? p : loosen(p), {
      sensitive: opts.sensitive,
      end: opts.end,
      trailing: !opts.strict,
      decode: decodeParam,
    }));
  const matchers = Array.isArray(path) ? path.map(matcher) : [matcher(path)];
  const slash = path === '/' && opts.end === false;
  return {
    handle: fn,
    name: fn.name || '<anonymous>',
    route: undefined,
    method: undefined,
    // `{ params, path }` or false; throws the decode error for a malformed escape.
    match(p) {
      if (p == null) return false;
      if (slash) return { params: {}, path: '' };
      for (const m of matchers) {
        const result = m(p);
        if (result) return result;
      }
      return false;
    },
    handleError(error, req, res, next) {
      if (fn.length !== 4) return next(error);
      invoke(fn, [error, req, res, next], next);
    },
    handleRequest(req, res, next) {
      if (fn.length > 3) return next();
      invoke(fn, [req, res, next], next);
    },
  };
}

function flattenHandlers(args) {
  const callbacks = args.flat(Infinity);
  if (callbacks.length === 0) throw new TypeError('argument handler is required');
  for (const fn of callbacks) {
    if (typeof fn !== 'function') throw new TypeError('argument handler must be a function');
  }
  return callbacks.map((fn) => createLayer('/', {}, fn));
}

const routeProto = {
  _handlesMethod(method) {
    if (this.methods._all) return true;
    let name = typeof method === 'string' ? method.toLowerCase() : method;
    if (name === 'head' && !this.methods.head) name = 'get';
    return Boolean(this.methods[name]);
  },

  _methods() {
    const methods = Object.keys(this.methods);
    if (this.methods.get && !this.methods.head) methods.push('head');
    return methods.map((m) => m.toUpperCase());
  },

  dispatch(req, res, done) {
    let idx = 0;
    const stack = this.stack;
    let sync = 0;
    if (stack.length === 0) return done();
    let method = typeof req.method === 'string' ? req.method.toLowerCase() : req.method;
    if (method === 'head' && !this.methods.head) method = 'get';
    req.route = this;
    const next = (err) => {
      if (err && err === 'route') return done();
      if (err && err === 'router') return done(err);
      if (idx >= stack.length) return done(err);
      if (++sync > 100) return setImmediate(next, err);
      let layer;
      let match;
      while (match !== true && idx < stack.length) {
        layer = stack[idx++];
        match = !layer.method || layer.method === method;
      }
      if (match !== true) return done(err);
      if (err) layer.handleError(err, req, res, next);
      else layer.handleRequest(req, res, next);
      sync = 0;
    };
    next();
  },

  all(...args) {
    for (const layer of flattenHandlers(args)) {
      layer.method = undefined;
      this.methods._all = true;
      this.stack.push(layer);
    }
    return this;
  },
};

for (const method of HTTP_METHODS) {
  routeProto[method] = function addMethodHandlers(...args) {
    for (const layer of flattenHandlers(args)) {
      layer.method = method;
      this.methods[method] = true;
      this.stack.push(layer);
    }
    return this;
  };
}

/** A route: the handlers registered for one path, keyed by method. `req.route` is this object. */
function createRoute(path) {
  const route = Object.create(routeProto);
  route.path = path;
  route.stack = [];
  route.methods = Object.create(null);
  return route;
}

function getProtohost(url) {
  if (typeof url !== 'string' || url.length === 0 || url[0] === '/') return undefined;
  const searchIndex = url.indexOf('?');
  const pathLength = searchIndex !== -1 ? searchIndex : url.length;
  const fqdnIndex = url.substring(0, pathLength).indexOf('://');
  return fqdnIndex !== -1 ? url.substring(0, url.indexOf('/', 3 + fqdnIndex)) : undefined;
}

function getPathname(req) {
  try {
    return parseUrl(req).pathname;
  } catch {
    return undefined;
  }
}

function matchLayer(layer, path) {
  try {
    return layer.match(path);
  } catch (err) {
    return { error: err };
  }
}

function mergeParams(params, parent) {
  if (typeof parent !== 'object' || !parent) return params;
  const obj = { ...parent };
  if (!(0 in params) || !(0 in parent)) return Object.assign(obj, params);
  let i = 0;
  let o = 0;
  while (i in params) i++;
  while (o in parent) o++;
  for (i--; i >= 0; i--) {
    params[i + o] = params[i];
    if (i < o) delete params[i];
  }
  return Object.assign(obj, params);
}

function processParams(params, keys, called, req, res, done) {
  if (!keys || keys.length === 0) return done();
  let i = 0;
  let paramIndex = 0;
  let key;
  let paramVal;
  let paramCallbacks;
  let paramCalled;

  function param(err) {
    if (err) return done(err);
    if (i >= keys.length) return done();
    paramIndex = 0;
    key = keys[i++];
    paramVal = req.params[key];
    paramCallbacks = params[key];
    paramCalled = called[key];
    if (paramVal === undefined || !paramCallbacks) return param();
    if (paramCalled && (paramCalled.match === paramVal || (paramCalled.error && paramCalled.error !== 'route'))) {
      req.params[key] = paramCalled.value;
      return param(paramCalled.error);
    }
    called[key] = paramCalled = { error: null, match: paramVal, value: paramVal };
    paramCallback();
  }

  function paramCallback(err) {
    const fn = paramCallbacks[paramIndex++];
    paramCalled.value = req.params[key];
    if (err) {
      paramCalled.error = err;
      param(err);
      return;
    }
    if (!fn) return param();
    invoke(fn, [req, res, paramCallback, paramVal, key], paramCallback);
  }

  param();
}

function restore(fn, obj, ...props) {
  const vals = props.map((prop) => obj[prop]);
  return (...args) => {
    props.forEach((prop, i) => { obj[prop] = vals[i]; });
    return fn(...args);
  };
}

function sendOptionsResponse(res, methods) {
  const allow = [...new Set(methods)].sort().join(', ');
  res.setHeader('Allow', allow);
  res.setHeader('Content-Length', Buffer.byteLength(allow));
  res.setHeader('Content-Type', 'text/plain');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(allow);
}

// Inherits Function.prototype (as router's own prototype does) so a router keeps
// call/apply/bind.
const routerProto = Object.setPrototypeOf({
  param(name, fn) {
    if (!name) throw new TypeError('argument name is required');
    if (typeof name !== 'string') throw new TypeError('argument name must be a string');
    if (!fn) throw new TypeError('argument fn is required');
    if (typeof fn !== 'function') throw new TypeError('argument fn must be a function');
    (this.params[name] ||= []).push(fn);
    return this;
  },

  handle(req, res, callback) {
    if (!callback) throw new TypeError('argument callback is required');
    let idx = 0;
    let methods;
    const protohost = getProtohost(req.url) || '';
    let removed = '';
    const self = this;
    let slashAdded = false;
    let sync = 0;
    const paramcalled = {};
    const stack = this.stack;
    const parentParams = req.params;
    const parentUrl = req.baseUrl || '';
    let done = restore(callback, req, 'baseUrl', 'next', 'params');

    req.next = next;
    if (req.method === 'OPTIONS') {
      methods = [];
      const inner = done;
      done = (err) => {
        if (err || methods.length === 0) return inner(err);
        try {
          sendOptionsResponse(res, methods);
        } catch (sendErr) {
          inner(sendErr);
        }
      };
    }
    req.baseUrl = parentUrl;
    req.originalUrl = req.originalUrl || req.url;
    next();

    function next(err) {
      let layerError = err === 'route' ? null : err;
      if (slashAdded) {
        req.url = req.url.slice(1);
        slashAdded = false;
      }
      if (removed.length !== 0) {
        req.baseUrl = parentUrl;
        req.url = protohost + removed + req.url.slice(protohost.length);
        removed = '';
      }
      if (layerError === 'router') {
        setImmediate(done, null);
        return;
      }
      if (idx >= stack.length) {
        setImmediate(done, layerError);
        return;
      }
      if (++sync > 100) {
        setImmediate(next, err);
        return;
      }
      const path = getPathname(req);
      if (path == null) return done(layerError);

      let layer;
      let match;
      let matched = false;
      let route;
      while (!matched && idx < stack.length) {
        layer = stack[idx++];
        match = matchLayer(layer, path);
        route = layer.route;
        if (match && match.error) {
          layerError = layerError || match.error;
          match = false;
        }
        if (!match) continue;
        matched = true;
        if (!route) continue;
        if (layerError) {
          matched = false;
          continue;
        }
        const method = req.method;
        const hasMethod = route._handlesMethod(method);
        if (!hasMethod && method === 'OPTIONS' && methods) methods.push(...route._methods());
        if (!hasMethod && method !== 'HEAD') matched = false;
      }
      if (!matched) return done(layerError);

      if (route) req.route = route;
      req.params = self.mergeParams ? mergeParams(match.params, parentParams) : match.params;
      const layerPath = match.path;
      processParams(self.params, Object.keys(match.params), paramcalled, req, res, (paramErr) => {
        if (paramErr) next(layerError || paramErr);
        else if (route) layer.handleRequest(req, res, next);
        else trimPrefix(layer, layerError, layerPath, path);
        sync = 0;
      });
    }

    function trimPrefix(layer, layerError, layerPath, path) {
      if (layerPath.length !== 0) {
        if (layerPath !== path.substring(0, layerPath.length)) {
          next(layerError);
          return;
        }
        const c = path[layerPath.length];
        if (c && c !== '/') {
          next(layerError);
          return;
        }
        removed = layerPath;
        req.url = protohost + req.url.slice(protohost.length + removed.length);
        if (!protohost && req.url[0] !== '/') {
          req.url = `/${req.url}`;
          slashAdded = true;
        }
        req.baseUrl = parentUrl + (removed[removed.length - 1] === '/' ? removed.substring(0, removed.length - 1) : removed);
      }
      if (layerError) layer.handleError(layerError, req, res, next);
      else layer.handleRequest(req, res, next);
    }
  },

  use(handler, ...rest) {
    let path = '/';
    let callbacks = [handler, ...rest];
    if (typeof handler !== 'function') {
      let arg = handler;
      while (Array.isArray(arg) && arg.length !== 0) arg = arg[0];
      if (typeof arg !== 'function') {
        path = handler;
        callbacks = rest;
      }
    }
    callbacks = callbacks.flat(Infinity);
    if (callbacks.length === 0) throw new TypeError('argument handler is required');
    for (const fn of callbacks) {
      if (typeof fn !== 'function') throw new TypeError('argument handler must be a function');
      this.stack.push(createLayer(path, { sensitive: this.caseSensitive, strict: false, end: false }, fn));
    }
    return this;
  },

  route(path) {
    const route = createRoute(path);
    const layer = createLayer(path, { sensitive: this.caseSensitive, strict: this.strict, end: true }, function handle(req, res, next) {
      route.dispatch(req, res, next);
    });
    layer.route = route;
    this.stack.push(layer);
    return route;
  },
}, Function.prototype);

for (const method of [...HTTP_METHODS, 'all']) {
  routerProto[method] = function addRoute(path, ...handlers) {
    this.route(path)[method](...handlers);
    return this;
  };
}

/**
 * Create a router: a `(req, res, next)` middleware with `use`, `route`, `param` and a helper per HTTP method.
 * Options: `mergeParams`, `caseSensitive`, `strict`. Callable with or without `new`.
 */
export function Router(options) {
  const opts = options || {};
  function router(req, res, next) {
    router.handle(req, res, next);
  }
  Object.setPrototypeOf(router, routerProto);
  router.caseSensitive = opts.caseSensitive;
  router.mergeParams = opts.mergeParams;
  router.params = {};
  router.strict = opts.strict;
  router.stack = [];
  return router;
}
