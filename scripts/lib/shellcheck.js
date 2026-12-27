/**
 * Shellcheck helper shared by the CI impact planner, pregate, and run-shellcheck.js.
 *
 * Checks standalone POSIX `sh` and `bash` scripts for quoting, conditional, and
 * syntax defects before merge, excluding `zsh` scripts (which shellcheck does
 * not support and rejects with SC1071) and known-bad test fixtures.
 *
 * Builtins only: ci-test-plan.js imports this before `npm ci` runs.
 */
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { isCompositeActionFile } from './compositeActions.js';

export const SHELL_FILE_RE = /\.sh$/;
export const SHELLCHECK_TOOLING_FILES = Object.freeze([
  'scripts/lib/shellcheck.js',
  'scripts/lib/compositeActions.js',
  'scripts/run-shellcheck.js',
  'scripts/fixtures/shellcheck/unquoted-expansion.sh',
  'scripts/fixtures/shellcheck/unquoted-composite-action.yml',
]);

/** True when a changed-file list touches shellcheck's own helper, extractor, runner, or proof fixtures. */
export function touchesShellcheckTooling(repoFiles) {
  return repoFiles.some((path) => SHELLCHECK_TOOLING_FILES.includes(path));
}

/**
 * The shellcheck version hosted CI's lint job last ran (the runner image in
 * `.github/workflows/ci.yml`). Update it when that image moves. It labels the
 * drift note only: findings come from whichever shellcheck actually runs.
 */
export const SHELLCHECK_HOSTED_VERSION = '0.11.0';

// Known-bad fixtures are only linted when passed explicitly as positional paths.
// shell/ghostty.sh uses #!/bin/zsh, which shellcheck does not support (SC1071).
const EXCLUDED_SHELL_FILE_RE = /^(?:scripts\/fixtures\/shellcheck\/|shell\/ghostty\.sh$)/;
const KNOWN_EXTENSIONLESS_SHELL_FILES = new Set([
  '.githooks/pre-push',
  'server/lib/agentGuard/bin/pm2',
]);
const ZSH_SHEBANG_RE = /^#!.*\bzsh\b/;
const POSIX_SHELL_SHEBANG_RE = /^#!\s*(?:\/\S*\/env(?:\s+-\S+)*\s+|\/\S*\/)(?:ba)?sh(?:\s|$)/;

/** True when a script's leading line declares a zsh interpreter. */
export function isZshShebang(content) {
  const firstLine = String(content ?? '').split(/\r?\n/, 1)[0] ?? '';
  return ZSH_SHEBANG_RE.test(firstLine);
}

/** True when a script's leading line declares a POSIX sh or bash interpreter. */
export function isPosixShellShebang(content) {
  const firstLine = String(content ?? '').split(/\r?\n/, 1)[0] ?? '';
  return POSIX_SHELL_SHEBANG_RE.test(firstLine);
}

function isExtensionlessPath(path) {
  const basename = path.slice(path.lastIndexOf('/') + 1);
  return basename.length > 0 && !basename.includes('.');
}

function readFirstLine(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(128);
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, bytes);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Repo-relative POSIX sh / bash scripts and composite actions eligible for shellcheck.
 *
 * Pure over path strings when `repoRoot` is omitted (matching `.sh` files and
 * known extensionless scripts). When `repoRoot` is given, existing `.sh` files
 * whose shebang targets `zsh` are excluded, and extensionless files whose
 * shebang declares POSIX `sh` or `bash` are included.
 */
export function selectShellFiles(repoFiles, { repoRoot } = {}) {
  return repoFiles.filter((path) => {
    if (EXCLUDED_SHELL_FILE_RE.test(path)) return false;
    if (isCompositeActionFile(path)) return true;
    if (SHELL_FILE_RE.test(path)) {
      if (repoRoot) {
        const head = readFirstLine(join(repoRoot, path));
        if (head !== null && isZshShebang(head)) return false;
      }
      return true;
    }
    if (!repoRoot) return KNOWN_EXTENSIONLESS_SHELL_FILES.has(path);
    if (!isExtensionlessPath(path)) return false;
    const head = readFirstLine(join(repoRoot, path));
    return head !== null && !isZshShebang(head) && isPosixShellShebang(head);
  });
}

/** Extract the version number from `shellcheck --version` output, or null. */
export function parseShellcheckVersion(output) {
  const match = String(output ?? '').match(/^version:\s*(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/m);
  return match ? match[1] : null;
}

/**
 * One-line note when the local shellcheck version is not the hosted one, else
 * null. An absent or unparseable version is reported as unknown, never as a match.
 */
export function shellcheckDriftNote(version) {
  if (version && version === SHELLCHECK_HOSTED_VERSION) return null;
  const ran = version ? `shellcheck ${version}` : 'an unknown shellcheck version';
  return `Note: ${ran} ran here; hosted CI last used shellcheck ${SHELLCHECK_HOSTED_VERSION}. A finding may appear in only one of them.`;
}

function defaultRun(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  return result.error || result.status !== 0 ? null : result.stdout;
}

/** Can this machine run shellcheck? Pure given `run`. */
export function probeShellcheck({ env = process.env, run = defaultRun } = {}) {
  const bin = env.SHELLCHECK_BIN || 'shellcheck';
  const output = run(bin, ['--version']);
  if (output === null) {
    return {
      ok: false,
      bin,
      reason: `no shellcheck at ${env.SHELLCHECK_BIN ? 'SHELLCHECK_BIN' : 'PATH'}`,
    };
  }
  return { ok: true, bin, version: parseShellcheckVersion(output) };
}
