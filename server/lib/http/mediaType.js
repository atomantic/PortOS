/**
 * Media-type helpers for the HTTP framework: Content-Type parse/format, charset rewriting, type-is matching and Accept negotiation.
 *
 * Ported from content-type 2.1.0, media-typer 1.1.0, type-is 2.1.0 and
 * negotiator 1.0.0 (MIT, see LICENSE.upstream). Only the behaviours PortOS
 * reaches are here: body-parser's `type` option, `res.send`'s charset rewrite,
 * and `res.redirect`'s text/html choice.
 */

import { lookup } from './mimeTypes.js';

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
