/**
 * Rule: Client code uses `lazyWithReload` (`src/lib/lazyWithReload.js`) instead of bare `React.lazy()` so tab and route switches recover from stale hashed-chunk 404s after a rebuild.
 * Fix: Replace `lazy(() => import(...))` or `React.lazy(() => import(...))` with `lazyWithReload(() => import(...))` imported from `lib/lazyWithReload`.
 * What this guard cannot see:
 *   - Scoped to git-tracked non-test sources under `client/src` (comments masked); dynamic `import('react')` or indirect re-exports are not followed.
 */

import { describe, expect, it } from 'vitest';
import { join } from 'path';
import { trackedSourceFiles } from '../../trackedFiles.js';
import { lineOf, maskComments } from '../../classNameScan.js';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');
const ALLOWED = new Set(['src/lib/lazyWithReload.js']);

const REACT_IMPORT_RE = /import\s+([^'"]+?)\s+from\s+['"]react['"]/g;
const GLOBAL_REACT_LAZY_RE = /\bReact\.lazy\s*\(/g;

/** `<file>:<line>` for each raw `React.lazy` import or call outside `lazyWithReload.js`. */
export function rawReactLazyUsages(rawSource, file) {
  const source = maskComments(rawSource);
  const violations = [];
  const namespaces = new Set();

  for (const match of source.matchAll(REACT_IMPORT_RE)) {
    const clause = match[1].trim();
    const named = clause.match(/\{([^}]*)\}/);
    if (named) {
      for (const part of named[1].split(',')) {
        const [imported] = part.trim().split(/\s+as\s+/);
        if (imported === 'lazy') {
          violations.push(`${file}:${lineOf(source, match.index)} — bare lazy import from 'react'`);
        }
      }
    }
    const defaultOrNs = clause.replace(/\{[^}]*\}/, '').trim();
    const nsMatch = defaultOrNs.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (nsMatch) namespaces.add(nsMatch[1]);
    else {
      const defMatch = defaultOrNs.match(/^([A-Za-z_$][\w$]*)/);
      if (defMatch) namespaces.add(defMatch[1]);
    }
  }

  for (const ns of namespaces) {
    if (ns === 'React') continue;
    const re = new RegExp(`(?<![\\w$.])${ns.replace(/\$/g, '\\$')}\\.lazy\\s*\\(`, 'g');
    for (const match of source.matchAll(re)) {
      violations.push(`${file}:${lineOf(source, match.index)} — ${ns}.lazy()`);
    }
  }

  for (const match of source.matchAll(GLOBAL_REACT_LAZY_RE)) {
    violations.push(`${file}:${lineOf(source, match.index)} — React.lazy()`);
  }

  return violations;
}

describe('lazy import conventions', () => {
  const sources = trackedSourceFiles(CLIENT_ROOT);

  it('scans a populated client tree', () => {
    expect(sources.length).toBeGreaterThan(100);
  });

  it('flags raw lazy imports and React.lazy calls while ignoring comments and lazyWithReload', () => {
    expect(rawReactLazyUsages("import { lazy, Suspense } from 'react';\nconst X = lazy(() => import('./X'));", 'src/a.jsx')).toHaveLength(1);
    expect(rawReactLazyUsages("import { lazy as loadLazy } from 'react';", 'src/a.jsx')).toHaveLength(1);
    expect(rawReactLazyUsages("import * as R from 'react';\nconst X = R.lazy(() => import('./X'));", 'src/a.jsx')).toHaveLength(1);
    expect(rawReactLazyUsages("const X = React.lazy(() => import('./X'));", 'src/a.jsx')).toHaveLength(1);
    expect(rawReactLazyUsages("// import { lazy } from 'react';\n// React.lazy(() => import('./X'))\nimport { lazyWithReload } from '../lib/lazyWithReload';\nconst X = lazyWithReload(() => import('./X'));", 'src/a.jsx')).toEqual([]);
  });

  it('disallows bare React.lazy outside client/src/lib/lazyWithReload.js', () => {
    const violations = sources
      .filter((file) => !ALLOWED.has(file))
      .flatMap((file) => rawReactLazyUsages(readText(join(CLIENT_ROOT, file)), file));
    expect(violations).toEqual([]);
  });
});
