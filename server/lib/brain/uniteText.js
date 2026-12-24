/**
 * Unites two versions of a text line by line: every line of both is there, and a line they share is there once.
 *
 * Browser-safe: the Daily Log editor uses it too. It is for two versions of the user's own writing with no person at
 * hand to choose: a day written on two machines, or an autosave that meets a newer day.
 */
import { lcsPairs, trimCommonEnds } from '../primitives/lcs.js';

// Past this many cells the part that differs is not compared: both versions of it stay whole.
const CELL_CAP = 4_000_000;

// The lines that hold text, each with the number of blank lines above it (null for the first line).
function readLines(text) {
  const lines = [];
  let blanks = null;
  for (const line of (text || '').split('\n')) {
    if (line.trim()) {
      lines.push({ line, key: line.trimEnd(), blanks });
      blanks = 0;
    } else if (blanks !== null) {
      blanks += 1;
    }
  }
  return lines;
}

function sharedPairs(a, b) {
  const { pre, suf, aMid, bMid } = trimCommonEnds(a.map(({ key }) => key), b.map(({ key }) => key));
  const mid = aMid.length * bMid.length > CELL_CAP ? [] : lcsPairs(aMid, bMid);
  return [
    ...Array.from({ length: pre }, (_, i) => [i, i]),
    ...mid.map(([i, j]) => [i + pre, j + pre]),
    ...Array.from({ length: suf }, (_, i) => [a.length - suf + i, b.length - suf + i]),
  ];
}

/**
 * Where the versions differ, the lines of `first` come before those of `second`.
 *
 * `base` is the text both versions started from, when it is known. A line of it that only one version still has was
 * removed in the other one, and stays removed. Without a base such a line stays, because it can also be a new one.
 */
export function uniteText(first, second, base = '') {
  const a = readLines(first);
  const b = readLines(second);
  const pairs = sharedPairs(a, b);

  // How often a base line is still missing from the shared lines, so a second copy the user adds is not taken for it.
  const removable = new Map();
  for (const { key } of readLines(base)) removable.set(key, (removable.get(key) ?? 0) + 1);
  for (const [i] of pairs) removable.set(a[i].key, (removable.get(a[i].key) ?? 0) - 1);
  const isRemoved = ({ key }) => {
    const left = removable.get(key) ?? 0;
    if (left > 0) removable.set(key, left - 1);
    return left > 0;
  };

  const out = [];
  let sameAsFirst = true;
  const addOwn = (lines, fromFirst) => {
    for (const own of lines) {
      const removed = isRemoved(own);
      if (removed === fromFirst) sameAsFirst = false;
      if (!removed) out.push({ line: own.line, blanks: own.blanks ?? 1 });
    }
  };
  let i = 0;
  let j = 0;
  for (const [nextI, nextJ] of [...pairs, [a.length, b.length]]) {
    addOwn(a.slice(i, nextI), true);
    addOwn(b.slice(j, nextJ), false);
    if (nextI < a.length) out.push({ line: a[nextI].line, blanks: Math.max(a[nextI].blanks ?? 0, b[nextJ].blanks ?? 0) });
    i = nextI + 1;
    j = nextJ + 1;
  }
  if (sameAsFirst) return first || '';
  return out.map(({ line, blanks }, index) => (index ? '\n'.repeat(blanks + 1) : '') + line).join('');
}
