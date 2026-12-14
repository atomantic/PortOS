/** Collect the local files referenced by a stylesheet. */

import { posix } from 'node:path';
import { normalizeRel } from './pathValues.js';

const CSS_REFERENCE = /@(?:import|plugin|config|reference)\s+(?:url\(\s*(['"]?)([^'")\s]+)\1\s*\)|(['"])([^'"]+)\3)/g;

/** The files a CSS file pulls in by a relative `@import`/`@plugin`/`@config`/`@reference`, which no request names. */
export function cssReferences(a, rel) {
  const text = a.fs.read(rel)?.toString('utf8') ?? '';
  const out = [];
  for (const [, , unquoted, , quoted] of text.matchAll(CSS_REFERENCE)) {
    const spec = unquoted ?? quoted;
    if (!spec.startsWith('.')) continue;
    const target = normalizeRel(posix.join(posix.dirname(rel), spec.replace(/[?#].*$/, '')));
    if (!target.startsWith('..') && a.fs.kind(target) === 'file') out.push(target);
  }
  return out;
}
