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

const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'with']);
const DECL_KEYWORDS = new Set(['const', 'let', 'var']);
const PREV_CONTINUATION_OPS = new Set([
  '.', '?.', ',', '=>', '(', '[', '{', '=', '?', ':', '+', '-', '*', '/', '%', '&', '|', '^', '<', '>', '!', '~',
]);
const PREV_CONTINUATION_WORDS = new Set(['return', 'await', 'yield', 'typeof', 'void', 'new', 'delete', 'throw', 'in', 'instanceof', 'of', 'case', 'else']);
const NEXT_CONTINUATION_OPS = new Set([
  '.', '?.', '?', ':', '(', '[', '+', '-', '*', '/', '%', '=', '&', '|', '^', '<', '>',
]);
const NEXT_CONTINUATION_WORDS = new Set(['in', 'instanceof']);

function buildBracketMap(stream) {
  const closeOf = new Map();
  const stack = [];
  for (let i = 0; i < stream.length; i += 1) {
    const token = stream[i];
    if (token.t !== 'p') continue;
    if (token.v === '(' || token.v === '[' || token.v === '{') stack.push(i);
    else if ((token.v === ')' || token.v === ']' || token.v === '}') && stack.length > 0) {
      closeOf.set(stack.pop(), i);
    }
  }
  return closeOf;
}

// Only createRequire calls anchored to the importing file resolve relative to
// the importer's directory. Re-anchored loaders (e.g. `new URL('../package.json',
// import.meta.url)` or `join(root, 'server', 'package.json')`) intentionally
// resolve elsewhere and must be skipped.
function isImporterAnchoredCreateRequire(stream, openIdx, closeIdx) {
  if (closeIdx === undefined) return false;
  let end = closeIdx;
  if (end > openIdx + 1 && stream[end - 1].t === 'p' && stream[end - 1].v === ',') end -= 1;
  const len = end - openIdx - 1;
  if (len === 1) return stream[openIdx + 1].t === 'id' && stream[openIdx + 1].v === '__filename';
  if (len === 5) {
    return stream[openIdx + 1].t === 'id' && stream[openIdx + 1].v === IMPORT_KEYWORD
      && stream[openIdx + 2].t === 'p' && stream[openIdx + 2].v === '.'
      && stream[openIdx + 3].t === 'id' && stream[openIdx + 3].v === 'meta'
      && stream[openIdx + 4].t === 'p' && stream[openIdx + 4].v === '.'
      && stream[openIdx + 5].t === 'id' && (stream[openIdx + 5].v === 'url' || stream[openIdx + 5].v === 'filename');
  }
  return false;
}

function isSingleArgLiteral(stream, openIdx) {
  const literal = literalArgument(stream[openIdx + 1]);
  if (!literal?.startsWith('.')) return null;
  const comma = stream[openIdx + 2]?.t === 'p' && stream[openIdx + 2].v === ',';
  const end = stream[openIdx + (comma ? 3 : 2)];
  return end?.t === 'p' && end.v === ')' ? literal : null;
}

function skipBalancedTo(stream, from, end, closeOf, stopValues) {
  let i = from;
  while (i < end) {
    const token = stream[i];
    if (token.t === 'p') {
      if (stopValues.includes(token.v)) return i;
      if (token.v === '(' || token.v === '[' || token.v === '{') {
        const close = closeOf.get(i);
        i = close !== undefined ? close + 1 : i + 1;
        continue;
      }
    }
    i += 1;
  }
  return end;
}

function extractBindingNames(stream, start, end, closeOf, inObject = false) {
  const names = [];
  let i = start;
  while (i < end) {
    const token = stream[i];
    if (token.t === 'p') {
      if (token.v === ',' || token.v === '...') { i += 1; continue; }
      if (token.v === '=') {
        i = skipBalancedTo(stream, i + 1, end, closeOf, [',']);
        continue;
      }
      if (token.v === ':' && !inObject) {
        i = skipBalancedTo(stream, i + 1, end, closeOf, [',', '=']);
        continue;
      }
      if (token.v === '{' || token.v === '[') {
        const close = closeOf.get(i);
        if (close !== undefined && close < end) {
          names.push(...extractBindingNames(stream, i + 1, close, closeOf, token.v === '{'));
          i = close + 1;
          continue;
        }
      }
      i += 1;
      continue;
    }
    if (token.t === 'id') {
      if (inObject && stream[i + 1]?.t === 'p' && stream[i + 1].v === ':') {
        i += 2;
        continue;
      }
      names.push(token.v);
    }
    i += 1;
  }
  return names;
}

function isControlHeaderParen(stream, openIdx) {
  const before = stream[openIdx - 1];
  if (before?.t === 'id' && CONTROL_HEADER_KEYWORDS.has(before.v) && !isMember(stream, openIdx - 1)) return true;
  if (before?.t === 'id' && before.v === 'await' && stream[openIdx - 2]?.t === 'id' && stream[openIdx - 2].v === 'for'
    && !isMember(stream, openIdx - 2)) return true;
  return false;
}

function hasLineBreakBetween(src, prev, next) {
  return Boolean(src && prev && next && prev.i !== undefined && next.i !== undefined
    && src.slice(prev.i, next.i).includes('\n'));
}

function isLineBreakTerminating(src, prev, next) {
  if (!hasLineBreakBetween(src, prev, next)) return false;
  if (prev.t === 'p' && PREV_CONTINUATION_OPS.has(prev.v)) return false;
  if (prev.t === 'id' && PREV_CONTINUATION_WORDS.has(prev.v)) return false;
  if (next.t === 'p' && NEXT_CONTINUATION_OPS.has(next.v)) return false;
  if (next.t === 'id' && NEXT_CONTINUATION_WORDS.has(next.v)) return false;
  return true;
}

// Extract relative literal specifiers from ordinary `require()`, importer-anchored
// `createRequire()` (bound or immediate), and single-argument `.resolve()` calls,
// while skipping re-anchored loaders, `.resolve()` with custom options/paths, and
// lexically shadowed `require`/loader bindings.
function literalRequires(tokens, src = '') {
  const found = [];
  const scopes = [{ kind: 'root', vars: new Map([['require', true]]), decl: null }];

  const lookup = (name) => {
    for (let s = scopes.length - 1; s >= 0; s -= 1) {
      if (scopes[s].vars.has(name)) return scopes[s].vars.get(name);
    }
    return undefined;
  };
  const declare = (name, isLoader) => {
    scopes.at(-1).vars.set(name, isLoader);
  };
  const assign = (name, isLoader) => {
    for (let s = scopes.length - 1; s >= 0; s -= 1) {
      if (scopes[s].vars.has(name)) {
        scopes[s].vars.set(name, isLoader);
        return;
      }
    }
    scopes.at(-1).vars.set(name, isLoader);
  };

  const isUninvokedAnchoredFactory = (stream, idx, closeOf) => {
    if (stream[idx]?.t !== 'id' || stream[idx].v !== 'createRequire' || isMember(stream, idx)) return false;
    if (stream[idx + 1]?.t !== 'p' || stream[idx + 1].v !== '(') return false;
    const close = closeOf.get(idx + 1);
    if (!isImporterAnchoredCreateRequire(stream, idx + 1, close)) return false;
    const after = stream[close + 1];
    // `const mod = createRequire(import.meta.url)('./x')` binds the loaded module, not a loader.
    if (after?.t === 'p' && (after.v === '(' || after.v === '.' || after.v === '?.')) return false;
    return true;
  };

  const walk = (stream) => {
    const closeOf = buildBracketMap(stream);
    const anchoredFactories = new Set();
    const paramListEnd = new Map();
    const arrowExprParams = new Map();
    const paramRanges = [];
    let pendingBlockParams = null;

    const inParamList = (idx) => paramRanges.some(([start, end]) => idx > start && idx < end);

    const popArrowScopesOn = (token, prev) => {
      while (scopes.at(-1).kind === 'arrow') {
        const top = scopes.at(-1);
        if (top.paren !== 0 || top.bracket !== 0) break;
        const terminates = (token.t === 'p' && (token.v === ';' || token.v === ',' || token.v === ')' || token.v === ']' || token.v === '}'))
          || isLineBreakTerminating(src, prev, token);
        if (!terminates) break;
        scopes.pop();
      }
    };

    for (let i = 0; i < stream.length; i += 1) {
      const token = stream[i];
      const prev = i > 0 ? stream[i - 1] : null;
      popArrowScopesOn(token, prev);

      const currentScope = scopes.at(-1);
      if (currentScope.decl && currentScope.decl.paren === 0 && currentScope.decl.bracket === 0
        && !currentScope.decl.expectBinding && isLineBreakTerminating(src, prev, token)) {
        currentScope.decl = null;
      }

      if (token.t === 'tpl') {
        for (const expr of token.exprs) walk(expr);
        continue;
      }

      if (token.t === 'p') {
        if (token.v === '{') {
          if (scopes.at(-1).decl?.expectBinding && scopes.at(-1).decl.paren === 0 && scopes.at(-1).decl.bracket === 0) {
            const close = closeOf.get(i);
            if (close !== undefined) {
              for (const name of extractBindingNames(stream, i + 1, close, closeOf, true)) {
                if (name !== 'createRequire') declare(name, false);
              }
            }
            scopes.at(-1).decl.expectBinding = false;
          }
          const vars = new Map();
          if (pendingBlockParams) {
            for (const name of pendingBlockParams) vars.set(name, false);
            pendingBlockParams = null;
          }
          scopes.push({ kind: 'block', vars, decl: null });
          continue;
        }
        if (token.v === '}') {
          if (scopes.length > 1) scopes.pop();
          continue;
        }
        if (token.v === '=>') {
          const params = arrowExprParams.get(i);
          if (params) {
            const vars = new Map(params.map((name) => [name, false]));
            scopes.push({ kind: 'arrow', vars, decl: null, paren: 0, bracket: 0 });
          }
          continue;
        }
        if (token.v === ';') {
          scopes.at(-1).decl = null;
          continue;
        }
        if (token.v === '[') {
          if (scopes.at(-1).kind === 'arrow') scopes.at(-1).bracket += 1;
          if (scopes.at(-1).decl?.expectBinding && scopes.at(-1).decl.paren === 0 && scopes.at(-1).decl.bracket === 0) {
            const close = closeOf.get(i);
            if (close !== undefined) {
              for (const name of extractBindingNames(stream, i + 1, close, closeOf, false)) declare(name, false);
            }
            scopes.at(-1).decl.expectBinding = false;
          } else if (scopes.at(-1).decl) {
            scopes.at(-1).decl.bracket += 1;
          }
          continue;
        }
        if (token.v === ']') {
          if (scopes.at(-1).kind === 'arrow' && scopes.at(-1).bracket > 0) scopes.at(-1).bracket -= 1;
          if (scopes.at(-1).decl && scopes.at(-1).decl.bracket > 0) scopes.at(-1).decl.bracket -= 1;
          continue;
        }
        if (token.v === ',') {
          if (scopes.at(-1).decl && scopes.at(-1).decl.paren === 0 && scopes.at(-1).decl.bracket === 0) {
            scopes.at(-1).decl.expectBinding = true;
          }
          continue;
        }
        if (token.v === '(') {
          if (scopes.at(-1).kind === 'arrow') scopes.at(-1).paren += 1;
          if (scopes.at(-1).decl) scopes.at(-1).decl.paren += 1;

          const close = closeOf.get(i);
          if (close !== undefined) {
            const after = stream[close + 1];
            const isArrowParams = after?.t === 'p' && after.v === '=>';
            const isBlockParams = after?.t === 'p' && after.v === '{' && !isControlHeaderParen(stream, i);
            if (isArrowParams || isBlockParams) {
              const names = extractBindingNames(stream, i + 1, close, closeOf, false);
              paramListEnd.set(close, names);
              paramRanges.push([i, close]);
            }
          }

          if (stream[i - 1]?.t === 'id' && !isMember(stream, i - 1) && lookup(stream[i - 1].v) === true) {
            const literal = isSingleArgLiteral(stream, i);
            if (literal !== null) found.push(literal);
          } else if (stream[i - 1]?.t === 'id' && stream[i - 1].v === 'resolve'
            && stream[i - 2]?.t === 'p' && stream[i - 2].v === '.'
            && stream[i - 3]?.t === 'id' && !isMember(stream, i - 3) && lookup(stream[i - 3].v) === true) {
            const literal = isSingleArgLiteral(stream, i);
            if (literal !== null) found.push(literal);
          }
          continue;
        }
        if (token.v === ')') {
          if (scopes.at(-1).kind === 'arrow' && scopes.at(-1).paren > 0) scopes.at(-1).paren -= 1;
          if (scopes.at(-1).decl && scopes.at(-1).decl.paren > 0) scopes.at(-1).decl.paren -= 1;

          if (paramListEnd.has(i)) {
            const names = paramListEnd.get(i);
            const next = stream[i + 1];
            if (next?.t === 'p' && next.v === '{') {
              pendingBlockParams = names;
            } else if (next?.t === 'p' && next.v === '=>') {
              if (stream[i + 2]?.t === 'p' && stream[i + 2].v === '{') pendingBlockParams = names;
              else arrowExprParams.set(i + 1, names);
            }
          }

          if (anchoredFactories.has(i)) {
            if (stream[i + 1]?.t === 'p' && stream[i + 1].v === '(') {
              const literal = isSingleArgLiteral(stream, i + 1);
              if (literal !== null) found.push(literal);
            } else if (stream[i + 1]?.t === 'p' && stream[i + 1].v === '.'
              && stream[i + 2]?.t === 'id' && stream[i + 2].v === 'resolve'
              && stream[i + 3]?.t === 'p' && stream[i + 3].v === '(') {
              const literal = isSingleArgLiteral(stream, i + 3);
              if (literal !== null) found.push(literal);
            }
          }
          continue;
        }
        if (token.v === '=' && stream[i + 1]?.v !== '=' && !inParamList(i)
          && stream[i - 1]?.t === 'id' && !isMember(stream, i - 1)) {
          // Handle reassignments (`require = custom` or `load = createRequire(import.meta.url)`).
          const isDecl = scopes.at(-1).decl !== null;
          if (!isDecl) {
            assign(stream[i - 1].v, isUninvokedAnchoredFactory(stream, i + 1, closeOf));
          }
        }
        continue;
      }

      if (token.t !== 'id' || isMember(stream, i)) continue;

      // Single-identifier arrow parameter: `require => ...`
      if (stream[i + 1]?.t === 'p' && stream[i + 1].v === '=>') {
        if (stream[i + 2]?.t === 'p' && stream[i + 2].v === '{') pendingBlockParams = [token.v];
        else arrowExprParams.set(i + 1, [token.v]);
        continue;
      }

      // `createRequire(import.meta.url | import.meta.filename | __filename)`
      if (token.v === 'createRequire' && stream[i + 1]?.t === 'p' && stream[i + 1].v === '(') {
        const close = closeOf.get(i + 1);
        if (isImporterAnchoredCreateRequire(stream, i + 1, close)) anchoredFactories.add(close);
        continue;
      }

      // `const`/`let`/`var` declarations
      if (DECL_KEYWORDS.has(token.v)) {
        scopes.at(-1).decl = { paren: 0, bracket: 0, expectBinding: true };
        continue;
      }

      // `function name(...)` and `class name ...`
      if (token.v === 'function') {
        const nameIdx = stream[i + 1]?.t === 'p' && stream[i + 1].v === '*' ? i + 2 : i + 1;
        if (stream[nameIdx]?.t === 'id') declare(stream[nameIdx].v, false);
        continue;
      }
      if (token.v === 'class' && stream[i + 1]?.t === 'id' && stream[i + 1].v !== 'extends') {
        declare(stream[i + 1].v, false);
        continue;
      }

      // Static `import` bindings that shadow `require`
      if (token.v === IMPORT_KEYWORD && stream[i + 1] && stream[i + 1].t !== 's'
        && !(stream[i + 1].t === 'p' && (stream[i + 1].v === '(' || stream[i + 1].v === '.'))) {
        let j = i + 1;
        while (j < stream.length && !(stream[j].t === 'p' && stream[j].v === ';')
          && !(stream[j].t === 'id' && stream[j].v === FROM_KEYWORD)) {
          if (stream[j].t === 'id' && stream[j].v === 'require' && stream[j + 1]?.v !== 'as') {
            declare('require', false);
          }
          j += 1;
        }
        continue;
      }

      // Identifier binding in a `const`/`let`/`var` declarator
      if (scopes.at(-1).decl?.expectBinding && scopes.at(-1).decl.paren === 0 && scopes.at(-1).decl.bracket === 0) {
        const hasInit = stream[i + 1]?.t === 'p' && stream[i + 1].v === '=' && stream[i + 2]?.v !== '=';
        const isAnchored = hasInit && isUninvokedAnchoredFactory(stream, i + 2, closeOf);
        declare(token.v, isAnchored);
        scopes.at(-1).decl.expectBinding = false;
      }
    }

    while (scopes.at(-1).kind === 'arrow') scopes.pop();
  };

  walk(tokens);
  return found;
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
  const requires = includeRequires && /\b(?:require|createRequire)\b/.test(src) ? literalRequires(tokens, src) : [];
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
