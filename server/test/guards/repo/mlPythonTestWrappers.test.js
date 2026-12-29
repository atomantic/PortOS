/** Guard: every tracked Python test file under scripts/ml/ must have a Vitest .test.js wrapper. */
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

const normalizePosix = (filePath) => String(filePath).replace(/\\/g, '/');

export const ML_PYTHON_TEST_RE = /^scripts\/ml\/(?:.+\/)?(?:.+_test\.py|test_.+\.py)$/;
export const ML_VITEST_WRAPPER_RE = /^scripts\/ml\/(?:.+\/)?[^/]+\.test\.js$/;
const JS_TOKEN_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const UNITTEST_DISCOVER_CALL_RE = /\[([^\]]*['"`]unittest['"`]\s*,\s*['"`]discover['"`][^\]]*)\]/g;
const DISCOVER_PATTERN_RE = /(?:'(?:-p|--pattern)'|"(?:-p|--pattern)"|`(?:-p|--pattern)`)\s*,\s*(?:'([^']+)'|"([^"]+)"|`([^`$]+)`)|(?:'(?:--pattern=|-p)([^']+)'|"(?:--pattern=|-p)([^"]+)"|`(?:--pattern=|-p)([^`$]+)`)/;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const globToRegExp = (pattern) => {
  const escaped = escapeRegExp(pattern).replace(/\\\*/g, '.*').replace(/\\\?/g, '.');
  return new RegExp(`^${escaped}$`);
};

const stripJsComments = (source) =>
  source.replace(JS_TOKEN_RE, (token) => (token.startsWith('//') || token.startsWith('/*') ? ' ' : token));

function extractReferencedPythonPaths(wrapperDir, source) {
  const paths = new Set();
  for (const [token] of source.matchAll(JS_TOKEN_RE)) {
    if (token.startsWith('//') || token.startsWith('/*')) continue;
    const raw = token.slice(1, -1);
    if (!raw.endsWith('.py') || /[\s$`]/.test(raw)) continue;
    const normalized = normalizePosix(raw);
    if (normalized.startsWith('/')) continue;
    const resolved = /^(?:\.\/)?scripts\/ml\//.test(normalized)
      ? posix.normalize(normalized)
      : posix.normalize(posix.join(wrapperDir, normalized));
    paths.add(resolved);
  }
  return paths;
}

function extractDiscoverPatterns(source) {
  const code = stripJsComments(source);
  const patterns = [];
  for (const [, args] of code.matchAll(UNITTEST_DISCOVER_CALL_RE)) {
    const match = args.match(DISCOVER_PATTERN_RE);
    const pattern = match ? match.slice(1).find(Boolean) : 'test*.py';
    patterns.push(globToRegExp(pattern));
  }
  return patterns;
}

/**
 * Returns tracked `scripts/ml/` Python test files (`*_test.py` or `test_*.py`)
 * that are neither referenced by wrapper-relative or repo-relative path from a
 * tracked `scripts/ml/**\/*.test.js` wrapper nor matched by a same-directory
 * wrapper's `unittest discover` pattern (default `test*.py`, or explicit `-p`/`--pattern`).
 * No exemption list: every ML Python test file must be reachable from CI.
 */
export function findUnwrappedMlPythonTests(trackedPaths, readSource) {
  const normalized = trackedPaths.map(normalizePosix);
  const pyTests = normalized.filter((filePath) => ML_PYTHON_TEST_RE.test(filePath)).sort();
  if (pyTests.length === 0) return [];

  const coveredPaths = new Set();
  const discoverPatternsByDir = new Map();

  for (const filePath of normalized) {
    if (!ML_VITEST_WRAPPER_RE.test(filePath)) continue;
    const dir = posix.dirname(filePath);
    const source = readSource(filePath);
    for (const refPath of extractReferencedPythonPaths(dir, source)) {
      coveredPaths.add(refPath);
    }
    const patterns = extractDiscoverPatterns(source);
    if (patterns.length > 0) {
      const existing = discoverPatternsByDir.get(dir) ?? [];
      existing.push(...patterns);
      discoverPatternsByDir.set(dir, existing);
    }
  }

  return pyTests.filter((pyPath) => {
    if (coveredPaths.has(pyPath)) return false;
    const dirPatterns = discoverPatternsByDir.get(posix.dirname(pyPath));
    if (!dirPatterns) return true;
    const base = posix.basename(pyPath);
    return !dirPatterns.some((patternRe) => patternRe.test(base));
  });
}

describe('scripts/ml Python test Vitest wrapper guard', () => {
  it('flags an unwrapped *_test.py file and accepts wrapper-relative/full paths and matching discover patterns', () => {
    const sources = new Map([
      ['scripts/ml/direct.test.js', "execFileSync(py, [join(dir, './direct_test.py')])"],
      ['scripts/ml/fullpath.test.js', "execFileSync(py, [join(root, 'scripts/ml/nested/full_test.py')])"],
      ['scripts/ml/sub/pkg.test.js', "execFileSync(py, ['-B', '-m', 'unittest', 'discover', '-s', dir])"],
      ['scripts/ml/custom/pkg.test.js', "execFileSync(py, ['-B', '-m', 'unittest', 'discover', '-s', dir, '-p', '*_test.py'])"],
      ['server/services/other.test.js', '// mentions unwrapped_test.py only in a server test comment'],
      ['scripts/ml/prefix.test.js', "execFileSync(py, [join(dir, './my_unwrapped_test.py')])"],
    ]);
    const tracked = [
      'scripts/ml/direct_test.py',
      'scripts/ml/direct.test.js',
      'scripts/ml/nested/full_test.py',
      'scripts/ml/fullpath.test.js',
      'scripts/ml/sub/test_unit.py',
      'scripts/ml/sub/pkg.test.js',
      'scripts/ml/custom/suffix_test.py',
      'scripts/ml/custom/pkg.test.js',
      'scripts/ml/unwrapped_test.py',
      'scripts/ml/my_unwrapped_test.py',
      'scripts/ml/prefix.test.js',
      'server/services/other.test.js',
    ];
    expect(findUnwrappedMlPythonTests(tracked, (filePath) => sources.get(filePath) ?? '')).toEqual([
      'scripts/ml/unwrapped_test.py',
    ]);
  });

  it('flags same-dir *_test.py not matched by unittest discover default test*.py pattern', () => {
    const sources = new Map([
      ['scripts/ml/sub/pkg.test.js', "execFileSync(py, ['-B', '-m', 'unittest', 'discover', '-s', dir])"],
      ['scripts/ml/custom/pkg.test.js', "execFileSync(py, ['-B', '-m', 'unittest', 'discover', '-s', dir, '--pattern=*_test.py'])"],
    ]);
    const tracked = [
      'scripts/ml/sub/test_unit.py',
      'scripts/ml/sub/orphan_test.py',
      'scripts/ml/sub/pkg.test.js',
      'scripts/ml/custom/matched_test.py',
      'scripts/ml/custom/test_unmatched.py',
      'scripts/ml/custom/pkg.test.js',
    ];
    expect(findUnwrappedMlPythonTests(tracked, (filePath) => sources.get(filePath) ?? '')).toEqual([
      'scripts/ml/custom/test_unmatched.py',
      'scripts/ml/sub/orphan_test.py',
    ]);
  });

  it('scopes relative wrapper references to the wrapper directory rather than unscoped basenames', () => {
    const sources = new Map([
      ['scripts/ml/a/a.test.js', "execFileSync(py, [join(dir, './test_common.py')])"],
      ['scripts/ml/c/c.test.js', "execFileSync(py, [join(dir, '../d/test_shared.py')])"],
    ]);
    const tracked = [
      'scripts/ml/a/test_common.py',
      'scripts/ml/a/a.test.js',
      'scripts/ml/b/test_common.py',
      'scripts/ml/c/c.test.js',
      'scripts/ml/d/test_shared.py',
    ];
    expect(findUnwrappedMlPythonTests(tracked, (filePath) => sources.get(filePath) ?? '')).toEqual([
      'scripts/ml/b/test_common.py',
    ]);
  });

  it('every tracked Python test file under scripts/ml/ has a Vitest .test.js wrapper', () => {
    const files = trackedFiles(REPO_ROOT, ['scripts/ml']);
    const pyTests = files.map(normalizePosix).filter((filePath) => ML_PYTHON_TEST_RE.test(filePath));
    expect(pyTests.length).toBeGreaterThanOrEqual(22);

    const unwrapped = findUnwrappedMlPythonTests(files, (relPath) => readText(join(REPO_ROOT, ...relPath.split('/'))));
    expect(
      unwrapped,
      `Unwrapped Python test file(s) under scripts/ml/: ${unwrapped.join(', ')}. `
        + 'Add a Vitest .test.js wrapper following scripts/ml/AGENTS.md so CI executes them.',
    ).toEqual([]);
  });
});
