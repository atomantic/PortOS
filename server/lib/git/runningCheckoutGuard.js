/**
 * Test-runner guard that keeps automatic git sweeps off the repository holding the running PortOS code.
 *
 * The built-in PortOS app's `repoPath` is the checkout itself, so a suite that
 * reaches Repo Sync or branch reconciliation without a stub would rebase, delete
 * branches and worktrees, and drop stashes on the developer's own repository.
 * Linked worktrees share refs and stashes, so identity is the git common
 * directory. It is read straight from disk so a suite's git mocks cannot blind
 * the guard. Inert outside a test runner.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTestRunner } from '../runtimeEnv.js';

const RUNNING_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Canonical git common directory for the checkout containing `path`, or null outside one. */
function commonDirectoryOf(path) {
  for (let dir = realpathSync.native(path); ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git');
    if (!existsSync(dotGit)) {
      if (dir === dirname(dir)) return null;
      continue;
    }
    // A linked worktree's `.git` is a pointer file, and its git dir names the shared one.
    const isDirectory = statSync(dotGit).isDirectory();
    const target = isDirectory ? dotGit : resolve(dir, readFileSync(dotGit, 'utf8').replace(/^gitdir:/, '').trim());
    if (existsSync(join(target, 'HEAD'))) {
      // Canonical first: a relative `commondir` is relative to the real directory, not a symlink to it.
      const gitDir = realpathSync.native(target);
      const pointer = join(gitDir, 'commondir');
      const common = existsSync(pointer) ? resolve(gitDir, readFileSync(pointer, 'utf8').trim()) : gitDir;
      return existsSync(common) ? realpathSync.native(common) : null;
    }
    // A dead pointer is no checkout, and git reports it. Git skips an invalid
    // `.git` directory and keeps climbing, so the guard does too.
    if (!isDirectory) return null;
    if (dir === dirname(dir)) return null;
  }
}

/**
 * Why an automatic git sweep of `repoPath` must not run, or null when it may.
 * @param {string} repoPath
 * @param {string} [runningRoot] - checkout to protect; tests point it at a sandbox
 * @returns {string|null}
 */
export function runningCheckoutRefusal(repoPath, runningRoot = RUNNING_ROOT) {
  if (!isTestRunner() || !repoPath || !existsSync(repoPath)) return null;
  // A repository that cannot be identified is not provably safe, so it is refused too.
  try {
    const running = commonDirectoryOf(runningRoot);
    if (!running || commonDirectoryOf(repoPath) !== running) return null;
  } catch (error) {
    return `refused under the test runner: could not identify the repository, so no git command was run (${error.message})`;
  }
  return 'refused under the test runner: this repository holds the running PortOS code, so no git command was run — point the test at a throwaway repository';
}
