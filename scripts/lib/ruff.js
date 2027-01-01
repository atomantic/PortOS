/**
 * Pinned ruff: the Python syntax and Pyflakes linter CI and pregate share.
 *
 * Many ML scripts under scripts/ml/ skip runtime tests when optional packages
 * are absent, so CI never parses them without a static pass. Ruff catches
 * syntax errors (E9) and Pyflakes defects (F: undefined names, unused imports,
 * empty f-strings) in under a second without installing ML dependencies.
 * The version and the linux/amd64 archive SHA-256 are pinned here only;
 * scripts/install-ruff.js reads them for CI acquisition.
 *
 * Builtins only: ci-test-plan.js imports this before `npm ci` runs.
 */
import { spawnSync } from 'node:child_process';

export const RUFF_VERSION = '0.17.6';
export const RUFF_SHA256_LINUX_AMD64 = '94b33791f48cd54ab35ad673a443a5c001d3e6d87effeaba9899070b700d45f3';
export const PYTHON_FILE_RE = /\.py$/;
export const RUFF_CONFIG_RE = /^ruff\.toml$/;
const RUFF_TOOLING_FILES = Object.freeze([
  'scripts/lib/ruff.js',
  'scripts/lib/ciToolArchive.js',
  'scripts/install-ruff.js',
  'scripts/run-ruff.js',
  'scripts/fixtures/ruff/undefined-name.py',
]);

// Known-bad fixtures are only linted when passed explicitly as positional paths.
const EXCLUDED_PYTHON_FILE_RE = /^scripts\/fixtures\/ruff\//;

/** Repo-relative Python files eligible for ruff among a path list. */
export function selectPythonFiles(repoFiles) {
  return repoFiles.filter((path) => PYTHON_FILE_RE.test(path) && !EXCLUDED_PYTHON_FILE_RE.test(path));
}

/** True when a changed-file list touches ruff.toml. */
export function touchesRuffConfig(repoFiles) {
  return repoFiles.some((path) => RUFF_CONFIG_RE.test(path));
}

/** True when a changed-file list touches ruff's own pin, installer, runner, or proof fixture. */
export function touchesRuffTooling(repoFiles) {
  return repoFiles.some((path) => RUFF_TOOLING_FILES.includes(path));
}

/** Extract the version number from `ruff --version` output (e.g. `ruff 0.17.6`), or null. */
export function parseRuffVersion(output) {
  const match = String(output ?? '').trim().match(/^ruff\s+(\d+\.\d+\.\d+)/);
  return match ? match[1] : null;
}

function defaultRun(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  return result.error || result.status !== 0 ? null : result.stdout;
}

/**
 * Can this machine run the pinned ruff the way CI does? Pure given `run`.
 *
 * Requires the exact pinned version, because a different ruff release can
 * accept or reject a file CI would not.
 */
export function probeRuff({ env = process.env, run = defaultRun } = {}) {
  const bin = env.RUFF_BIN || 'ruff';
  const version = parseRuffVersion(run(bin, ['--version']));
  if (version === null) {
    return { ok: false, bin, reason: `no ruff at ${env.RUFF_BIN ? 'RUFF_BIN' : 'PATH'} (need ${RUFF_VERSION})` };
  }
  if (version !== RUFF_VERSION) {
    return { ok: false, bin, reason: `found ruff ${version}, not the pinned ${RUFF_VERSION}` };
  }
  return { ok: true, bin, version };
}
