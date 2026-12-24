/**
 * How long a checkout has sat unchanged: the newest mtime of its directory,
 * index, HEAD log and uncommitted files.
 *
 * A leaf so worktree cleanup can apply the same idle floor as branch
 * reconciliation without importing it: reconciliation statically imports the
 * worktree modules, and the old lazy import back held both in one CI-selection
 * cycle (#12285, #17499).
 */
import { lstat, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { execGit } from '../../lib/execGit.js';
import { classifyWorktreeDirt, readWorktreeStatus } from '../worktree/status.js';

const mtimeOf = (path, read = stat) => read(path).then(st => st.mtimeMs, error => (error.code === 'ENOENT' ? 0 : null));

// Deleting a file changes only the directory that held it, which may be gone too.
async function changedPathMtime(worktreePath, path) {
  const root = resolve(worktreePath);
  for (let current = resolve(root, path); current !== root; current = dirname(current)) {
    const mtime = await mtimeOf(current, lstat);
    if (mtime !== 0) return mtime;
  }
  return 0;
}

/**
 * Time since the checkout last changed. An edit to a nested file moves neither
 * the directory, the index nor the HEAD log, so the files Git reports as
 * changed count too (#26389); PortOS's own scratch files do not. Null when
 * anything is unreadable. The read never refreshes the index, which would
 * itself look like activity.
 */
export async function checkoutIdleMs(worktreePath) {
  const gitDir = (await execGit(['rev-parse', '--absolute-git-dir'], worktreePath).catch(() => null))?.stdout?.trim();
  const status = gitDir ? await readWorktreeStatus(worktreePath) : null;
  if (status === null) return null;
  const { realChangePaths, lockfilePaths } = classifyWorktreeDirt(status);
  const stamps = await Promise.all([
    ...[worktreePath, join(gitDir, 'index'), join(gitDir, 'logs', 'HEAD')].map(path => mtimeOf(path)),
    ...[...realChangePaths, ...lockfilePaths].map(path => changedPathMtime(worktreePath, path)),
  ]);
  if (stamps.some(stamp => stamp === null)) return null;
  return Math.max(0, Date.now() - Math.max(...stamps));
}
