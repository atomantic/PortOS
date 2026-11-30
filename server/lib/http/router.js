/**
 * The HTTP router: path patterns, layer stack, mount-prefix stripping, params, HEAD/OPTIONS handling and error dispatch.
 *
 * Ports path-to-regexp 8.4.2 and router 2.2.0 (MIT, see LICENSE.upstream) in
 * one module, the pattern compiler being private to the router.
 */

import { parseUrl } from './protocol.js';

// Node built-ins come from process.getBuiltinModule (see protocol.js).
const { METHODS } = process.getBuiltinModule('node:http');

// -----------------------------------------------------------------------------
// Route path patterns (`:name`, `*name`, `{optional}` groups, `\` escapes) compiled to matchers with path-to-regexp 8 semantics.
//
// Ported from path-to-regexp 8.4.2 `parse`, `pathToRegexp` and `match` (MIT,
// see LICENSE.upstream). Syntax path-to-regexp 8 rejects (a bare `*`, `?`, `+`,
// `(`, an unnamed or unterminated parameter) throws a `PathError` when the
// route is registered, with the same message, so a pattern that worked under
// Express 5 still works and one that failed still fails at boot. A wildcard
// captures an array of segments.
// -----------------------------------------------------------------------------

const DEFAULT_DELIMITER = '/';
const NOOP_VALUE = (value) => value;
const ID_START = /^[$_\p{ID_Start}]$/u;
// Same set as path-to-regexp's `[$\u200c\u200d\p{ID_Continue}]`, written as an
// alternation because ZWNJ/ZWJ in a class reads as a joined sequence.
const ID_CONTINUE = /^(?:[$\p{ID_Continue}]|\u200C|\u200D)$/u;

const escapeText = (str) => str.replace(/[.+*?^${}()[\]|/\\]/g, '\\$&');

// path-to-regexp's PathError is a TypeError subclass; keep its message and
// constructor name without a class.
const PATH_ERROR_PROTO = Object.create(TypeError.prototype);
Object.defineProperty(PATH_ERROR_PROTO, 'constructor', { value: { PathError: function () {} }.PathError, writable: true, configurable: true });

function pathError(message, originalPath) {
  let text = message;
  if (originalPath) text += `: ${originalPath}`;
  text += '; visit https://git.new/pathToRegexpError for info';
  const err = new TypeError(text);
  Object.setPrototypeOf(err, PATH_ERROR_PROTO);
  err.originalPath = originalPath;
  return err;
}

/** Parse a pattern into `{ tokens, originalPath }`; tokens are text, param, wildcard and nested group entries. */
function parsePattern(str) {
  const chars = [...str];
  let index = 0;

  function consumeUntil(end) {
    const output = [];
    let path = '';
    const writePath = () => {
      if (!path) return;
      output.push({ type: 'text', value: path });
      path = '';
    };
    while (index < chars.length) {
      const value = chars[index++];
      if (value === end) {
        writePath();
        return output;
      }
      if (value === '\\') {
        if (index === chars.length) throw pathError(`Unexpected end after \\ at index ${index}`, str);
        path += chars[index++];
        continue;
      }
      if (value === ':' || value === '*') {
        const type = value === ':' ? 'param' : 'wildcard';
        let name = '';
        if (ID_START.test(chars[index])) {
          do {
            name += chars[index++];
          } while (ID_CONTINUE.test(chars[index]));
        } else if (chars[index] === '"') {
          let quoteStart = index;
          while (index < chars.length) {
            if (chars[++index] === '"') {
              index++;
              quoteStart = 0;
              break;
            }
            if (chars[index] === '\\') index++;
            name += chars[index];
          }
          if (quoteStart) throw pathError(`Unterminated quote at index ${quoteStart}`, str);
        }
        if (!name) throw pathError(`Missing parameter name at index ${index}`, str);
        writePath();
        output.push({ type, name });
        continue;
      }
      if (value === '{') {
        writePath();
        output.push({ type: 'group', tokens: consumeUntil('}') });
        continue;
      }
      if ('}()[]+?!'.includes(value)) throw pathError(`Unexpected ${value} at index ${index - 1}`, str);
      path += value;
    }
    if (end) throw pathError(`Unexpected end at index ${index}, expected ${end}`, str);
    writePath();
    return output;
  }

  return { tokens: consumeUntil(''), originalPath: str };
}

// Every combination of present/absent optional groups, as flat token lists.
function flatten(tokens, index, result, callback) {
  while (index < tokens.length) {
    const token = tokens[index++];
    if (token.type === 'group') {
      const len = result.length;
      flatten(token.tokens, 0, result, (seq) => flatten(tokens, index, seq, callback));
      result.length = len;
      continue;
    }
    result.push(token);
  }
  callback(result);
}

function negate(a, b) {
  if (b.length > a.length) return negate(b, a);
  if (a === b) b = '';
  if (b.length > 1) return `(?:(?!${escapeText(a)}|${escapeText(b)})[^])`;
  if (a.length > 1) return `(?:(?!${escapeText(a)})[^${escapeText(b)}])`;
  return `[^${escapeText(a + b)}]`;
}

function toRegExpSource(tokens, delimiter, keys, originalPath) {
  let result = '';
  let backtrack = '';
  let wildcardBacktrack = '';
  let prevCaptureType = 0;
  let hasSegmentCapture = 0;
  let index = 0;

  const hasInSegment = (from, type) => {
    for (let i = from; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.type === type) return true;
      if (token.type === 'text' && token.value.includes(delimiter)) break;
    }
    return false;
  };
  const peekText = (from) => {
    let text = '';
    for (let i = from; i < tokens.length && tokens[i].type === 'text'; i++) text += tokens[i].value;
    return text;
  };

  while (index < tokens.length) {
    const token = tokens[index++];
    if (token.type === 'text') {
      result += escapeText(token.value);
      backtrack += token.value;
      if (prevCaptureType === 2) wildcardBacktrack += token.value;
      if (token.value.includes(delimiter)) hasSegmentCapture = 0;
      continue;
    }
    if (token.type === 'param' || token.type === 'wildcard') {
      if (prevCaptureType && !backtrack) throw pathError(`Missing text before "${token.name}" ${token.type}`, originalPath);
      if (token.type === 'param') {
        if (hasSegmentCapture & 2) result += `(${negate(delimiter, backtrack)}+)`;
        else if (hasInSegment(index, 'wildcard')) result += `(${negate(delimiter, peekText(index))}+)`;
        else if (hasSegmentCapture & 1) result += `(${negate(delimiter, backtrack)}+|${escapeText(backtrack)})`;
        else result += `(${negate(delimiter, '')}+)`;
        hasSegmentCapture |= prevCaptureType = 1;
      } else {
        if (hasSegmentCapture & 2) result += `(${negate(backtrack, '')}+)`;
        else if (wildcardBacktrack) result += `(${negate(wildcardBacktrack, '')}+|${negate(delimiter, '')}+)`;
        else result += '([^]+)';
        wildcardBacktrack = '';
        hasSegmentCapture |= prevCaptureType = 2;
      }
      keys.push(token);
      backtrack = '';
      continue;
    }
    throw new TypeError(`Unknown token type: ${token.type}`);
  }
  return result;
}

/** Compile a pattern (or list of patterns) to `{ regexp, keys }` with path-to-regexp's `end`, `sensitive` and `trailing` options. */
function patternToRegExp(path, { end = true, sensitive = false, trailing = true } = {}) {
  const delimiter = DEFAULT_DELIMITER;
  const keys = [];
  let source = '';
  let combinations = 0;
  const processPath = (p) => {
    if (Array.isArray(p)) {
      for (const entry of p) processPath(entry);
      return;
    }
    const data = typeof p === 'object' ? p : parsePattern(p);
    flatten(data.tokens, 0, [], (tokens) => {
      if (combinations >= 256) throw pathError('Too many path combinations', data.originalPath);
      if (combinations > 0) source += '|';
      source += toRegExpSource(tokens, delimiter, keys, data.originalPath);
      combinations++;
    });
  };
  processPath(path);
  let pattern = `^(?:${source})`;
  if (trailing) pattern += `(?:${escapeText(delimiter)}$)?`;
  pattern += end ? '$' : `(?=${escapeText(delimiter)}|$)`;
  return { regexp: new RegExp(pattern, sensitive ? '' : 'i'), keys };
}

/**
 * A matcher `(input) => false | { path, params }`. `decode` runs on each param and on each wildcard segment (wildcards
 * capture arrays); `decode: false` leaves captures raw.
 */
function matchPattern(path, options = {}) {
  const { decode = decodeURIComponent } = options;
  const { regexp, keys } = patternToRegExp(path, options);
  const decoders = keys.map((key) => {
    if (decode === false) return NOOP_VALUE;
    if (key.type === 'param') return decode;
    return (value) => value.split(DEFAULT_DELIMITER).map(decode);
  });
  return (input) => {
    const m = regexp.exec(input);
    if (!m) return false;
    const params = Object.create(null);
    for (let i = 1; i < m.length; i++) {
      if (m[i] === undefined) continue;
      params[keys[i - 1].name] = decoders[i - 1](m[i]);
    }
    return { path: m[0], params };
  };
}

// -----------------------------------------------------------------------------
// The HTTP router: layer stack, mount-prefix stripping, params, `next('route'/'router')`, HEAD/OPTIONS handling and error dispatch.
//
// Ported from router 2.2.0 (`index.js`, `lib/layer.js`, `lib/route.js`; MIT,
// see LICENSE.upstream), the router Express 5 uses. The behaviours PortOS
// leans on are kept exactly:
//
// - A handler's returned promise that rejects is forwarded to `next(err)`, so
//   route handlers need no try/catch (root AGENTS.md "Error handling").
// - Four-argument functions are error handlers; they are skipped while there
//   is no error, and other handlers are skipped while there is one.
// - Matching is case-insensitive with an optional trailing slash; `use()`
//   matches a path prefix on a segment boundary and strips it from `req.url`
//   (restored afterwards), extending `req.baseUrl`.
// - A malformed `%` escape in a param fails the request with a 400 URIError.
// - `router.param(name, fn)` runs once per distinct value per request.
// - HEAD falls back to GET routes; an unanswered OPTIONS gets an `Allow` reply.
//
// `router.stack` keeps router's layer shape (`handle`, `name`, `route` with
// `path`, `methods` and its own `stack`) for code that inspects routes.
// -----------------------------------------------------------------------------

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
