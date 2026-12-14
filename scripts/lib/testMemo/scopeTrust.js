/** Check imported names, writes and dynamic scope before trusting a binding. */

import { posix } from 'node:path';
import { FS_MODULES, READDIR_CALLEES } from './constants.js';
import { DB_MIGRATION_LISTED, MIGRATION_LISTED, isGuardModule, normalizeRel } from './pathValues.js';
import { assignsAt, enclosingOpen, groupsAt, isPunct, isWord, listRanges } from './tokens.js';
import { declare } from './scopeBindings.js';

// ---------------------------------------------------------------------------
// Trusted sources: node's directory listers and the migration scanners.
// ---------------------------------------------------------------------------

/** An import is a declaration of its local names; the ones this pass trusts are trusted as that import. */
const TRUSTED_IMPORTS = Object.freeze({ path: ['delimiter'], 'node:path': ['delimiter'], vitest: ['it', 'test', 'describe', 'expect'], crypto: ['randomUUID'], 'node:crypto': ['randomUUID'] });

const isFsSpecifier = (token) => token?.t === 's' && FS_MODULES.has(token.v);

function scannerFor(ctx, imported, spec) {
  if (!spec.startsWith('.') || ctx.mocksSpecifier?.(spec)
    || normalizeRel(posix.join(posix.dirname(ctx.fileRel), spec)) !== 'scripts/lib/migrationFiles.js') return null;
  if (imported === 'scanMigrationFiles') return { domain: MIGRATION_LISTED, spec };
  if (imported === 'scanDatabaseMigrationFiles') return { domain: DB_MIGRATION_LISTED, spec };
  return null;
}

export function collectFsTrust(s) {
  const main = s.ctx.tokens;
  for (let i = 0; i < main.length; i += 1) {
    if (isWord(main[i], 'import') && !isPunct(main[i + 1], '(', '.')) trustImport(s, i);
    else if (isWord(main[i], 'const', 'let', 'var')) trustFsRequire(s, i);
  }
  // A file that mocks fs, or spies on its readdir, decides what a listing returns; so does one that
  // writes to the namespace object or hands it on (`fs.readdirSync = fake`, `Object.assign(fs, …)`).
  if (s.ctx.replaced.fs || !fsNamespacesIntact(s)) { s.listers.clear(); s.fsNamespaces.clear(); }
}

function trustImport(s, i) {
  const main = s.ctx.tokens;
  const match = s.ctx.match;
  let from = i + 1;
  while (from < main.length && !isWord(main[from], 'from') && !isPunct(main[from], ';')) from = isPunct(main[from], '{') && match[from] !== undefined ? match[from] + 1 : from + 1;
  if (!isWord(main[from], 'from') || main[from + 1]?.t !== 's') return;
  const spec = main[from + 1].v;
  const fromFs = isFsSpecifier(main[from + 1]);
  for (let at = i + 1; at < from; at += 1) {
    if (isPunct(main[at], '{') && match[at] !== undefined) {
      for (const [a, b] of listRanges(main, match, at)) if (main[b - 1]?.t === 'id' && main[a]?.t === 'id') importLocal(s, main[b - 1], main[a].v, spec);
      if (fromFs) addFsNames(s, at, 'as', true);
      at = match[at];
    } else if (main[at].t === 'id' && main[at].v !== 'as') {
      // A default import, or the name after `* as`.
      importLocal(s, main[at], 'default', spec);
      if (fromFs) { s.fsNamespaces.add(main[at].v); s.ownDeclarations.set(main[at].v, 1); }
    }
  }
}

function trustFsRequire(s, i) {
  const main = s.ctx.tokens;
  const pattern = isPunct(main[i + 1], '{') && s.ctx.match[i + 1] !== undefined;
  const eq = pattern ? s.ctx.match[i + 1] + 1 : i + 2;
  if (!isPunct(main[eq], '=') || !isWord(main[eq + 1], 'require') || !isPunct(main[eq + 2], '(') || !isFsSpecifier(main[eq + 3])) return;
  // The `const` is itself the declaration that gives the name its meaning.
  if (pattern) addFsNames(s, i + 1, ':', true);
  else if (main[i + 1]?.t === 'id') { s.fsNamespaces.add(main[i + 1].v); s.ownDeclarations.set(main[i + 1].v, 1); }
}

function addFsNames(s, open, alias, own) {
  const main = s.ctx.tokens;
  for (const [from, to] of listRanges(main, s.ctx.match, open)) {
    const local = isWord(main[from + 1], alias) || isPunct(main[from + 1], alias) ? main[from + 2] : main[from];
    if (local?.t !== 'id' || main[from].t !== 'id' || to - from > 3) continue;
    if (READDIR_CALLEES.has(main[from].v)) s.listers.add(local.v);
    else if (main[from].v === 'promises' || main[from].v === 'default') s.fsNamespaces.add(local.v);
    else continue;
    if (own) s.ownDeclarations.set(local.v, 1);
  }
}

function importLocal(s, token, imported, spec) {
  declare(s, token);
  const scanner = scannerFor(s.ctx, imported, spec);
  if (scanner !== null) s.scanners.set(token.v, scanner);
  const trusted = Object.hasOwn(TRUSTED_IMPORTS, spec) ? TRUSTED_IMPORTS[spec] : isGuardModule(s.ctx.fileRel, spec) ? ['pathWithin'] : [];
  if (s.ctx.imports?.has(token.v) || (token.v === imported && trusted.includes(imported))) s.ownDeclarations.set(token.v, 1);
}

/**
 * Every use of a namespace is a call through it (`fs.readdirSync(…)`, `fs.promises.readdir(…)`). Anything
 * else can replace a member or alias the object, and the namespaces share their objects, so one
 * such use takes the trust from all of them.
 */
function fsNamespacesIntact(s) {
  return [...s.fsNamespaces].every((name) => s.arrays.every(({ arr }) => arr.every((use, at) => use.t !== 'id' || use.v !== name
    || isPunct(arr[at - 1], '.', '?.') || isWord(arr[at - 1], 'import', 'as', 'const', 'let', 'var') || calledThrough(arr, at))));
}

function calledThrough(arr, at) {
  let last = at;
  while (isPunct(arr[last + 1], '.') && arr[last + 2]?.t === 'id') last += 2;
  return last > at && isPunct(arr[last + 1], '(');
}

/** True when `name` is bound anywhere in the file beyond the declaration its trusted meaning comes from: a use may then mean something else. */
export function shadowed(s, name) {
  return s.binders.has(name) || (s.declared.get(name) ?? []).length > (s.ownDeclarations.get(name) ?? 0);
}

/** True when the call whose callee ends at `callee` (a dotted path from `head`) is node's readdir. */
export function listsDirectory(s, arr, head, callee) {
  if (shadowed(s, arr[head].v)) return false;
  if (callee === head) return s.listers.has(arr[head].v);
  return s.fsNamespaces.has(arr[head].v) && READDIR_CALLEES.has(arr[callee].v) && (callee === head + 2 || (callee === head + 4 && arr[head + 2].v === 'promises'));
}

// ---------------------------------------------------------------------------
// Writes: where a name stops holding what it was given.
// ---------------------------------------------------------------------------

/** `arr[from..to]` with the grouping parentheses around it: `((p))`. */
function grouped(arr, m, from, to) {
  let [a, b] = [from, to];
  while (m[a - 1] === b + 1 && groupsAt(arr, a - 1)) { a -= 1; b += 1; }
  return [a, b];
}

/** `x++`, `--(x)`, `delete x[0]`, `(x.length) = 5`: the operand `arr[from..to]` is changed where it stands. */
export function changes(arr, m, from, to) {
  const [a, b] = grouped(arr, m, from, to);
  return isPunct(arr[b + 1], '++', '--') || isPunct(arr[a - 1], '++', '--') || isWord(arr[a - 1], 'delete') || assignsAt(arr, b + 1);
}

/** `for (x[0] of rows)`, `for ((x.length) in sizes)`: the head assigns the operand `arr[from..to]` on every turn. */
export const loopAssigns = (arr, m, from, to) => isWord(arr[grouped(arr, m, from, to)[1] + 1], 'of', 'in');

/** True when `arr[at]` is written: assigned, updated, or a target of a destructuring assignment. */
function writesTo(arr, m, at) {
  if (isPunct(arr[at - 1], '.', '?.')) return false; // a property of that name
  let after = at + 1;
  while (isPunct(arr[after], ')')) after += 1; // `(p) = other`
  if (assignsAt(arr, after) || changes(arr, m, at, at)) return true;
  // `for (p of rows)`, `for ((p) of rows)`: the head assigns on every turn.
  if (isWord(arr[after], 'of', 'in') && !isWord(arr[at - 1], 'const', 'let', 'var') && inForHead(arr, m, at)) return true;
  // `({ p } = other)`, `[p] = other`: the pattern closes before the `=`.
  return inAssignedPattern(arr, m, at);
}

/**
 * Every identifier token of the file by name, `{ arr, m, at }` in each token array: the per-name
 * questions below look at one name's occurrences instead of rescanning the file for each (#17617).
 */
function occurrencesOf(s, name) {
  if (!s.occurrences) {
    s.occurrences = new Map();
    for (const { arr, m } of s.arrays) {
      arr.forEach((token, at) => {
        if (token.t !== 'id') return;
        if (!s.occurrences.has(token.v)) s.occurrences.set(token.v, []);
        s.occurrences.get(token.v).push({ arr, m, at });
      });
    }
  }
  return s.occurrences.get(name) ?? [];
}

/** True when `name` is written at a source offset `inside` accepts, other than at the token `declaration`. */
export function writtenIn(s, name, inside, declaration = null) {
  return occurrencesOf(s, name).some(({ arr, m, at }) => arr[at] !== declaration && inside(arr[at].i) && writesTo(arr, m, at));
}

/** True when `arr[at]` is directly inside the parentheses of a `for` head. */
export function inForHead(arr, m, at) {
  let open = enclosingOpen(arr, m, at);
  while (open !== null && isPunct(arr[open], '(') && isPunct(arr[open - 1], '(')) open = enclosingOpen(arr, m, open); // grouping parentheses
  return open !== null && isPunct(arr[open], '(') && (isWord(arr[open - 1], 'for') || (isWord(arr[open - 1], 'await') && isWord(arr[open - 2], 'for')));
}

/** True when `arr[at]` sits in a pattern that is assigned to: `[a, names[0]] = pair`, `for ({ p } of rows)`. */
export function inAssignedPattern(arr, m, at) {
  for (let open = enclosingOpen(arr, m, at); open !== null; open = enclosingOpen(arr, m, open)) {
    // `[(p)] = pair`: a target may stand in grouping parentheses.
    if (groupsAt(arr, open)) continue;
    if (!isPunct(arr[open], '{', '[')) return false;
    if (assignsAt(arr, m[open] + 1)) return true;
    if (isWord(arr[m[open] + 1], 'of', 'in') && !isWord(arr[open - 1], 'const', 'let', 'var') && inForHead(arr, m, open)) return true;
  }
  return false;
}

const namedPattern = (name, after) => new RegExp(`(?:^|[^\\w$.])${name.replace(/[$]/g, '\\$&')}\\s*(?:${after})`, 'g');
/** `compute()` once per file and `key`: the scope state it reads (text, tokens) never changes after `createScopes`. */
const memoized = (s, key, compute) => {
  s.memo ??= new Map();
  if (!s.memo.has(key)) s.memo.set(key, compute());
  return s.memo.get(key);
};
export const hiddenUse = (s, name, after) => memoized(s, `use\0${after}\0${name}`, () => namedPattern(name, after).test(s.stringText));
/** A write to `name` spelled inside a string or template: `eval("name = …")`, or code read as text. */
export const hiddenWrite = (s, name) => s.confused || hiddenUse(s, name, '=(?!=)|\\+\\+|--|[-+*/%|&^?]{1,3}=|\\)\\s*=(?!=)');

/**
 * True when the source calls `name` more often than the tokens show. A regex literal read as
 * division can end in `//` and take the rest of its line for a comment, call and all; a comment
 * that happens to spell a call costs that file the resolution, nothing more.
 */
export function hiddenCall(s, name) {
  return memoized(s, `call\0${name}`, () => {
    const written = (s.ctx.src.match(namedPattern(name, '\\(')) ?? []).length;
    const seen = occurrencesOf(s, name).filter(({ arr, at }) => isPunct(arr[at + 1], '(') && !isPunct(arr[at - 1], '.', '?.')).length;
    return written > seen;
  });
}

function hasDynamicScope(s, from, to) {
  if (s.dynamicScopeOffsets === undefined) {
    s.dynamicScopeOffsets = [];
    for (const { arr } of s.arrays) for (const token of arr) {
      if (isWord(token, 'arguments', 'eval')) s.dynamicScopeOffsets.push(token.i);
    }
    // Template expressions are visited after their containing array, not in source order.
    s.dynamicScopeOffsets.sort((a, b) => a - b);
  }
  const offsets = s.dynamicScopeOffsets;
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsets[mid] < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < offsets.length && offsets[lo] < to;
}

/** True when the binder holds what it was given wherever its name is used inside its extent. */
export function settled(s, binder) {
  // Two binders of one name where one is inside the other, or a declaration of the name inside
  // the body: which one a use means depends on scoping this pass does not model.
  const inside = (offset) => binder.from <= offset && offset < binder.to;
  const ambiguous = s.binders.get(binder.name).some((other) => other !== binder && (inside(other.from) || (other.from <= binder.from && binder.from < other.to)))
    || (s.declared.get(binder.name) ?? []).some(inside);
  // `p = other()`, `p++` or `({ p } = other)` in the body: the variable no longer holds what it was given.
  // `arguments[0] = x` rebinds a parameter in a sloppy-mode script, and `eval` can do anything.
  const rewritten = writtenIn(s, binder.name, inside, binder.token ?? null) || hasDynamicScope(s, binder.from, binder.to)
    || hiddenWrite(s, binder.name);
  return !ambiguous && !rewritten;
}
