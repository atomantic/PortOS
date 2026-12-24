/**
 * Biome lint-coverage guard: every tracked JavaScript file in the repository
 * (outside the lib/slashdo submodule and vendored client/vite.reactRefreshRuntime.js)
 * must be matched by CLIENT_LINT_RE, SERVER_LINT_FILE_RE, or SHARED_LINT_FILE_RE
 * so new JS files cannot silently bypass Biome in CI, pregate, or `npm run lint`.
 */
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';
import {
  CLIENT_LINT_RE,
  SERVER_LINT_FILE_RE,
  SHARED_LINT_FILE_RE,
} from '../../../../scripts/lib/serverLintSurface.js';

const EXCLUDED_FILES = new Set([
  // Vendored unchanged from @vitejs/plugin-react; verified for exact parity by
  // client/src/test/viteReactPlugin.test.js.
  'client/vite.reactRefreshRuntime.js',
]);

const isExcluded = (path) => path.startsWith('lib/slashdo/') || EXCLUDED_FILES.has(path);
const isLintCovered = (path) => CLIENT_LINT_RE.test(path)
  || SERVER_LINT_FILE_RE.test(path)
  || SHARED_LINT_FILE_RE.test(path);

describe('Biome lint coverage over tracked JavaScript files', () => {
  const jsFiles = trackedFiles(REPO_ROOT, ['*.js', '*.jsx', '*.mjs', '*.cjs']);

  it('finds tracked JavaScript files to verify', () => {
    expect(jsFiles.length).toBeGreaterThan(0);
  });

  it('covers every tracked JavaScript file outside lib/slashdo/ and vendored client/vite.reactRefreshRuntime.js', () => {
    const uncovered = jsFiles.filter((path) => !isExcluded(path) && !isLintCovered(path));
    expect(
      uncovered,
      'tracked JavaScript files outside Biome lint coverage; add them to the matching biome.jsonc and scripts/lib/serverLintSurface.js',
    ).toEqual([]);
  });

  it('keeps the explicit exclusion list minimal and accurate', () => {
    const tracked = new Set(jsFiles);
    for (const path of EXCLUDED_FILES) {
      expect(tracked.has(path), `${path} should be tracked`).toBe(true);
      expect(isLintCovered(path), `${path} should remain excluded from lint coverage`).toBe(false);
    }
  });
});
