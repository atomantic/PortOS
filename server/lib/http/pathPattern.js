/**
 * Route path patterns (`:name`, `*name`, `{optional}` groups, `\` escapes) compiled to matchers with path-to-regexp 8 semantics.
 *
 * Ported from path-to-regexp 8.4.2 `parse`, `pathToRegexp` and `match` (MIT,
 * see LICENSE.upstream). Syntax path-to-regexp 8 rejects (a bare `*`, `?`, `+`,
 * `(`, an unnamed or unterminated parameter) throws a `PathError` when the
 * route is registered, with the same message, so a pattern that worked under
 * Express 5 still works and one that failed still fails at boot. A wildcard
 * captures an array of segments.
 */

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
export function matchPattern(path, options = {}) {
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
