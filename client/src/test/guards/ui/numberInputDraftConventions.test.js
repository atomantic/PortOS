/**
 * Rule: a `type="number"` input's `onChange` under `client/src/` must not clamp with `Math.max` / `Math.min`, fall back with `||` to a non-zero number, or commit only inside an `if`. Each one rewrites or ignores a controlled value mid-typing, so clearing the box and retyping saves the wrong number.
 * Fix: wrap the input in `components/ui/DraftNumber.jsx`, pass `min` / `max` / `integer` / `blankable`, and convert units inside `onCommit`.
 * What this guard cannot see:
 *   - A handler passed by name (`onChange={handleChange}`) or one that delegates to a helper that clamps or ignores.
 *   - Inputs rendered by a component whose `type` is a prop, or whose `onChange` arrives through a spread.
 *   - Validation written as an early `return` before the commit, or as a ternary or `&&`.
 */

import { describe, it, expect } from 'vitest';
import { trackedSourceFiles, maskedSourceOf, forEachOpeningTag, skipString, lineOf } from '../../a11yScanCore.js';
import { attributeValue } from '../../a11yScanNames.js';

const CLAMP = /\bMath\.(?:max|min)\s*\(/;
// `|| 0` is left alone: a cleared box that reads as zero is already what `Number('')` gives.
const NONZERO_FALLBACK = /\|\|\s*-?(?!0+(?:\.0*)?(?![\d.]))\.?\d/;

const skipSpace = (text, from) => from + /^[\s;]*/.exec(text.slice(from))[0].length;

/** Index just past the bracket that closes the one at `open`, or the end of `text`. */
function pastClosing(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (`"'\``.includes(text[i])) i = skipString(text, i);
    else if ('([{'.includes(text[i])) depth += 1;
    else if (')]}'.includes(text[i])) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/** Index just past the `;` ending the statement at `from`, or the end of `text`. */
function pastStatement(text, from) {
  for (let i = from; i < text.length; i += 1) {
    if (`"'\``.includes(text[i])) i = skipString(text, i);
    else if ('([{'.includes(text[i])) i = pastClosing(text, i) - 1;
    else if (text[i] === ';') return i + 1;
  }
  return text.length;
}

/** A block-bodied handler whose statements are only declarations and `else`-less `if`s. */
function commitsOnlyInsideIf(handler) {
  const block = /=>\s*\{([\s\S]*)\}\s*$/.exec(handler);
  if (!block) return false;
  const body = block[1];
  let guarded = false;
  let at = skipSpace(body, 0);
  while (at < body.length) {
    const rest = body.slice(at);
    if (/^(?:const|let)\b/.test(rest)) {
      at = skipSpace(body, pastStatement(body, at));
      continue;
    }
    if (!/^if\s*\(/.test(rest)) return false;
    const afterTest = skipSpace(body, pastClosing(body, body.indexOf('(', at)));
    at = skipSpace(body, body[afterTest] === '{' ? pastClosing(body, afterTest) : pastStatement(body, afterTest));
    if (/^else\b/.test(body.slice(at))) return false;
    guarded = true;
  }
  return guarded;
}

function numberHandlerProblem(handler) {
  if (CLAMP.test(handler)) return 'clamps while typing';
  if (NONZERO_FALLBACK.test(handler)) return 'falls back to a non-zero number';
  if (commitsOnlyInsideIf(handler)) return 'commits only inside an if';
  return null;
}

function offendersIn(src, file) {
  const found = [];
  for (const node of forEachOpeningTag(src, 'input')) {
    if (!/\btype\s*=\s*(?:\{\s*)?["']number["']/.test(node.tag)) continue;
    const handler = attributeValue(node.tag, 'onChange');
    const problem = handler && numberHandlerProblem(handler);
    if (problem) found.push(`${file}:${lineOf(src, node.index)} ${problem}`);
  }
  return found;
}

describe('number input draft conventions', () => {
  it('no number input rewrites or ignores the value while it is being typed', () => {
    const offenders = trackedSourceFiles().flatMap((file) => offendersIn(maskedSourceOf(file), file));
    expect(offenders).toEqual([]);
  });

  it('recognises each shape, including the voice Top-K handler that shipped', () => {
    const topK = `<input type="number" onChange={(e) => {
      const v = parseInt(e.target.value, 10);
      patch('k', Number.isFinite(v) ? Math.min(128, Math.max(1, v)) : 3);
    }} />`;
    expect(offendersIn(topK, 'fixture.jsx')).toEqual(['fixture.jsx:1 clamps while typing']);
    expect(numberHandlerProblem('e => set(parseInt(e.target.value, 10) || 60)')).toBe('falls back to a non-zero number');
    expect(numberHandlerProblem('e => set(Number(e.target.value) || 0.5)')).toBe('falls back to a non-zero number');
    expect(numberHandlerProblem('e => { const n = Number(e.target.value); if (n >= 1) save(n); }')).toBe('commits only inside an if');
    expect(numberHandlerProblem('e => set(Number(e.target.value) || 0)')).toBeNull();
    expect(numberHandlerProblem("e => { if (e.target.value === '') clear(); else set(e.target.value); }")).toBeNull();
  });
});
