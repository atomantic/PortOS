/** Dependency-free source tokens shared by CI planning and test memo analysis. */

const REGEX_PRECEDING_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await']);

// ---------------------------------------------------------------------------
// Tokenizer: lenient enough for JSX prose, strict enough to find every literal.
// ---------------------------------------------------------------------------

// Backticks: pre-install-entrypoints.test.js greps quoted from-specifiers, which a quoted keyword literal would imitate.
const FROM_KEYWORD = `from`;
const IMPORT_KEYWORD = `import`;
const isIdentStart = (c) => /[A-Za-z_$]/.test(c);
const isIdentPart = (c) => /[\w$]/.test(c);

function enclosingParen(tokens, from) {
  let depth = 0;
  for (let i = from; i >= 0; i -= 1) {
    const token = tokens[i];
    if (token.t !== 'p') continue;
    if (token.v === ')') depth += 1;
    if (token.v === '(' && depth-- === 0) return i;
  }
  return -1;
}

function isMember(tokens, i) {
  const before = tokens[i - 1];
  return before?.t === 'p' && ['.', '?.'].includes(before.v);
}

function regexAllowed(tokens) {
  const prev = tokens.at(-1);
  if (!prev) return true;
  // A control-condition close starts a statement, where a regex is valid.
  // Ordinary call/group closes still precede division.
  if (prev.t === 'p' && prev.v === ')') {
    const header = enclosingParen(tokens, tokens.length - 2) - 1;
    return tokens[header]?.t === 'id' && ['if', 'while', 'for', 'with', 'switch', 'catch'].includes(tokens[header].v)
      && !isMember(tokens, header);
  }
  if (prev.t === 'p') return ![']', '}', '++', '--'].includes(prev.v);
  if (prev.t !== 'id' || isMember(tokens, tokens.length - 1)) return false;
  if (prev.v !== 'of') return REGEX_PRECEDING_KEYWORDS.has(prev.v);

  // The contextual separator follows an assignment target inside a for header.
  const before = tokens.at(-2);
  if (before?.t !== 'id' && !(before?.t === 'p' && [')', ']', '}'].includes(before.v))) return false;
  let header = enclosingParen(tokens, tokens.length - 2) - 1;
  if (tokens[header]?.t === 'id' && tokens[header].v === 'await') header -= 1;
  return tokens[header]?.t === 'id' && tokens[header].v === 'for' && !isMember(tokens, header);
}

function unescapeChar(ch) {
  return { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' }[ch] ?? ch ?? '';
}

/**
 * The escape sequence whose backslash is at `src[at]`: `{ text, length }`.
 * `\x2e`, `\u002e` and `\u{2e}` decode to their character (a literal that
 * spells `..` that way is `..`), and a backslash before a line break
 * continues the line.
 */
function readEscape(src, at) {
  const ch = src[at + 1];
  const hex = ch === 'x' ? /^[0-9a-fA-F]{2}/.exec(src.slice(at + 2, at + 4))
    : ch === 'u' ? /^(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})/.exec(src.slice(at + 2, at + 10)) : null;
  if (hex) {
    const code = Number.parseInt(hex[0].replace(/[{}]/g, ''), 16);
    return { text: code <= 0x10ffff ? String.fromCodePoint(code) : '', length: 2 + hex[0].length };
  }
  if (ch === '\r' && src[at + 2] === '\n') return { text: '', length: 3 };
  if (ch === '\n' || ch === '\r') return { text: '', length: 2 };
  return { text: unescapeChar(ch), length: 2 };
}

function readString(src, start) {
  const quote = src[start];
  let text = '';
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\') { const escapeResult = readEscape(src, i); text += escapeResult.text; i += escapeResult.length - 1; continue; }
    if (ch === '\n') return null;
    if (ch === quote) return { text, end: i + 1 };
    text += ch;
  }
  return null;
}

function readRegex(src, start) {
  let inClass = false;
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === '\n') return null;
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '/') {
      let end = i + 1;
      while (end < src.length && /[a-z]/.test(src[end])) end += 1;
      return end;
    }
  }
  return null;
}

/**
 * Tokens of `src`: `{ t: 'id'|'p'|'s'|'n'|'re'|'tpl'|'jsx', v, i }`. Strings decode
 * common escapes; a template literal keeps `quasis` and the recursively
 * tokenized `exprs` of its `${}` holes. Comments vanish. A quote with no
 * partner on its line is JSX prose, and a `/` with no closing partner on its
 * line is division, a `/*` with no partner is prose, and a backtick with no
 * partner before EOF is prose. Throws when a template hole never closes; the
 * caller fails closed on a throw.
 */
export function tokenize(src, proseBackticks = new Set(), { jsx = true } = {}) {
  const out = [];
  let pos = 0;
  const n = src.length;
  // JSX prose has its own lexical context: quotes there cannot start JS
  // strings, but attribute/child expression holes still execute JavaScript.
  // Ambiguous or malformed JSX throws so dependency callers fail closed.
  const scanJsx = (tokens) => {
    const expression = () => {
      tokens.push({ t: 'p', v: '{', i: pos });
      pos += 1;
      scan(tokens, true);
      tokens.push({ t: 'p', v: '}', i: pos - 1 });
    };
    const element = () => {
      const opening = src.slice(pos).match(/^<(?:([A-Za-z][\w:.-]*)|(?=>))/);
      if (!opening) throw new Error('unrecognized JSX opening');
      const name = opening[1] ?? '';
      pos += opening[0].length;
      let opened = false;
      while (pos < n) {
        if (src.startsWith('//', pos)) {
          const end = src.indexOf('\n', pos + 2);
          pos = end < 0 ? n : end + 1;
        } else if (src.startsWith('/*', pos)) {
          const end = src.indexOf('*/', pos + 2);
          if (end < 0) throw new Error('unterminated JSX tag comment');
          pos = end + 2;
        } else if (src[pos] === '"' || src[pos] === "'") {
          const quote = src[pos++];
          const end = src.indexOf(quote, pos);
          if (end < 0) throw new Error('unterminated JSX attribute');
          pos = end + 1;
        } else if (src[pos] === '{') expression();
        else if (src.startsWith('/>', pos)) { pos += 2; return; }
        else if (src[pos] === '>') { pos += 1; opened = true; break; }
        else pos += 1;
      }
      if (!opened) throw new Error('unterminated JSX tag');
      while (pos < n) {
        if (src.startsWith('</', pos)) {
          const closing = src.slice(pos).match(/^<\/([A-Za-z][\w:.-]*)?\s*>/);
          if (!closing || (closing[1] ?? '') !== name) throw new Error('unmatched JSX closing');
          pos += closing[0].length;
          return;
        }
        if (src[pos] === '<') element();
        else if (src[pos] === '{') expression();
        else pos += 1;
      }
      throw new Error('unterminated JSX element');
    };
    const start = pos;
    element();
    tokens.push({ t: 'jsx', i: start });
  };
  const scan = (tokens, stopAtBrace) => {
    let depth = 0;
    while (pos < n) {
      const c = src[pos];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v') { pos += 1; continue; }
      if (c === '/' && src[pos + 1] === '/') {
        const end = src.indexOf('\n', pos);
        pos = end === -1 ? n : end;
        continue;
      }
      if (c === '/' && src[pos + 1] === '*') {
        const end = src.indexOf('*/', pos + 2);
        // No partner anywhere: JSX prose such as `/sdapi/v1/*`, not a comment.
        if (end === -1) { tokens.push({ t: 'p', v: c, i: pos }); pos += 1; continue; }
        pos = end + 2;
        continue;
      }
      // A comma after the first type parameter disambiguates generic arrows
      // in TSX. Plain .ts assertions/generics use the caller's non-JSX mode.
      if (jsx && c === '<' && /^<(?:[A-Za-z]|>)/.test(src.slice(pos))
        && !/^<[A-Za-z_$][\w$]*\s*,/.test(src.slice(pos))
        && (regexAllowed(tokens) || (tokens.at(-1)?.v === 'default'
          && !['.', '?.'].includes(tokens.at(-2)?.v)))) {
        scanJsx(tokens);
        continue;
      }
      if (c === '\'' || c === '"') {
        const value = readString(src, pos);
        if (value === null) { tokens.push({ t: 'p', v: c, i: pos }); pos += 1; continue; }
        tokens.push({ t: 's', v: value.text, i: pos });
        pos = value.end;
        continue;
      }
      if (c === '`' && proseBackticks.has(pos)) { tokens.push({ t: 'p', v: c, i: pos }); pos += 1; continue; }
      if (c === '`') {
        const start = pos;
        pos += 1;
        const quasis = [];
        const exprs = [];
        let quasi = '';
        for (;;) {
          if (pos >= n) throw Object.assign(new Error('unterminated template literal'), { prose: start });
          const ch = src[pos];
          if (ch === '\\') { const escapeResult = readEscape(src, pos); quasi += escapeResult.text; pos += escapeResult.length; continue; }
          if (ch === '`') { pos += 1; break; }
          if (ch === '$' && src[pos + 1] === '{') {
            quasis.push(quasi);
            quasi = '';
            pos += 2;
            const inner = [];
            scan(inner, true);
            exprs.push(inner);
            continue;
          }
          quasi += ch;
          pos += 1;
        }
        quasis.push(quasi);
        tokens.push({ t: 'tpl', quasis, exprs, i: start });
        continue;
      }
      if (c === '/' && regexAllowed(tokens)) {
        const end = readRegex(src, pos);
        if (end !== null) { tokens.push({ t: 're', v: src.slice(pos, end), i: pos }); pos = end; continue; }
      }
      if (isIdentStart(c)) {
        let end = pos + 1;
        while (end < n && isIdentPart(src[end])) end += 1;
        tokens.push({ t: 'id', v: src.slice(pos, end), i: pos });
        pos = end;
        continue;
      }
      if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[pos + 1] || ''))) {
        let end = pos + 1;
        while (end < n && /[\w.]/.test(src[end])) end += 1;
        tokens.push({ t: 'n', v: src.slice(pos, end), i: pos });
        pos = end;
        continue;
      }
      if (stopAtBrace) {
        if (c === '{') depth += 1;
        else if (c === '}') {
          if (depth === 0) { pos += 1; return; }
          depth -= 1;
        }
      }
      const three = src.slice(pos, pos + 3);
      const two = src.slice(pos, pos + 2);
      if (three === '...') { tokens.push({ t: 'p', v: three, i: pos }); pos += 3; continue; }
      if (['=>', '?.', '++', '--'].includes(two)) { tokens.push({ t: 'p', v: two, i: pos }); pos += 2; continue; }
      tokens.push({ t: 'p', v: c, i: pos });
      pos += 1;
    }
    if (stopAtBrace) throw new Error('unterminated template expression');
  };
  try {
    scan(out, false);
  } catch (error) {
    // A backtick with no partner before EOF is JSX prose; rescan with it demoted (bounded).
    if (error.prose === undefined || proseBackticks.size >= 32) throw error;
    return tokenize(src, new Set([...proseBackticks, error.prose]), { jsx });
  }
  return out;
}

/** Static `import`/`export … from` specifiers, from tokens (comments and strings cannot fake one). */
export function staticEdges(tokens, match) {
  const specs = [];
  const isDotted = (i) => tokens[i - 1]?.t === 'p' && (tokens[i - 1].v === '.' || tokens[i - 1].v === '?.');
  const fromSpec = (i) => {
    for (let j = i; j < tokens.length - 1; j += 1) {
      if (tokens[j].t === 'p' && tokens[j].v === ';') return null;
      if (tokens[j].t === 'id' && tokens[j].v === FROM_KEYWORD && tokens[j + 1].t === 's') return tokens[j + 1].v;
    }
    return null;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.t !== 'id' || isDotted(i)) continue;
    const next = tokens[i + 1];
    if (token.v === IMPORT_KEYWORD) {
      if (!next || (next.t === 'p' && next.v === '(') || (next.t === 'p' && next.v === '.')) continue;
      if (next.t === 's') { specs.push(next.v); continue; }
      const spec = fromSpec(i + 1);
      if (spec !== null) specs.push(spec);
      continue;
    }
    if (token.v === 'export' && next?.t === 'p' && (next.v === '*' || next.v === '{')) {
      const after = next.v === '{' ? (match[i + 1] ?? i + 1) + 1 : i + 2;
      const spec = fromSpec(after);
      if (spec !== null) specs.push(spec);
    }
  }
  return specs;
}

// Vitest calls that name a module by specifier; `importActual`/`importMock` load it.
const MOCK_METHODS = new Set(['mock', 'doMock', 'unmock', 'importActual', 'importMock']);

const literalArgument = (token) => (token?.t === 's' ? token.v
  : token?.t === 'tpl' && token.exprs.length === 0 ? token.quasis[0] : null);

// new URL('<path>', import.meta.url)
const ASSET_URL_TOKENS = [
  [1, 'id', 'URL'], [2, 'p', '('], [4, 'p', ','], [5, 'id', IMPORT_KEYWORD],
  [6, 'p', '.'], [7, 'id', 'meta'], [8, 'p', '.'], [9, 'id', 'url'], [10, 'p', ')'],
];

// Both a local binding and an immediately called createRequire return a loader.
function literalRequires(tokens) {
  const names = new Set(['require']);
  const calls = [];
  const factories = new Set();
  const open = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.t === 'id' && token.v === 'createRequire' && !isMember(tokens, i)
      && tokens[i + 1]?.v === '(') {
      factories.add(i + 1);
      if (tokens[i - 1]?.v === '=' && tokens[i - 2]?.t === 'id') names.add(tokens[i - 2].v);
    }
    if (token.t !== 'p') continue;
    if (token.v === '(') open.push(i);
    if (token.v === ')' && factories.has(open.pop())) calls.push(i + 1);
    if (token.v === '(' && tokens[i - 1]?.t === 'id' && !isMember(tokens, i - 1)) calls.push(i);
  }
  return calls.flatMap((i) => {
    if (tokens[i]?.t !== 'p' || tokens[i].v !== '(' || (tokens[i - 1]?.v !== ')' && !names.has(tokens[i - 1]?.v))) return [];
    const literal = literalArgument(tokens[i + 1]);
    const comma = tokens[i + 2]?.t === 'p' && tokens[i + 2].v === ',';
    const end = tokens[i + (comma ? 3 : 2)];
    return literal?.startsWith('.') && end?.t === 'p' && end.v === ')' ? [literal] : [];
  });
}

/**
 * Static and deferred ES imports, including executable template expressions,
 * plus the literal specifiers of `vi.mock`-family calls (`mocked`). Opt in
 * to relative URL constructors or literal CommonJS loads with the corresponding flags.
 */
export function moduleImports(src, { jsx = true, includeAssetUrls = false, includeRequires = false } = {}) {
  const tokens = tokenize(src, new Set(), { jsx });
  const statics = [];
  const deferred = [];
  const mocked = [];
  const assetUrls = [];
  const requires = [];
  const scanRequires = includeRequires && /\b(?:require|createRequire)\b/.test(src);
  let computed = false;
  const scan = (stream) => {
    // Static declarations do not nest inside an expression; their braces only
    // delimit the import/export list, so no general bracket table is needed.
    const match = [];
    const stack = [];
    stream.forEach((token, i) => {
      if (token.t !== 'p') return;
      if (token.v === '{') stack.push(i);
      if (token.v === '}' && stack.length) match[stack.pop()] = i;
    });
    statics.push(...staticEdges(stream, match));
    if (scanRequires) requires.push(...literalRequires(stream));
    for (let i = 0; i < stream.length; i += 1) {
      const token = stream[i];
      if (token.t === 'tpl') {
        token.exprs.forEach(scan);
        continue;
      }
      const member = stream[i - 1]?.t === 'p' && ['.', '?.'].includes(stream[i - 1].v);
      if (!member && token.t === 'id' && token.v === 'vi' && stream[i + 1]?.t === 'p' && stream[i + 1].v === '.'
        && stream[i + 2]?.t === 'id' && MOCK_METHODS.has(stream[i + 2].v) && stream[i + 3]?.v === '(') {
        const literal = literalArgument(stream[i + 4]);
        if (literal !== null) mocked.push(literal);
        continue;
      }
      if (includeAssetUrls && !member && token.t === 'id' && token.v === 'new') {
        const argument = stream[i + 3];
        if (argument?.t === 's' && ASSET_URL_TOKENS.every(([offset, type, value]) => {
          const part = stream[i + offset];
          return part?.t === type && part.v === value;
        })) assetUrls.push(argument.v);
      }
      if (member || token.t !== 'id' || token.v !== IMPORT_KEYWORD || stream[i + 1]?.v !== '(') continue;
      const literal = literalArgument(stream[i + 2]);
      const end = stream[i + 3];
      if (literal === null || end?.t !== 'p' || ![')', ','].includes(end.v)) computed = true;
      else deferred.push(literal);
    }
  };
  scan(tokens);
  return { statics, deferred, mocked, computed, ...(includeAssetUrls && { assetUrls }), ...(includeRequires && { requires }) };
}

// Vitest registry calls that can hand a suite the real module behind a mock, or replace its mock later.
const MOCK_ESCAPES = new Set(['doMock', 'unmock', 'doUnmock', 'importActual', 'importMock']);
export const MOCK_CALL_RE = /\b(?:mock|doMock|unmock|doUnmock|importActual|importMock)\b/;

/**
 * Every Vitest module-registry call in `src`, for a selector that wants to
 * know which modules a suite can never load: `{ calls, opaque }`.
 *
 * A call is `{ method, spec, sealed }`. `sealed` marks `vi.mock('<literal>',
 * () => …)`: the call is hoisted above every import and its parameterless
 * arrow cannot receive `importOriginal`, so the real module stays unloaded.
 * `opaque` is true when a call names its module by an expression, or an escape
 * appears in any other shape (destructured, aliased), since it may name any module.
 */
export function moduleMockCalls(src, { jsx = true } = {}) {
  const calls = [];
  let opaque = false;
  const scan = (stream) => stream.forEach((token, i) => {
    if (token.t === 'tpl') { token.exprs.forEach(scan); return; }
    if (token.t !== 'id' || (token.v !== 'mock' && !MOCK_ESCAPES.has(token.v))) return;
    const punct = (offset, value) => stream[i + offset]?.t === 'p' && stream[i + offset].v === value;
    const viMember = punct(-1, '.') && stream[i - 2]?.t === 'id' && stream[i - 2].v === 'vi';
    const isCall = viMember && punct(1, '(');
    if (token.v === 'mock' && !isCall) return;
    const spec = isCall ? literalArgument(stream[i + 2]) : null;
    if (spec === null || !(punct(3, ',') || punct(3, ')'))) { opaque = true; return; }
    const arrow = stream[i + 4]?.t === 'id' && stream[i + 4].v === 'async' ? 5 : 4;
    const sealed = token.v === 'mock' && punct(3, ',') && punct(arrow, '(') && punct(arrow + 1, ')') && punct(arrow + 2, '=>');
    calls.push({ method: token.v, spec, sealed });
  });
  scan(tokenize(src, new Set(), { jsx }));
  return { calls, opaque };
}
