/**
 * Pure fail-closed parser and surgical `.gain()` rewriter for simple Strudel
 * `stack(...)` songs in the Music Designer Code panel.
 *
 * Accepted shape (after skipping whitespace and `//` line comments):
 *   - optional leading `setcps(...)` or `setcpm(...)` (with optional `;`)
 *   - one final `stack(arg1, arg2, ...)` expression (optional trailing comma
 *     and optional `;`, no chained methods on `stack` itself)
 *   - each argument is a call chain (`name` or `name(...)` followed by zero or
 *     more `.method(...)` segments) with at most one literal `.gain(NUMBER)`
 *
 * Anything outside that shape returns `{ ok: false }` and never rewrites code.
 */

export const LAYER_GAIN_MIN = 0;
export const LAYER_GAIN_MAX = 1.5;
export const LAYER_GAIN_STEP = 0.01;
export const DEFAULT_LAYER_GAIN = 1;
export const NON_SIMPLE_STACK_MESSAGE = 'This song is not a simple stack, so the mixer will not rewrite it.';

const isWhitespace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
const isIdentStart = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
const isIdentPart = (ch) => isIdentStart(ch) || (ch >= '0' && ch <= '9');

const skipTrivia = (src, start, end = src.length) => {
  let pos = start;
  while (pos < end) {
    if (isWhitespace(src[pos])) {
      pos += 1;
      continue;
    }
    if (src[pos] === '/' && src[pos + 1] === '/') {
      pos += 2;
      while (pos < end && src[pos] !== '\n') pos += 1;
      continue;
    }
    break;
  }
  return pos;
};

const readIdent = (src, start, end = src.length) => {
  if (start >= end || !isIdentStart(src[start])) return null;
  let pos = start + 1;
  while (pos < end && isIdentPart(src[pos])) pos += 1;
  return { name: src.slice(start, pos), start, end: pos };
};

const skipString = (src, start, end = src.length) => {
  const quote = src[start];
  let pos = start + 1;
  let hasInterpolation = false;
  while (pos < end) {
    const ch = src[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (quote === '`' && ch === '$' && src[pos + 1] === '{') {
      hasInterpolation = true;
      const closeAfter = skipBalanced(src, pos + 1, end);
      if (closeAfter === -1) return null;
      pos = closeAfter;
      continue;
    }
    if (ch === quote) {
      return { end: pos + 1, hasInterpolation };
    }
    if (quote !== '`' && (ch === '\n' || ch === '\r')) return null;
    pos += 1;
  }
  return null;
};

const CLOSING_DELIM = { '(': ')', '[': ']', '{': '}' };

const skipBalanced = (src, start, end = src.length) => {
  const open = src[start];
  const expectedClose = CLOSING_DELIM[open];
  if (!expectedClose) return -1;
  let pos = start + 1;
  while (pos < end) {
    const ch = src[pos];
    if (ch === '/' && src[pos + 1] === '/') {
      pos += 2;
      while (pos < end && src[pos] !== '\n') pos += 1;
      continue;
    }
    if (ch === '/' && src[pos + 1] === '*') return -1;
    if (ch === '"' || ch === '\'' || ch === '`') {
      const str = skipString(src, pos, end);
      if (!str) return -1;
      pos = str.end;
      continue;
    }
    if (ch === expectedClose) return pos + 1;
    if (CLOSING_DELIM[ch]) {
      const nested = skipBalanced(src, pos, end);
      if (nested === -1) return -1;
      pos = nested;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') return -1;
    pos += 1;
  }
  return -1;
};

const unescapeString = (raw) => raw.replace(/\\(.)/g, '$1');

const parseStringLiteralArg = (src, start, end) => {
  const litStart = skipTrivia(src, start, end);
  if (litStart >= end) return null;
  const quote = src[litStart];
  if (quote !== '"' && quote !== '\'' && quote !== '`') return null;
  const str = skipString(src, litStart, end);
  if (!str || str.hasInterpolation) return null;
  const after = skipTrivia(src, str.end, end);
  if (after !== end) return null;
  const value = unescapeString(src.slice(litStart + 1, str.end - 1)).trim();
  return value || null;
};

const NUMERIC_LITERAL_RE = /^(?:\d+(?:\.\d*)?|\.\d+)/;

const parseNumberLiteralArg = (src, start, end) => {
  const numStart = skipTrivia(src, start, end);
  if (numStart >= end) return null;
  const match = NUMERIC_LITERAL_RE.exec(src.slice(numStart, end));
  if (!match) return null;
  const numEnd = numStart + match[0].length;
  const after = skipTrivia(src, numEnd, end);
  if (after !== end) return null;
  const value = Number(match[0]);
  if (!Number.isFinite(value)) return null;
  return { value, start: numStart, end: numEnd };
};

const splitStackArgs = (src, start, end) => {
  const args = [];
  let argStart = start;
  let pos = start;
  while (pos < end) {
    const ch = src[pos];
    if (ch === '/' && src[pos + 1] === '/') {
      pos += 2;
      while (pos < end && src[pos] !== '\n') pos += 1;
      continue;
    }
    if (ch === '/' && src[pos + 1] === '*') return null;
    if (ch === '"' || ch === '\'' || ch === '`') {
      const str = skipString(src, pos, end);
      if (!str) return null;
      pos = str.end;
      continue;
    }
    if (CLOSING_DELIM[ch]) {
      const nested = skipBalanced(src, pos, end);
      if (nested === -1) return null;
      pos = nested;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') return null;
    if (ch === ',') {
      args.push({ start: argStart, end: pos });
      pos += 1;
      argStart = pos;
      continue;
    }
    pos += 1;
  }
  const tailStart = skipTrivia(src, argStart, end);
  if (tailStart < end) {
    args.push({ start: argStart, end });
  }
  if (args.length === 0) return null;
  // Reject empty slots such as `stack(, a)` or `stack(a, , b)`.
  for (const arg of args) {
    if (skipTrivia(src, arg.start, arg.end) >= arg.end) return null;
  }
  return args;
};

const parseLayerChain = (src, start, end, index) => {
  let pos = skipTrivia(src, start, end);
  const head = readIdent(src, pos, end);
  if (!head) return null;
  pos = head.end;

  let soundLabel = null;
  const afterHead = skipTrivia(src, pos, end);
  if (afterHead < end && src[afterHead] === '(') {
    const closeAfter = skipBalanced(src, afterHead, end);
    if (closeAfter === -1 || closeAfter > end) return null;
    if (head.name === 's') {
      soundLabel = parseStringLiteralArg(src, afterHead + 1, closeAfter - 1);
    }
    pos = closeAfter;
  }

  let gain = null;
  let chainEnd = pos;

  while (true) {
    const next = skipTrivia(src, pos, end);
    if (next >= end) break;
    if (src[next] !== '.') return null;
    const methodStart = skipTrivia(src, next + 1, end);
    const method = readIdent(src, methodStart, end);
    if (!method) return null;
    const parenStart = skipTrivia(src, method.end, end);
    if (parenStart >= end || src[parenStart] !== '(') return null;
    const closeAfter = skipBalanced(src, parenStart, end);
    if (closeAfter === -1 || closeAfter > end) return null;

    if (method.name === 's') {
      const candidate = parseStringLiteralArg(src, parenStart + 1, closeAfter - 1);
      if (candidate) soundLabel = candidate;
    } else if (method.name === 'gain') {
      if (gain !== null) return null;
      const parsed = parseNumberLiteralArg(src, parenStart + 1, closeAfter - 1);
      if (!parsed) return null;
      gain = parsed;
    }

    pos = closeAfter;
    chainEnd = closeAfter;
  }

  return {
    index,
    label: soundLabel || `Layer ${index + 1}`,
    gain: gain ? gain.value : null,
    gainRange: gain ? { start: gain.start, end: gain.end } : null,
    insertAt: chainEnd,
  };
};

/**
 * Parse a Strudel song into mixer layers when it matches the simple-stack shape.
 * Returns `{ ok: true, empty: false, layers }` or `{ ok: false, empty, layers: [] }`.
 */
export function parseStrudelLayers(code) {
  if (typeof code !== 'string') return { ok: false, empty: true, layers: [] };
  let pos = skipTrivia(code, 0);
  if (pos >= code.length) return { ok: false, empty: true, layers: [] };

  let expr = readIdent(code, pos);
  if (!expr) return { ok: false, empty: false, layers: [] };

  if (expr.name === 'setcps' || expr.name === 'setcpm') {
    const openPos = skipTrivia(code, expr.end);
    if (openPos >= code.length || code[openPos] !== '(') {
      return { ok: false, empty: false, layers: [] };
    }
    const closeAfter = skipBalanced(code, openPos);
    if (closeAfter === -1) return { ok: false, empty: false, layers: [] };
    pos = skipTrivia(code, closeAfter);
    if (code[pos] === ';') pos = skipTrivia(code, pos + 1);
    expr = readIdent(code, pos);
    if (!expr) return { ok: false, empty: false, layers: [] };
  }

  if (expr.name !== 'stack') return { ok: false, empty: false, layers: [] };

  const stackOpen = skipTrivia(code, expr.end);
  if (stackOpen >= code.length || code[stackOpen] !== '(') {
    return { ok: false, empty: false, layers: [] };
  }
  const stackCloseAfter = skipBalanced(code, stackOpen);
  if (stackCloseAfter === -1) return { ok: false, empty: false, layers: [] };

  let tail = skipTrivia(code, stackCloseAfter);
  if (code[tail] === ';') tail = skipTrivia(code, tail + 1);
  if (tail !== code.length) return { ok: false, empty: false, layers: [] };

  const argRanges = splitStackArgs(code, stackOpen + 1, stackCloseAfter - 1);
  if (!argRanges) return { ok: false, empty: false, layers: [] };

  const layers = [];
  for (let i = 0; i < argRanges.length; i += 1) {
    const layer = parseLayerChain(code, argRanges[i].start, argRanges[i].end, i);
    if (!layer) return { ok: false, empty: false, layers: [] };
    layers.push(layer);
  }

  return { ok: true, empty: false, layers };
}

const clampGain = (value) => Math.min(LAYER_GAIN_MAX, Math.max(LAYER_GAIN_MIN, value));

export const formatLayerGain = (value) => clampGain(value).toFixed(2);

/**
 * Surgically rewrite one layer's `.gain(...)` literal (or append `.gain(...)`
 * when absent). Returns the original `code` unchanged when the song does not
 * match the simple-stack shape or the target layer/gain is invalid.
 */
export function setStrudelLayerGain(code, layerIndex, nextGain) {
  if (!Number.isInteger(layerIndex) || typeof nextGain !== 'number' || !Number.isFinite(nextGain)) {
    return code;
  }
  const parsed = parseStrudelLayers(code);
  if (!parsed.ok || layerIndex < 0 || layerIndex >= parsed.layers.length) return code;
  const layer = parsed.layers[layerIndex];
  const formatted = formatLayerGain(nextGain);
  if (layer.gainRange) {
    return `${code.slice(0, layer.gainRange.start)}${formatted}${code.slice(layer.gainRange.end)}`;
  }
  return `${code.slice(0, layer.insertAt)}.gain(${formatted})${code.slice(layer.insertAt)}`;
}
