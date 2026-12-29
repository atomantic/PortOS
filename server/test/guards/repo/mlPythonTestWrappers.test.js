/** Guard: every tracked Python test file under scripts/ml/ must have a Vitest .test.js wrapper. */
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

const normalizePosix = (filePath) => String(filePath).replace(/\\/g, '/');

export const ML_PYTHON_TEST_RE = /^scripts\/ml\/(?:.+\/)?(?:.+_test\.py|test_.+\.py)$/;
export const ML_VITEST_WRAPPER_RE = /^scripts\/ml\/(?:.+\/)?[^/]+\.test\.js$/;
const UNITTEST_DISCOVER_RE = /\bunittest\b[\s\S]{0,60}\bdiscover\b/;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Returns tracked `scripts/ml/` Python test files (`*_test.py` or `test_*.py`)
 * that are neither referenced directly by a tracked `scripts/ml/**\/*.test.js`
 * wrapper nor covered by a same-directory wrapper running `unittest discover`.
 * No exemption list: every ML Python test file must be reachable from CI.
 */
export function findUnwrappedMlPythonTests(trackedPaths, readSource) {
  const normalized = trackedPaths.map(normalizePosix);
  const pyTests = normalized.filter((filePath) => ML_PYTHON_TEST_RE.test(filePath)).sort();
  if (pyTests.length === 0) return [];

  const wrappers = normalized
    .filter((filePath) => ML_VITEST_WRAPPER_RE.test(filePath))
    .map((filePath) => ({
      path: filePath,
      dir: posix.dirname(filePath),
      source: readSource(filePath),
    }));

  const discoverDirs = new Set(
    wrappers.filter(({ source }) => UNITTEST_DISCOVER_RE.test(source)).map(({ dir }) => dir),
  );

  return pyTests.filter((pyPath) => {
    if (discoverDirs.has(posix.dirname(pyPath))) return false;
    const base = posix.basename(pyPath);
    const tokenRe = new RegExp(`(?:^|[^\\w.-])${escapeRegExp(base)}(?:[^\\w.-]|$)`);
    return !wrappers.some(({ source }) => tokenRe.test(source));
  });
}

describe('scripts/ml Python test Vitest wrapper guard', () => {
  it('flags an unwrapped *_test.py file and accepts direct references or same-dir unittest discover', () => {
    const sources = new Map([
      ['scripts/ml/direct.test.js', "execFileSync(py, [join(dir, './direct_test.py')])"],
      ['scripts/ml/sub/pkg.test.js', "execFileSync(py, ['-B', '-m', 'unittest', 'discover', '-s', dir])"],
      ['server/services/other.test.js', '// mentions unwrapped_test.py only in a server test comment'],
      ['scripts/ml/prefix.test.js', "execFileSync(py, [join(dir, './my_unwrapped_test.py')])"],
    ]);
    const tracked = [
      'scripts/ml/direct_test.py',
      'scripts/ml/direct.test.js',
      'scripts/ml/sub/test_unit.py',
      'scripts/ml/sub/pkg.test.js',
      'scripts/ml/unwrapped_test.py',
      'scripts/ml/my_unwrapped_test.py',
      'scripts/ml/prefix.test.js',
      'server/services/other.test.js',
    ];
    expect(findUnwrappedMlPythonTests(tracked, (filePath) => sources.get(filePath) ?? '')).toEqual([
      'scripts/ml/unwrapped_test.py',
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
