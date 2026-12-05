/**
 * Request body middleware for the HTTP framework: `json()` and `raw()` with size limits, inflation and charset decoding.
 *
 * Ported from body-parser 2.4.0 (`lib/read.js`, `lib/types/json.js`,
 * `lib/types/raw.js`), raw-body 3.0.2 and bytes 3.1.2 (MIT, see
 * LICENSE.upstream). Errors keep body-parser's shape because PortOS's error
 * middleware turns their `status` into the response: `entity.too.large` 413,
 * `entity.parse.failed` 400, `charset.unsupported` / `encoding.unsupported`
 * 415, `request.aborted` 400, each with body-parser's message and fields.
 *
 * The size limit applies to the decompressed bytes of a gzip, deflate, br (or
 * zstd, where Node has it) body. Text is decoded with `TextDecoder` instead of
 * iconv-lite: UTF-8, UTF-16LE/BE and BOM-sniffed UTF-16 decode as before, while
 * UTF-32 and UTF-7 JSON now get 415 (a deliberate difference, pinned in
 * `http.test.js`). There is no urlencoded parser.
 */

import { createHttpError, hasBody, isFinished, parseContentType, typeIs } from './protocol.js';
import { watchBodyIdle } from './bodyIdleTimeout.js';
import { drainRefusedBody } from './refusedBodyDrain.js';

// Node built-ins come from process.getBuiltinModule (see protocol.js).
const zlib = process.getBuiltinModule('node:zlib');

const BYTE_UNITS = { b: 1, kb: 1 << 10, mb: 1 << 20, gb: 1 << 30, tb: 1024 ** 4, pb: 1024 ** 5 };
const BYTES_REGEXP = /^((-|\+)?(\d+(?:\.\d+)?)) *(kb|mb|gb|tb|pb)$/i;

/** The `bytes` package's parser: `'55mb'` / `'64kb'` / `'10b'` / a number to bytes, or null when invalid. */
function parseBytes(val) {
  if (typeof val === 'number' && !Number.isNaN(val)) return val;
  if (typeof val !== 'string') return null;
  const results = BYTES_REGEXP.exec(val);
  const floatValue = results ? Number.parseFloat(results[1]) : Number.parseInt(val, 10);
  const unit = results ? results[4].toLowerCase() : 'b';
  if (Number.isNaN(floatValue)) return null;
  return Math.floor(BYTE_UNITS[unit] * floatValue);
}

function normalizeOptions(options, defaultType) {
  const inflate = options?.inflate !== false;
  const limit = options?.limit === undefined || options?.limit === null ? 102400 : parseBytes(options.limit);
  const type = options?.type || defaultType;
  const verify = options?.verify || false;
  const defaultCharset = options?.defaultCharset || 'utf-8';
  if (limit === null) throw new TypeError(`option limit "${String(options.limit)}" is invalid`);
  if (verify !== false && typeof verify !== 'function') throw new TypeError('option verify must be function');
  const shouldParse = typeof type !== 'function' ? (req) => typeIs(req, type) : type;
  return { inflate, limit, verify, defaultCharset, shouldParse };
}

// --- Text decoding -----------------------------------------------------------

const textDecoder = (label) => {
  const decoder = new TextDecoder(label);
  return { write: (chunk) => decoder.decode(chunk, { stream: true }), end: () => decoder.decode() };
};

// iconv-lite's `utf-16`: a BOM picks the byte order, otherwise whichever order
// has more ASCII-looking code units in the first 100, little-endian on a tie.
function detectUtf16(bufs) {
  let le = 0;
  let be = 0;
  let units = 0;
  const bytes = Buffer.concat(bufs);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  for (let i = 0; i + 1 < bytes.length && units < 100; i += 2, units++) {
    if (bytes[i] === 0 && bytes[i + 1] !== 0) be++;
    if (bytes[i] !== 0 && bytes[i + 1] === 0) le++;
  }
  return be > le ? 'utf-16be' : 'utf-16le';
}

function utf16Decoder() {
  let decoder = null;
  const pending = [];
  let pendingLength = 0;
  const start = () => {
    decoder = textDecoder(detectUtf16(pending));
    const text = pending.map((buf) => decoder.write(buf)).join('');
    pending.length = 0;
    return text;
  };
  return {
    write(chunk) {
      if (decoder) return decoder.write(chunk);
      pending.push(chunk);
      pendingLength += chunk.length;
      return pendingLength < 16 ? '' : start();
    },
    end() {
      if (decoder) return decoder.end();
      return start() + decoder.end();
    },
  };
}

const DECODERS = {
  utf8: () => textDecoder('utf-8'),
  utf16le: () => textDecoder('utf-16le'),
  utf16be: () => textDecoder('utf-16be'),
  utf16: utf16Decoder,
};

/** A streaming decoder for a charset name, or null when it is not one the framework decodes. */
function getDecoder(encoding) {
  const factory = DECODERS[String(encoding).toLowerCase().replace(/[^0-9a-z]/g, '')];
  return factory ? factory() : null;
}

// --- raw-body ------------------------------------------------------------------

function readStream(stream, { encoding, length, limit, req }, callback) {
  let complete = false;
  let sync = true;
  let received = 0;
  let decoder = null;
  let buffer;
  let stopIdle;

  const cleanup = () => {
    stopIdle?.();
    if (stream !== req) req.off('aborted', onAborted);
    buffer = null;
    stream.removeListener('aborted', onAborted);
    stream.removeListener('data', onData);
    stream.removeListener('end', onEnd);
    stream.removeListener('error', onEnd);
    stream.removeListener('close', cleanup);
  };

  function done(err, body) {
    complete = true;
    const invoke = () => {
      cleanup();
      if (err) {
        stream.unpipe?.();
        stream.pause?.();
      }
      callback(err, body);
    };
    if (sync) process.nextTick(invoke);
    else invoke();
  }

  function onAborted() {
    if (complete) return;
    done(createHttpError(400, 'request aborted', { code: 'ECONNABORTED', expected: length, length, received, type: 'request.aborted' }));
  }

  function onData(chunk) {
    if (complete) return;
    received += chunk.length;
    if (limit !== null && received > limit) done(createHttpError(413, 'request entity too large', { limit, received, type: 'entity.too.large' }));
    else if (decoder) buffer += decoder.write(chunk);
    else buffer.push(chunk);
  }

  function onEnd(err) {
    if (complete) return;
    if (err) return done(err);
    if (length !== null && received !== length) {
      done(createHttpError(400, 'request size did not match content length', { expected: length, length, received, type: 'request.size.invalid' }));
    } else {
      done(null, decoder ? buffer + (decoder.end() || '') : Buffer.concat(buffer));
    }
  }

  if (limit !== null && length !== null && length > limit) {
    return done(createHttpError(413, 'request entity too large', { expected: length, length, limit, type: 'entity.too.large' }));
  }
  const state = stream._readableState;
  if (stream._decoder || (state && (state.encoding || state.decoder))) {
    return done(createHttpError(500, 'stream encoding should not be set', { type: 'stream.encoding.set' }));
  }
  if (typeof stream.readable !== 'undefined' && !stream.readable) {
    return done(createHttpError(500, 'stream is not readable', { type: 'stream.not.readable' }));
  }
  if (encoding) {
    decoder = getDecoder(encoding);
    if (!decoder) return done(createHttpError(415, 'specified encoding unsupported', { encoding, type: 'encoding.unsupported' }));
  }
  buffer = decoder ? '' : [];
  stopIdle = watchBodyIdle(req, done);
  if (stream !== req) req.once('aborted', onAborted);
  stream.on('aborted', onAborted);
  stream.on('close', cleanup);
  stream.on('data', onData);
  stream.on('end', onEnd);
  stream.on('error', onEnd);
  sync = false;
}

/** Read a whole stream (raw-body's contract): a Buffer, or a string when `encoding` is set; errors carry raw-body's types. */
function readRawBody(stream, { encoding = null, length, limit, req }, callback) {
  const parsedLimit = parseBytes(limit);
  const parsedLength = length != null && !Number.isNaN(Number(length)) ? Number.parseInt(length, 10) : null;
  readStream(stream, { encoding, length: parsedLength, limit: parsedLimit, req }, callback);
}

// --- body-parser read ------------------------------------------------------------

const hasZstandardSupport = 'createZstdDecompress' in zlib;

function createDecompressionStream(encoding) {
  switch (encoding) {
    case 'deflate':
      return zlib.createInflate();
    case 'gzip':
      return zlib.createGunzip();
    case 'br':
      return zlib.createBrotliDecompress();
    case 'zstd':
      if (hasZstandardSupport) return zlib.createZstdDecompress();
  }
  throw createHttpError(415, `unsupported content encoding "${encoding}"`, { encoding, type: 'encoding.unsupported' });
}

function getCharset(req) {
  const header = req.headers['content-type'];
  if (!header) return undefined;
  return parseContentType(header).parameters.charset?.toLowerCase();
}

function decodeWhole(body, encoding) {
  const decoder = getDecoder(encoding);
  return decoder.write(body) + decoder.end();
}

function read(req, res, next, parse, options) {
  if (isFinished(req)) {
    next();
    return;
  }
  if (!('body' in req)) req.body = undefined;
  if (!hasBody(req) || !options.shouldParse(req)) {
    next();
    return;
  }

  let encoding = null;
  if (options.skipCharset !== true) {
    encoding = getCharset(req) || options.defaultCharset;
    if (options.isValidCharset && !options.isValidCharset(encoding)) {
      next(createHttpError(415, `unsupported charset "${encoding.toUpperCase()}"`, { charset: encoding, type: 'charset.unsupported' }));
      return;
    }
  }
  const { verify } = options;
  if (verify && encoding !== null && !getDecoder(encoding)) {
    next(createHttpError(415, `unsupported charset "${encoding.toUpperCase()}"`, { charset: encoding.toLowerCase(), type: 'charset.unsupported' }));
    return;
  }

  let length;
  let stream;
  try {
    const contentEncoding = (req.headers['content-encoding'] || 'identity').toLowerCase();
    if (options.inflate === false && contentEncoding !== 'identity') {
      throw createHttpError(415, 'content encoding unsupported', { encoding: contentEncoding, type: 'encoding.unsupported' });
    }
    if (contentEncoding === 'identity') {
      length = req.headers['content-length'];
      stream = req;
    } else {
      stream = createDecompressionStream(contentEncoding);
      req.pipe(stream);
    }
  } catch (err) {
    next(err);
    return;
  }

  readRawBody(stream, { req, length, encoding: verify ? null : encoding, limit: options.limit }, (error, body) => {
    if (error) {
      const wrapped = error.type === 'encoding.unsupported'
        ? createHttpError(415, `unsupported charset "${encoding.toUpperCase()}"`, { charset: encoding.toLowerCase(), type: 'charset.unsupported' })
        : createHttpError(400, error);
      if (stream !== req) {
        req.unpipe();
        stream.destroy();
      }
      // A refusal must reach the client even when it has more body to send.
      drainRefusedBody(req, res);
      next(wrapped);
      return;
    }
    if (stream !== req) {
      req.unpipe(stream);
      stream.on('error', () => {});
      stream.destroy();
      req.resume();
    }
    if (verify) {
      try {
        verify(req, res, body, encoding);
      } catch (err) {
        next(createHttpError(403, err, { body, type: err.type || 'entity.verify.failed' }));
        return;
      }
    }
    let str = body;
    try {
      str = typeof body !== 'string' && encoding !== null ? decodeWhole(body, encoding) : body;
      req.body = parse(str, encoding);
    } catch (err) {
      next(createHttpError(400, err, { body: str, type: err.type || 'entity.parse.failed' }));
      return;
    }
    next();
  });
}

// --- json ------------------------------------------------------------------------

const FIRST_NON_WHITESPACE_REGEXP = /^[\x20\x09\x0a\x0d]*([^\x20\x09\x0a\x0d]|$)/;
const JSON_SYNTAX_CHAR = '#';
const JSON_SYNTAX_REGEXP = /#+/g;

function normalizeJsonSyntaxError(error, obj) {
  for (const key of Object.getOwnPropertyNames(error)) {
    if (key !== 'stack' && key !== 'message') delete error[key];
  }
  error.stack = obj.stack.replace(error.message, obj.message);
  error.message = obj.message;
  return error;
}

// The message JSON.parse gives for the first character, without echoing the
// rest of the body: everything after it is masked with `#` for the parse and
// put back in the message.
function createStrictSyntaxError(str, char) {
  const index = str.indexOf(char);
  let partial = '';
  if (index !== -1) partial = str.substring(0, index) + JSON_SYNTAX_CHAR.repeat(str.length - index);
  try {
    JSON.parse(partial);
    throw new SyntaxError('strict violation');
  } catch (e) {
    return normalizeJsonSyntaxError(e, {
      message: e.message.replace(JSON_SYNTAX_REGEXP, (placeholder) => str.substring(index, index + placeholder.length)),
      stack: e.stack,
    });
  }
}

function createJsonParser(options) {
  const reviver = options?.reviver;
  const strict = options?.strict !== false;
  return (body) => {
    if (body.length === 0) return {};
    if (strict && body[0] !== '{' && body[0] !== '[') {
      const match = FIRST_NON_WHITESPACE_REGEXP.exec(body);
      const first = match?.[1] ? match[1] : undefined;
      if (first !== '{' && first !== '[') throw createStrictSyntaxError(body, first);
    }
    try {
      return JSON.parse(body, reviver);
    } catch (e) {
      throw normalizeJsonSyntaxError(e, { message: e.message, stack: e.stack });
    }
  };
}

/** JSON body middleware. Options: `limit` (default 100kb), `strict` (default true: object or array only), `type`, `inflate`, `reviver`, `verify`. */
export function json(options) {
  const normalized = normalizeOptions(options, 'application/json');
  const parse = createJsonParser(options);
  const readOptions = { ...normalized, isValidCharset: (charset) => charset.slice(0, 4) === 'utf-' };
  return function jsonParser(req, res, next) {
    read(req, res, next, parse, readOptions);
  };
}

/** Buffer body middleware. Options: `limit` (default 100kb), `type` (string, list or predicate; default application/octet-stream), `inflate`, `verify`. */
export function raw(options) {
  const readOptions = { ...normalizeOptions(options, 'application/octet-stream'), skipCharset: true };
  return function rawParser(req, res, next) {
    read(req, res, next, (body) => body, readOptions);
  };
}
