/**
 * Infer the possible values of test memo function parameters and for-of variables within one
 * source file.
 *
 * createScopes builds one per-file scope state and exposes the evaluator’s query API over it.
 */

import { ARRAY_ITERATORS, ARRAY_MATCHERS, ARRAY_READS, COMPARING_MATCHERS, ELEMENT_CALLBACKS, ELEMENT_PRESERVING, OPERAND_KEYWORDS } from './constants.js';
import { LISTED, LISTED_NAME, isListedDomain, isVariableText, variableCombinations } from './pathValues.js';
import { OPENERS, enclosingOpen, expressionEnd, isPunct, isWord, listRanges, tokenArrays } from './tokens.js';
import { parameterCount, bindAt, binderAt } from './scopeBindings.js';
import {
  collectFsTrust, shadowed, listsDirectory, changes, loopAssigns, writtenIn, inForHead, inAssignedPattern,
  hiddenUse, hiddenWrite, hiddenCall, settled,
} from './scopeTrust.js';

/**
 * The parameters and `for…of` variables of one file, and what each can hold.
 *
 * `binderAt(name, offset)` is the binder a use of `name` at a source offset
 * refers to, or null when it is a module-level name. `domainOf(binder)` is
 * `LISTED` (unchanged entries of a directory listing), a `string[]` (every
 * value the source can pass), or null. A domain is only claimed where the
 * source proves it: a parameter of a function declared once in this file,
 * never exported or handed on, whose every call passes a literal or such a
 * variable; the callback of an array method on a literal or listed array; a
 * `for…of` over one. Anything else is null, and a path built from it has no
 * bound (`UNBOUNDED`).
 */
export function createScopes(ctx, ops) {
  const arrays = tokenArrays(ctx.tokens, ctx.match);
  const s = {
    ctx,
    ops,
    arrays,
    binders: new Map(), // name -> Binder[]
    declared: new Map(), // name -> source offsets of const/let/var/function/class declarations
    ownDeclarations: new Map(), // name -> declarations that introduce the trusted meaning itself (a `const` arrow, a `require` of fs)
    loopVariables: new Set(), // the tokens a `for…of` head declares: binders, counted as such
    arrowArity: new Map(), // `const name = (a, b) => …`: name -> parameter count (Infinity with a rest parameter, or declared twice)
    // Local names of node's directory listers. A `readdir` of any other origin (a wrapper, a store
    // method) can return anything, so only an import or require of fs vouches for the name.
    listers: new Set(),
    scanners: new Map(),
    fsNamespaces: new Set(),
    /**
     * The text of every string and template in the file. The tokenizer can take code for one (a regex
     * literal it reads as division swallows what follows up to the next quote), and `eval` runs one: a
     * use of a name that would change what is proven about it may be hiding there.
     */
    stringText: arrays.flatMap(({ arr }) => arr.flatMap((token) => (token.t === 's' ? [token.v] : token.t === 'tpl' ? token.quasis : []))).join('\n'),
    /** A lone backslash is no JavaScript outside a literal: an escaped identifier (`r\u0065ad`) or code the tokenizer lost. */
    confused: arrays.some(({ arr }) => arr.some((token) => isPunct(token, '\\'))),
    dynamicScopeOffsets: undefined,
  };
  for (const { arr, m } of arrays) {
    const functionParens = new Set();
    for (let i = 0; i < arr.length; i += 1) bindAt(s, arr, m, i, functionParens);
  }
  collectFsTrust(s);
  return {
    binderAt: (name, offset) => binderAt(s, name, offset),
    domainOf: (binder) => domainOf(s, binder),
    pathOf: (binder) => pathOf(s, binder),
    writtenIn: (name, inside, declaration) => writtenIn(s, name, inside, declaration),
    shadowed: (name) => shadowed(s, name),
    hiddenWrite: (name) => hiddenWrite(s, name),
    declaredTwice: (name) => (s.declared.get(name) ?? []).length > 1,
    hasBinder: (name) => s.binders.has(name),
  };
}

/** The file's scope analysis, built on first use and shared by every copy of its evaluation context. */
export const scopesOf = (ctx, ops) => {
  const scopes = (ctx.shared.scopes ??= createScopes(ctx.shared.root, ops));
  if (ops) scopes.ops = ops;
  return scopes;
};

// ---------------------------------------------------------------------------
// Array domains: the values a listed or literal array can hold.
// ---------------------------------------------------------------------------

/**
 * The values of the array expression in `arr[from, to)`: a literal of
 * strings, a directory listing, a `const` bound to one, with any chain of
 * element-preserving methods after it. `.map()` and every other method
 * produce new elements, which says nothing about them.
 */
function elementsOf(s, arr, m, from, to, depth = 0) {
  let i = from;
  while (i < to && isWord(arr[i], 'await')) i += 1;
  if (i >= to || depth > 6) return null;
  // A ternary `cond ? a : b` where both branches have the same listed/array domain.
  const ternary = ternaryAt(arr, m, i, to);
  if (ternary !== null) {
    const left = elementsOf(s, arr, m, ternary.question + 1, ternary.colon, depth + 1);
    const right = elementsOf(s, arr, m, ternary.colon + 1, to, depth + 1);
    return unionOf([left, right]);
  }
  const head = headElements(s, arr, m, i, to, depth);
  return head === null ? null : preservedElements(s, arr, m, head.next, to, head.domain);
}

/** The first top-level `?` in `arr[i, to)` and the `:` that closes it, or null. */
function ternaryAt(arr, m, i, to) {
  let question = -1;
  let open = 0;
  for (let k = i; k < to; k += 1) {
    if (arr[k].t === 'p' && OPENERS[arr[k].v] && m[k] !== undefined) { k = m[k]; continue; }
    if (isPunct(arr[k], '?')) { if (question === -1) question = k; open += 1; }
    else if (isPunct(arr[k], ':') && question !== -1) {
      open -= 1;
      if (open === 0) return { question, colon: k };
    }
  }
  return null;
}

/** The domain of the operand at `i` and the index after it, or null when it has none. */
function headElements(s, arr, m, i, to, depth) {
  const head = arr[i];
  if (isPunct(head, '(') && m[i] !== undefined && m[i] < to) return { domain: elementsOf(s, arr, m, i + 1, m[i], depth + 1), next: m[i] + 1 };
  if (isPunct(head, '[') && m[i] !== undefined && m[i] < to) {
    const domain = literalElements(s, arr, m, i);
    return domain === null ? null : { domain, next: m[i] + 1 };
  }
  return head.t === 'id' ? namedElements(s, arr, m, i, to, depth) : null;
}

function literalElements(s, arr, m, open) {
  const domain = [];
  for (const [a, b] of listRanges(arr, m, open)) {
    // `['f0', , 'f1']`: the empty slot is `undefined` to whatever iterates the array.
    if (a === b) return null;
    const { value, end } = s.ops.evaluate(arr, m, a, s.ctx);
    if (value.k !== 'str' || end !== b) return null;
    domain.push(value.v);
  }
  return domain;
}

function namedElements(s, arr, m, i, to, depth) {
  const head = arr[i];
  // `fs.readdirSync(`, `fs.promises.readdir(`, `Object.freeze(`: the callee is the last name of the dotted path.
  let callee = i;
  while (isPunct(arr[callee + 1], '.') && arr[callee + 2]?.t === 'id') callee += 2;
  const open = callee + 1;
  const calls = isPunct(arr[open], '(') && m[open] !== undefined && m[open] < to;
  if (calls && listsDirectory(s, arr, i, callee)) {
    // `withFileTypes` yields Dirent objects, not names.
    if (arr.slice(open + 1, m[open]).some((token) => isWord(token, 'withFileTypes'))) return null;
    return { domain: LISTED, next: m[open] + 1 };
  }
  if (calls && callee === i && s.scanners.has(head.v) && !shadowed(s, head.v)) {
    const { domain, spec } = s.scanners.get(head.v);
    s.ctx.shared.trustLog.push(spec);
    return { domain, next: m[open] + 1 };
  }
  if (calls && callee === i + 2 && head.v === 'Object' && arr[callee].v === 'freeze' && !shadowed(s, 'Object')) {
    return { domain: elementsOf(s, arr, m, open + 1, m[open], depth + 1), next: m[open] + 1 };
  }
  return { domain: arrayBinding(s, head, depth), next: i + 1 };
}

/** `domain` through the chain of element-preserving calls in `arr[from, to)`, or null at any other. */
function preservedElements(s, arr, m, from, to, domain) {
  let i = from;
  while (domain !== null && i < to) {
    if (!isPunct(arr[i], '.', '?.') || arr[i + 1]?.t !== 'id' || !ELEMENT_PRESERVING.has(arr[i + 1].v) || !isPunct(arr[i + 2], '(') || m[i + 2] === undefined) return null;
    // A filter callback is handed the array and can replace an element it has not reached yet.
    if (arr[i + 1].v === 'filter' && !callbackIsBlind(s, arr, m, i + 3)) return null;
    i = m[i + 2] + 1;
  }
  return domain;
}

/**
 * True when the callback at `start` (an iteration method's first argument) cannot reach the array
 * it is handed after the index: an arrow with at most `limit` parameters, written inline or
 * declared once as a `const` in this file. A `function` has `arguments`.
 */
function callbackIsBlind(s, arr, m, start, limit = 2) {
  let at = start;
  if (isWord(arr[at], 'async')) at += 1;
  const count = isPunct(arr[at], '(') && m[at] !== undefined && isPunct(arr[m[at] + 1], '=>') ? parameterCount(arr, m, at)
    : arr[at]?.t === 'id' && isPunct(arr[at + 1], '=>') ? 1
      : arr[at]?.t === 'id' && isPunct(arr[at + 1], ')') ? namedArity(s, arr[at].v)
        : Infinity;
  return count <= limit;
}

/** Parameters of the callback `name`: the global `Boolean`, or a `const` arrow declared once and bound nowhere else. */
function namedArity(s, name) {
  if (name === 'Boolean') return shadowed(s, name) ? Infinity : 1;
  return (s.declared.get(name) ?? []).length === 1 && !s.binders.has(name) ? s.arrowArity.get(name) ?? Infinity : Infinity;
}

/** True when the dotted callee ending at `arr[at]` hangs off the test API: `it.each`, `describe.skip.each`. */
function onTestApi(s, arr, at) {
  let root = at;
  while (isPunct(arr[root - 1], '.') && arr[root - 2]?.t === 'id') root -= 2;
  return isWord(arr[root], 'it', 'test', 'describe') && !shadowed(s, arr[root].v);
}

/** The elements of a module-level `const` array, when nothing in the file can add one to it. */
function arrayBinding(s, token, depth) {
  const { ctx } = s;
  const name = token.v;
  const start = ctx.bindings.get(name);
  if (binderAt(s, name, token.i) !== null) return null;
  // A frozen array another module exports (`literalExports`): nothing can add to it.
  if (start === undefined) {
    const imported = s.ops.importedConstant(name, ctx, (other) => shadowed(s, other));
    return imported?.k === 'array' ? imported.values : null;
  }
  // One declaration of the name in the whole file: an inner `const { NAMES } = row` would be another array.
  if (s.binders.has(name) || !isWord(ctx.tokens[start - 3], 'const') || (s.declared.get(name) ?? []).length !== 1) return null;
  const end = expressionEnd(ctx.tokens, ctx.match, start);
  // `Object.freeze([...])` as the whole initializer: `Object.freeze([...]).slice()` is an unfrozen copy.
  const frozen = isWord(ctx.tokens[start], 'Object') && isPunct(ctx.tokens[start + 1], '.') && isWord(ctx.tokens[start + 2], 'freeze') && isPunct(ctx.tokens[start + 3], '(')
    && ctx.match[start + 3] === end - 1 && !shadowed(s, 'Object');
  // A frozen array cannot change. Any other must only be read: an export or an alias can reach `push()`.
  if (!frozen && (isWord(ctx.tokens[start - 4], 'export') || hiddenUse(s, name, '\\??\\.|\\[|\\)')
    || !s.arrays.every(({ arr, m }) => arr.every((use, at) => use.t !== 'id' || use.v !== name || use === ctx.tokens[start - 2] || readsArray(s, arr, m, at))))) return null;
  return elementsOf(s, ctx.tokens, ctx.match, start, end, depth + 1);
}

/** True when the use of an array name at `arr[at]` only reads it. */
function readsArray(s, arr, m, at) {
  const prev = arr[at - 1];
  const next = arr[at + 1];
  // `({ map: NAMES.map } = other)`, `[NAMES[0]] = pair`: a target, whatever is named.
  if (inAssignedPattern(arr, m, at)) return false;
  if (isPunct(prev, '.', '?.')) return true; // a property of that name on something else
  if (isPunct(prev, '...') || isWord(prev, 'of') || (isPunct(prev, '?') && isPunct(next, ':') && inForHead(arr, m, at))) return true;
  if (isPunct(next, '.', '?.')) return readsThroughMethod(s, arr, m, at);
  if (isPunct(next, '[') && m[at + 1] !== undefined) {
    // One element, read: not called (`NAMES['push'](x)`), not written (`NAMES[0] = x`, `NAMES[0] += x`,
    // `[NAMES[0]] = pair`, `for (NAMES[0] of xs)`), not removed (`delete NAMES[0]`, which leaves an
    // empty slot). `NAMES[0] === x` is a read.
    if (isPunct(arr[m[at + 1] + 1], '(', '?.') || changes(arr, m, at, m[at + 1])) return false;
    return !loopAssigns(arr, m, at, m[at + 1]);
  }
  if (isPunct(prev, '(', ',') && isPunct(next, ')', ',')) return handedToReader(s, arr, m, at);
  return false;
}

/** `NAMES.method…`: a method that only reads, and is not replaced (`NAMES.map = other`). */
function readsThroughMethod(s, arr, m, at) {
  const method = arr[at + 2];
  // `NAMES.length++`, `++(NAMES.length)` and `(NAMES.length) = 5` add empty slots.
  if (method?.t !== 'id' || !ARRAY_READS.has(method.v) || changes(arr, m, at, at + 2) || loopAssigns(arr, m, at, at + 2)) return false;
  const open = isPunct(arr[at + 3], '?.') ? at + 4 : at + 3; // `NAMES.forEach?.(cb)`
  if (!ARRAY_ITERATORS.has(method.v) || !isPunct(arr[open], '(') || m[open] === undefined) return true;
  // `names.forEach((name, i, all) => all.push(x))`: the callback is handed the array.
  return callbackIsBlind(s, arr, m, open + 1, method.v.startsWith('reduce') ? 3 : 2);
}

/**
 * Handed to something that only reads it: `expect(NAMES)`, `new Set(NAMES)`, `Array.from(NAMES)`,
 * `Object.freeze(NAMES)`, `JSON.stringify(NAMES)`, `it.each(NAMES)`, a matcher.
 */
function handedToReader(s, arr, m, at) {
  const open = enclosingOpen(arr, m, at);
  const callee = open !== null && isPunct(arr[open], '(') ? arr[open - 1] : null;
  // Alone: a second argument can be a callback that is handed the array, or bound to it as `this`.
  if (callee?.t !== 'id' || listRanges(arr, m, open).length !== 1) return false;
  if (!isPunct(arr[open - 2], '.')) return handedToPlainCall(s, arr, m, open, callee);
  const owner = arr[open - 3];
  const global = (name) => isWord(owner, name) && !isPunct(arr[open - 4], '.', '?.') && !shadowed(s, name);
  return (callee.v === 'each' && onTestApi(s, arr, open - 1)) || ARRAY_MATCHERS.has(callee.v)
    || (global('Array') && (callee.v === 'from' || callee.v === 'isArray'))
    || (global('Object') && callee.v === 'freeze') || (global('JSON') && callee.v === 'stringify');
}

function handedToPlainCall(s, arr, m, open, callee) {
  if (shadowed(s, callee.v)) return false;
  if (callee.v === 'Set') return isWord(arr[open - 2], 'new');
  // `expect(NAMES).toHaveLength(2)`, `expect(NAMES).not.toContain(x)`: compared, there and then.
  const matcher = m[open] + (isPunct(arr[m[open] + 1], '.') && isWord(arr[m[open] + 2], 'not') ? 4 : 2);
  return callee.v === 'expect' && isPunct(arr[matcher - 1], '.') && arr[matcher]?.t === 'id' && COMPARING_MATCHERS.has(arr[matcher].v) && isPunct(arr[matcher + 1], '(');
}

/** Start of the member/call chain that ends just before `end`, or null. */
function operandStart(arr, m, end) {
  let i = end - 1;
  for (;;) {
    const token = arr[i];
    if (token === undefined) return null;
    if (isPunct(token, ')', ']')) {
      if (m[i] === undefined) return null;
      i = m[i];
      const before = arr[i - 1];
      // A call or an index continues leftwards to its callee; a parenthesized head or an array literal starts here.
      if (isPunct(before, ')', ']') || (before?.t === 'id' && !OPERAND_KEYWORDS.has(before.v))) { i -= 1; continue; }
      // After `}` or a literal, with no semicolon between, this is an index into what came before.
      if (isPunct(before, '}') || ['s', 'n', 'tpl', 're'].includes(before?.t)) return null;
      return i;
    }
    if (token.t !== 'id') return null;
    if (!isPunct(arr[i - 1], '.', '?.')) return i;
    i -= 2;
  }
}

function unionOf(parts) {
  if (parts.includes(null)) return null;
  if (parts.every((part) => !isListedDomain(part))) return [...new Set(parts.flat())];
  return parts.every((part) => part === parts[0] && isListedDomain(part)) ? parts[0] : null;
}

// ---------------------------------------------------------------------------
// Call sites: what every caller passes a parameter.
// ---------------------------------------------------------------------------

/** The `[from, to)` of argument `index` of the call opened at `open`, or null: too few arguments, or a spread before it. */
function argumentRange(arr, m, open, index) {
  const ranges = listRanges(arr, m, open);
  if (index >= ranges.length || ranges.slice(0, index + 1).some(([from]) => isPunct(arr[from], '...'))) return null;
  return ranges[index];
}

/** What argument `index` of the call opened at `open` can be. */
function argumentDomain(s, arr, m, open, index) {
  const range = argumentRange(arr, m, open, index);
  if (range === null) return null;
  const [from, to] = range;
  const { value, end } = s.ops.evaluate(arr, m, from, s.ctx);
  if (end !== to) return null;
  if (value.k === 'str') return [value.v];
  // A listed name passed on unchanged.
  if (value === LISTED_NAME) return LISTED;
  // Text built from other resolved variables (`read(\`${stem}.json\`)`): one value per combination of theirs.
  const texts = isVariableText(value) ? variableCombinations(value.vars)?.map((chosen) => s.ops.evaluate(arr, m, from, { ...s.ctx, overrides: chosen, bindingValues: new Map(), resolving: new Set() }).value) : null;
  return texts?.every((text) => text.k === 'str') ? texts.map((text) => text.v) : null;
}

/** Every use of the function named by `nameToken` but its declaration, or null when the name can mean something else. */
function usesOf(s, nameToken) {
  const name = nameToken.v;
  if ((s.declared.get(name) ?? []).length !== 1 || s.binders.has(name) || hiddenUse(s, name, '[(`.]|\\?\\.') || hiddenCall(s, name)) return null;
  const uses = [];
  for (const { arr, m } of s.arrays) {
    for (let at = 0; at < arr.length; at += 1) {
      const use = arr[at];
      if (use.t !== 'id' || use.v !== name || use === nameToken) continue;
      if (isPunct(arr[at - 1], '.', '?.') || (isPunct(arr[at + 1], ':') && isPunct(arr[at - 1], '{', ','))) continue; // another object's property
      uses.push({ arr, m, at });
    }
  }
  return uses;
}

/** Every value parameter `index` of the function named by `nameToken` is called with, or null when a use is not a plain call. */
function callSiteDomain(s, nameToken, index) {
  const uses = usesOf(s, nameToken);
  if (uses === null) return null;
  const parts = [];
  for (const { arr, m, at } of uses) {
    const prev = arr[at - 1];
    const next = arr[at + 1];
    if (isPunct(next, '(') && m[at + 1] !== undefined) parts.push(argumentDomain(s, arr, m, at + 1, index));
    else if (index === 0 && isPunct(prev, '(') && isPunct(next, ')') && arr[at - 2]?.t === 'id' && ELEMENT_CALLBACKS.has(arr[at - 2].v) && isPunct(arr[at - 3], '.', '?.')) {
      // `NAMES.map(read)`: called with each element, and with the array, which it must not be able to take.
      if (!callbackIsBlind(s, arr, m, at)) return null;
      const start = operandStart(arr, m, at - 3);
      parts.push(start === null ? null : elementsOf(s, arr, m, start, at - 3));
    } else return null; // exported, aliased, stored or handed on: its callers are not all in view
    if (parts.at(-1) === null) return null;
  }
  return unionOf(parts);
}

/**
 * The one complete path every call passes as parameter `index` (or destructured property `prop`) of `nameToken`, or null.
 * A call that leaves the parameter out (or the property out of its object literal) contributes `fallback`, the
 * parameter's default, when there is one: the default is the value only where every call agrees with it.
 */
function callSitePath(s, nameToken, index, prop = null, fallback = null) {
  const uses = usesOf(s, nameToken);
  if (uses === null) return null;
  let passed = null;
  for (const { arr, m, at } of uses) {
    if (!isPunct(arr[at + 1], '(') || m[at + 1] === undefined) return null; // not every caller is in view
    const range = argumentRange(arr, m, at + 1, index);
    const expr = range === null ? null : prop === null ? range : propertyRange(arr, m, range, prop);
    let value = fallback !== null && omitsArgument(arr, m, at + 1, index, prop, range) ? fallback : null;
    if (value === null) {
      if (expr === null) return null;
      const evaluated = s.ops.evaluate(arr, m, expr[0], s.ctx);
      if (evaluated.end !== expr[1] || evaluated.value.k !== 'path' || evaluated.value.partial) return null;
      value = evaluated.value;
    }
    if (passed !== null && JSON.stringify(passed) !== JSON.stringify(value)) return null;
    passed = value;
  }
  return passed;
}

/** True when the call opened at `open` provably leaves parameter `index` (or its property `prop`) out. */
function omitsArgument(arr, m, open, index, prop, range) {
  const ranges = listRanges(arr, m, open);
  if (prop === null || range === null) {
    return prop === null && range === null && index >= ranges.length && !ranges.some(([from]) => isPunct(arr[from], '...'));
  }
  const [from, to] = range;
  if (!isPunct(arr[from], '{') || m[from] === undefined || m[from] + 1 !== to) return false;
  const entries = listRanges(arr, m, from);
  return entries.every(([pf]) => !isPunct(arr[pf], '...')) && !entries.some(([pf, pt]) => arr[pf]?.t === 'id' && arr[pf].v === prop && (pf + 1 === pt || isPunct(arr[pf + 1], ':')));
}

/** The value range of property `prop` in the object literal that is the whole argument `[from, to)`, or null. */
function propertyRange(arr, m, [from, to], prop) {
  if (!isPunct(arr[from], '{') || m[from] === undefined || m[from] + 1 !== to) return null;
  const entry = listRanges(arr, m, from).find(([pf, pt]) => arr[pf]?.t === 'id' && arr[pf].v === prop && (pf + 1 === pt || isPunct(arr[pf + 1], ':')));
  if (entry === undefined) return null;
  return [entry[0] + 1 === entry[1] ? entry[0] : entry[0] + 2, entry[1]];
}

/** The first parameter of a callback handed to an array method or to `it.each(table)`. */
function callbackDomain(s, { arr, m, at }, index) {
  if (index !== 0) return null;
  const open = isPunct(arr[at], '(') ? at : enclosingOpen(arr, m, at);
  if (open === null || !isPunct(arr[open], '(')) return null;
  const position = listRanges(arr, m, open).findIndex(([from, to]) => from <= at + 1 && at + 1 < to);
  const callee = arr[open - 1];
  if (position === 0 && callee?.t === 'id' && ELEMENT_CALLBACKS.has(callee.v) && isPunct(arr[open - 2], '.', '?.')) {
    // The callback is handed the array too, and could replace an element it has not been called with yet.
    const start = callbackIsBlind(s, arr, m, at + 1) ? operandStart(arr, m, open - 2) : null;
    return start === null ? null : elementsOf(s, arr, m, start, open - 2);
  }
  // `it.each(TABLE)('title', (row) => …)`: one call per row; a row that is itself an array is spread, and is no string.
  if (position >= 1 && isPunct(callee, ')') && m[open - 1] !== undefined && isWord(arr[m[open - 1] - 1], 'each') && onTestApi(s, arr, m[open - 1] - 1)) {
    return elementsOf(s, arr, m, m[open - 1] + 1, open - 1);
  }
  return null;
}

/**
 * The path a helper's parameter holds when every call passes the same complete one (`read(FIXTURES)`),
 * or null. Asked only for a parameter named like a module-level path (`identifierValue`).
 */
function pathOf(s, binder) {
  if (binder.path !== undefined) return binder.path;
  binder.path = null; // a value that flows back into itself resolves to nothing
  if (!settled(s, binder)) return null;
  let fallback = null;
  if (binder.defaultExpr !== undefined) {
    const { value, end } = s.ops.evaluate(binder.defaultExpr.arr, binder.defaultExpr.m, binder.defaultExpr.from, s.ctx);
    if (end === binder.defaultExpr.to && value.k === 'path' && !value.partial && !value.unfollowed) fallback = value;
  }
  binder.fallback = fallback;
  const named = binder.role?.kind === 'named';
  // A default is the value only where every call relies on it; another call's path would go unkeyed.
  if (named && (binder.kind === 'param' || binder.kind === 'defaulted')) binder.path = callSitePath(s, binder.role.nameToken, binder.index, null, fallback);
  else if (named && binder.kind === 'destructured' && binder.prop !== null) binder.path = callSitePath(s, binder.role.nameToken, binder.index, binder.prop, fallback);
  else binder.path = fallback;
  return binder.path;
}

function domainOf(s, binder) {
  if (binder.domain !== undefined) return binder.domain;
  binder.domain = null; // a value that flows back into itself resolves to nothing
  if (!settled(s, binder)) return null;
  const logged = s.ctx.shared.trustLog.length;
  if (binder.kind === 'loop') binder.domain = elementsOf(s, binder.iter.arr, binder.iter.m, binder.iter.from, binder.iter.to);
  else if (binder.kind === 'param' && binder.role.kind === 'named') binder.domain = callSiteDomain(s, binder.role.nameToken, binder.index);
  else if (binder.kind === 'param' && binder.role.kind === 'callback') binder.domain = callbackDomain(s, binder.role, binder.index);
  binder.trusts = s.ctx.shared.trustLog.slice(logged);
  return binder.domain;
}
