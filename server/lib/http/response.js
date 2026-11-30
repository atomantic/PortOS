/**
 * The response prototype: `status`, `set`, `type`, `send`, `json`, `sendStatus`, `redirect`, `attachment`, `download`, `sendFile` and friends.
 *
 * Ported from express 5.3.0 `lib/response.js` (MIT, see LICENSE.upstream).
 * `send` keeps Express's framing exactly: `Content-Length`, a weak ETag from
 * the app's `etag fn`, 304 when the request is fresh, no body for HEAD, 204 or
 * 304, and `charset=utf-8` added to text Content-Types. View rendering,
 * cookies, JSONP and `res.format` are not implemented (PortOS uses none).
 */

import { ServerResponse } from 'node:http';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import { createContentDisposition } from './contentDisposition.js';
import { escapeHtml } from './htmlDocument.js';
import { statusMessage } from './httpErrors.js';
import { acceptsType, setCharset } from './mediaType.js';
import { contentType } from './mimeTypes.js';
import { onFinished } from './onFinished.js';
import { encodeUrl } from './requestUrl.js';
import { sendFileStream } from './staticFiles.js';

const response = Object.create(ServerResponse.prototype);

response.status = function status(code) {
  if (!Number.isInteger(code)) {
    throw new TypeError(`Invalid status code: ${JSON.stringify(code)}. Status code must be an integer.`);
  }
  if (code < 100 || code > 999) {
    throw new RangeError(`Invalid status code: ${JSON.stringify(code)}. Status code must be greater than 99 and less than 1000.`);
  }
  this.statusCode = code;
  return this;
};

response.send = function send(body) {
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

response.json = function json(obj) {
  const app = this.app;
  const body = stringify(obj, app.get('json replacer'), app.get('json spaces'), app.get('json escape'));
  if (!this.get('Content-Type')) this.set('Content-Type', 'application/json');
  return this.send(body);
};

response.sendStatus = function sendStatus(statusCode) {
  const body = statusMessage(statusCode) || String(statusCode);
  this.status(statusCode);
  this.type('txt');
  return this.send(body);
};

response.type = function type(value) {
  const ct = value.indexOf('/') === -1 ? (contentType(value) || 'application/octet-stream') : value;
  return this.set('Content-Type', ct);
};
response.contentType = response.type;

response.set = function set(field, val) {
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
response.header = response.set;

response.get = function get(field) {
  return this.getHeader(field);
};

response.append = function append(field, val) {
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
response.vary = function vary(field) {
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

response.location = function location(url) {
  return this.set('Location', encodeUrl(url));
};

response.redirect = function redirect(...args) {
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

response.attachment = function attachment(filename) {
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

response.sendFile = function sendFile(path, options, callback) {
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

response.download = function download(path, filename, options, callback) {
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

export default response;
