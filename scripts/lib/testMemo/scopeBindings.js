/** Collect parameter, loop and declaration bindings and resolve names at source offsets. */

import { BEFORE_FUNCTION_EXPRESSION, BLOCK_KEYWORDS } from './constants.js';
import { OPENERS, boundNames, expressionEnd, isPunct, isWord, listRanges } from './tokens.js';

// ---------------------------------------------------------------------------
// Binders: parameters, loop variables and declarations.
// ---------------------------------------------------------------------------

export function declare(s, token) {
  if (!s.loopVariables.has(token)) s.declared.set(token.v, [...(s.declared.get(token.v) ?? []), token.i]);
}

function bind(s, token, extent, detail) {
  s.binders.set(token.v, [...(s.binders.get(token.v) ?? []), { name: token.v, token, ...extent, ...detail, domain: undefined }]);
}

/** What a function is to the code around it: a name every caller uses, an argument, or neither. */
function roleOf(arr, m, head, nameToken = null) {
  let before = head - 1;
  if (isWord(arr[before], 'async')) before -= 1;
  const prev = arr[before];
  if (nameToken !== null) {
    const expression = prev !== undefined && (prev.t === 'p' ? ![';', '}', '{', ')'].includes(prev.v) : prev.t === 'id' && BEFORE_FUNCTION_EXPRESSION.has(prev.v));
    return expression ? { kind: 'other' } : { kind: 'named', nameToken };
  }
  if (isPunct(prev, '=') && arr[before - 1]?.t === 'id' && isWord(arr[before - 2], 'const', 'let', 'var')) {
    return isWord(arr[before - 3], 'export') ? { kind: 'other' } : { kind: 'named', nameToken: arr[before - 1], constant: isWord(arr[before - 2], 'const') };
  }
  return isPunct(prev, '(', ',') ? { kind: 'callback', arr, m, at: before } : { kind: 'other' };
}

function bindParameters(s, arr, m, open, extent, role) {
  listRanges(arr, m, open).forEach(([from, to], index) => bindParameter(s, arr, m, [from, to], extent, role, index));
}

function bindParameter(s, arr, m, [from, to], extent, role, index) {
  // Only a plain positional parameter has a domain; a default initializer or destructured
  // object parameter may still resolve to a complete path (`migrationsDir = DEFAULT_MIGRATIONS_DIR`).
  const plain = to === from + 1 && arr[from].t === 'id';
  if (plain) { bind(s, arr[from], extent, { kind: 'param', role, index }); return; }
  if (arr[from]?.t === 'id' && isPunct(arr[from + 1], '=') && from + 2 < to) {
    bind(s, arr[from], extent, { kind: 'defaulted', role, index, defaultExpr: { arr, m, from: from + 2, to } });
    return;
  }
  if (isPunct(arr[from], '{') && m[from] !== undefined) { bindDestructured(s, arr, m, [from, to], extent, role, index); return; }
  for (const token of boundNames(arr, m, from, to)) bind(s, token, extent, { kind: 'opaque' });
}

/** `{ a, b = dflt, c: d = dflt }`: each named property is a binder; anything else the pattern binds is opaque. */
function bindDestructured(s, arr, m, [from, to], extent, role, index) {
  const handled = new Set();
  const bindProperty = (token, prop, defaultFrom, pt) => {
    handled.add(token);
    bind(s, token, extent, { kind: 'destructured', role, index, prop, ...(defaultFrom === null ? {} : { defaultExpr: { arr, m, from: defaultFrom, to: pt } }) });
  };
  for (const [pf, pt] of listRanges(arr, m, from)) {
    if (arr[pf]?.t !== 'id') continue;
    if (pf + 1 === pt) bindProperty(arr[pf], arr[pf].v, null, pt);
    else if (isPunct(arr[pf + 1], '=') && pf + 2 < pt) bindProperty(arr[pf], arr[pf].v, pf + 2, pt);
    else if (isPunct(arr[pf + 1], ':') && arr[pf + 2]?.t === 'id' && isPunct(arr[pf + 3], '=') && pf + 4 < pt) bindProperty(arr[pf + 2], arr[pf].v, pf + 4, pt);
  }
  for (const token of boundNames(arr, m, from, to)) if (!handled.has(token)) bind(s, token, extent, { kind: 'opaque' });
}

/** Parameters of an arrow whose list opens at `open` (null: one bare name); a rest parameter can take any number. */
export function parameterCount(arr, m, open) {
  if (open === null) return 1;
  const ranges = listRanges(arr, m, open);
  return ranges.some(([from]) => isPunct(arr[from], '...')) ? Infinity : ranges.length;
}

function bodyExtent(arr, m, from, bodyStart) {
  if (isPunct(arr[bodyStart], '{') && m[bodyStart] !== undefined) return { from, to: arr[m[bodyStart]].i };
  const end = expressionEnd(arr, m, bodyStart);
  return { from, to: end < arr.length ? arr[end].i : Infinity };
}

/** The declaration or binder the token at `i` introduces, if any. */
export function bindAt(s, arr, m, i, functionParens) {
  const token = arr[i];
  if (isWord(token, 'const', 'let', 'var')) declareVariables(s, arr, m, i);
  else if (isWord(token, 'class') && arr[i + 1]?.t === 'id') declare(s, arr[i + 1]);
  else if (isWord(token, 'function') && !isPunct(arr[i - 1], '.', '?.')) bindFunction(s, arr, m, i, functionParens);
  else if (isPunct(token, '=>')) bindArrow(s, arr, m, i);
  else if (isWord(token, 'for') && !isPunct(arr[i - 1], '.', '?.')) bindLoop(s, arr, m, i);
  else if (isPunct(token, ')') && isPunct(arr[i + 1], '{') && m[i] !== undefined && m[i + 1] !== undefined && !functionParens.has(m[i])) bindOpaqueHead(s, arr, m, i);
}

function declareVariables(s, arr, m, i) {
  // Every declarator: `const a = 1, readdirSync = fake` declares the second name too.
  for (let at = i + 1; ;) {
    if (arr[at]?.t === 'id') declare(s, arr[at]);
    else if (isPunct(arr[at], '{', '[') && m[at] !== undefined) for (const token of boundNames(arr, m, at + 1, m[at])) declare(s, token);
    else break;
    const end = expressionEnd(arr, m, at);
    if (!isPunct(arr[end], ',')) break;
    at = end + 1;
  }
}

function bindFunction(s, arr, m, i, functionParens) {
  let open = isPunct(arr[i + 1], '*') ? i + 2 : i + 1;
  const nameToken = arr[open]?.t === 'id' ? arr[open] : null;
  if (nameToken !== null) { declare(s, nameToken); open += 1; }
  if (!isPunct(arr[open], '(') || m[open] === undefined || !isPunct(arr[m[open] + 1], '{')) return;
  functionParens.add(open);
  bindParameters(s, arr, m, open, bodyExtent(arr, m, arr[open].i, m[open] + 1), roleOf(arr, m, i, nameToken));
}

function bindArrow(s, arr, m, i) {
  const open = isPunct(arr[i - 1], ')') && m[i - 1] !== undefined ? m[i - 1] : null;
  if (open === null && arr[i - 1]?.t !== 'id') return;
  const head = open ?? i - 1;
  const extent = bodyExtent(arr, m, arr[head].i, i + 1);
  const role = roleOf(arr, m, head);
  // A `let` can be given another function later, so only a `const` arrow has a known parameter list.
  if (role.kind === 'named' && role.constant) s.arrowArity.set(role.nameToken.v, s.arrowArity.has(role.nameToken.v) ? Infinity : parameterCount(arr, m, open));
  if (open !== null) bindParameters(s, arr, m, open, extent, role);
  else bind(s, arr[head], extent, { kind: 'param', role, index: 0 });
}

function bindLoop(s, arr, m, i) {
  const open = isWord(arr[i + 1], 'await') ? i + 2 : i + 1;
  if (!isPunct(arr[open], '(') || m[open] === undefined) return;
  let of = open + 1;
  while (of < m[open] && !isWord(arr[of], 'of', 'in')) of = OPENERS[arr[of].v] && arr[of].t === 'p' && m[of] !== undefined ? m[of] + 1 : of + 1;
  if (of >= m[open]) return; // `for (;;)`: its `let i = 0` is an ordinary binding
  const from = isWord(arr[open + 1], 'const', 'let', 'var') ? open + 2 : open + 1;
  // `const` or `let`: one binding per turn. A `var` (or a name declared elsewhere) outlives the loop,
  // and a callback registered in it reads whatever the name is assigned afterwards.
  const plain = of === from + 1 && arr[from].t === 'id' && arr[of].v === 'of' && isWord(arr[open + 1], 'const', 'let');
  const extent = bodyExtent(arr, m, arr[open].i, m[open] + 1);
  for (const name of boundNames(arr, m, from, of)) {
    s.loopVariables.add(name);
    bind(s, name, extent, plain ? { kind: 'loop', iter: { arr, m, from: of + 1, to: m[open] } } : { kind: 'opaque' });
  }
}

/** A method (`name(a) {`) or a catch clause: nothing in this file says what it is called with. */
function bindOpaqueHead(s, arr, m, i) {
  const callee = arr[m[i] - 1];
  if (callee?.t !== 'id' || BLOCK_KEYWORDS.has(callee.v)) return;
  for (const name of boundNames(arr, m, m[i] + 1, i)) bind(s, name, { from: arr[m[i]].i, to: arr[m[i + 1]].i }, { kind: 'opaque' });
}

export function binderAt(s, name, offset) {
  const candidates = s.binders.get(name);
  if (candidates === undefined) return null;
  let found = null;
  for (const binder of candidates) if (binder.from <= offset && offset < binder.to && (found === null || binder.from > found.from)) found = binder;
  return found;
}
