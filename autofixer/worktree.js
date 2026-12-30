/** Manage disposable Git worktrees and apply or reverse validated patches. */
import { spawn } from '../server/lib/childProcess.js';
import { writeFile, rm, mkdir, readdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { waitForChild, COMMAND_TIMEOUT_MS } from './childProcess.js';
import { withoutServerSecretsEnv } from '../server/lib/serverSecretEnv.js';

/**
 * Run git and settle (never reject) with { code, stdout, stderr }. Outside the
 * request lifecycle a thrown spawn error would crash the process, so we resolve
 * an error shape instead.
 */
export async function execGit(gitArgs, cwd, { timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  // Reject caller bugs before git can fall back to the autofixer checkout.
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    throw new Error(`execGit requires a working directory: git ${gitArgs.join(' ')}`);
  }
  let child;
  try {
    child = spawn('git', gitArgs, {
      cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...withoutServerSecretsEnv(), GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (error) {
    return { code: -1, stdout: '', stderr: error.message };
  }
  const result = await waitForChild(child, { timeoutMs });
  const failure = result.timedOut
    ? `git timed out after ${timeoutMs / 1000}s; CLI cleanup ${result.cleanupConfirmed ? 'confirmed' : 'unconfirmed'}, command outcome unknown`
    : result.error?.message;
  return { code: result.code, stdout: result.stdout, stderr: failure ? [result.stderr, failure].filter(Boolean).join('\n') : result.stderr };
}

/** True when repoPath is inside a git work tree. A missing path is a definite
 * no — never a reason to ask git about the autofixer's own cwd (#4554). */
export async function isGitRepo(repoPath) {
  if (typeof repoPath !== 'string' || repoPath.trim() === '') return false;
  const { code, stdout } = await execGit(['rev-parse', '--is-inside-work-tree'], repoPath);
  return code === 0 && stdout.trim() === 'true';
}

/**
 * Create a disposable, detached worktree at HEAD so the agent's edits live in
 * an isolated checkout that can be discarded wholesale. Returns { path } or
 * { error }.
 *
 * @param {string} repoPath  live checkout
 * @param {string} parentDir directory to hold the worktree
 * @param {string} id        unique session id
 */
export async function createDisposableWorktree(repoPath, parentDir, id) {
  if (typeof repoPath !== 'string' || repoPath.trim() === '') {
    return { error: 'no repo path — refusing to isolate against the autofixer\u2019s own working directory' };
  }
  const path = join(parentDir, id);
  await mkdir(parentDir, { recursive: true }).catch(() => {});
  const { code, stderr } = await execGit(['worktree', 'add', '--detach', path, 'HEAD'], repoPath);
  if (code !== 0) return { error: stderr.trim() || `git worktree add exited ${code}` };
  return { path };
}

/**
 * Stage everything the agent changed and return the resulting diff (new files
 * included). Empty string when the agent made no edits.
 */
export async function collectWorktreeDiff(worktreePath) {
  await execGit(['add', '-A'], worktreePath);
  const { stdout } = await execGit([
    '-c', 'core.quotePath=false',
    '--no-pager', 'diff', '--cached', '--no-color',
    '--no-ext-diff', '--no-textconv', '--no-renames',
  ], worktreePath);
  return stdout;
}

/** Remove the disposable worktree and prune the admin entry. Best-effort. */
export async function removeWorktree(repoPath, worktreePath) {
  await execGit(['worktree', 'remove', '--force', worktreePath], repoPath);
  await execGit(['worktree', 'prune'], repoPath);
  await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
}

/**
 * Remove every worktree left in `parentDir` by a repair a restart interrupted.
 * The daemon runs one repair at a time, so at startup nothing there is in use.
 * Each entry is unregistered from the repository that owns it (found via its
 * git common dir) before the directory is deleted. Only directories are
 * worktrees: stray files such as macOS .DS_Store are left alone and not
 * reported. Returns the swept ids.
 */
export async function sweepStaleWorktrees(parentDir) {
  const entries = await readdir(parentDir, { withFileTypes: true }).catch(() => []);
  const swept = [];
  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    const id = dirent.name;
    const entry = join(parentDir, id);
    const { code, stdout } = await execGit(['rev-parse', '--git-common-dir'], entry);
    if (code === 0 && stdout.trim()) {
      const repoPath = dirname(resolve(entry, stdout.trim()));
      await execGit(['worktree', 'remove', '--force', entry], repoPath);
      await execGit(['worktree', 'prune'], repoPath);
    }
    await rm(entry, { recursive: true, force: true }).catch(() => {});
    swept.push(id);
  }
  return swept;
}

/**
 * Apply a validated diff to the live checkout. `git apply --check` first so a
 * non-applying patch never half-lands. Returns { ok } or { error }.
 */
export async function applyDiffToLive(repoPath, diff, tmpDir) {
  const patchFile = join(tmpDir, `autofix-${randomBytes(6).toString('hex')}.patch`);
  await writeFile(patchFile, diff.endsWith('\n') ? diff : `${diff}\n`);
  const check = await execGit(['apply', '--check', '--whitespace=nowarn', patchFile], repoPath);
  if (check.code !== 0) {
    await rm(patchFile, { force: true }).catch(() => {});
    return { error: `patch does not apply cleanly: ${check.stderr.trim()}` };
  }
  const applied = await execGit(['apply', '--whitespace=nowarn', patchFile], repoPath);
  await rm(patchFile, { force: true }).catch(() => {});
  if (applied.code !== 0) return { error: `git apply failed: ${applied.stderr.trim()}` };
  return { ok: true };
}

/**
 * Reverse-apply a previously-applied diff, restoring the live checkout. Used
 * when a promoted fix applied cleanly but the process restart then failed — so
 * we don't leave the live tree mutated (which would make the next cycle either
 * double-apply or fail `git apply --check` forever). Best-effort.
 */
export async function revertDiffFromLive(repoPath, diff, tmpDir) {
  const patchFile = join(tmpDir, `autofix-revert-${randomBytes(6).toString('hex')}.patch`);
  await writeFile(patchFile, diff.endsWith('\n') ? diff : `${diff}\n`);
  const reverted = await execGit(['apply', '--reverse', '--whitespace=nowarn', patchFile], repoPath);
  await rm(patchFile, { force: true }).catch(() => {});
  if (reverted.code !== 0) return { error: `git apply --reverse failed: ${reverted.stderr.trim()}` };
  return { ok: true };
}
