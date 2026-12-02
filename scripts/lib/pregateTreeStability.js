/** Verify that pregate validated a working tree that stayed stable from planning through execution. */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { worktreeStatus } from './pregateGitState.js';

/**
 * Hash the exact working tree as it stands: tracked, modified, deleted and
 * untracked files alike, ignored files excluded.
 *
 * Builds a throwaway index (a copy of the real one, so git reuses its stat
 * cache instead of rehashing every file), stages the whole tree into it and
 * writes a tree object. The real index and HEAD are never touched. `git add -A`
 * and `git commit` share the same ignore rules, so a commit of this same state
 * produces the same tree id.
 */
export function createWorkingTreeHasher(cwd, { env = process.env, indexPath } = {}) {
  const git = (args, extraEnv = {}) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...env, ...extraEnv } }).trim();
  let previousIndex;
  let previousTree;
  return () => {
    const scratch = mkdtempSync(join(tmpdir(), 'portos-pregate-index-'));
    try {
      const temporaryIndex = join(scratch, 'index');
      const liveIndex = indexPath ?? resolve(cwd, git(['rev-parse', '--git-path', 'index']));
      if (existsSync(liveIndex)) {
        copyFileSync(liveIndex, temporaryIndex);
        // Preserve Git's racy-clean check for same-size edits. A plain copy
        // would make the index newer than entries that Git needs to rehash.
        const { atime, mtime } = statSync(liveIndex);
        utimesSync(temporaryIndex, atime, mtime);
      }
      const indexEnv = { GIT_INDEX_FILE: temporaryIndex };
      git(['add', '-A', '--', '.'], indexEnv);
      const index = readFileSync(temporaryIndex);
      // Each snapshot stages from the live index so ignore rules and staged
      // membership still apply. Identical index bytes describe the same tree.
      if (!previousIndex?.equals(index)) {
        previousTree = git(['write-tree'], indexEnv);
        previousIndex = index;
      }
      return previousTree;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
}

function describeChangedPaths(repoRoot, before, after) {
  try {
    // Keep Git's quoting so tabs and newlines in filenames cannot forge output lines.
    const output = execFileSync('git', [
      '-c', 'core.quotePath=true', 'diff-tree', '-r', '--name-status', '--no-color', '--no-renames',
      '--ignore-submodules=none', before, after, '--',
    ], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const paths = output.split('\n').filter(Boolean);
    const limit = 20;
    const lines = paths.slice(0, limit).map(path => `  ${path}`);
    if (paths.length > limit) lines.push(`  and ${paths.length - limit} more`);
    return lines.length ? `\n${lines.join('\n')}` : '';
  } catch {
    // The stability verdict still applies if Git cannot describe the delta.
    return '';
  }
}

export function finalizePregateVerdict(repoRoot, { results, verdict }, {
  repo, tree, hashWorkingTree, initiallyClean, initialHashError, owner,
}) {
  let { failure, exitCode } = verdict ?? { failure: null, exitCode: 0 };
  // Distinguish cancellation before the last stage from a signal after validation completed.
  if (owner.signal && !failure && results.some((stage) => stage.status === 'not-run')) {
    writeSync(2, `❌ Pregate incomplete: owner_pid=${process.pid} received_signal=${owner.signal} between stages.\n`);
    failure = `❌ Pregate incomplete: cancelled by ${owner.signal} before every stage ran.`;
    exitCode = 128 + constants.signals[owner.signal];
  }

  let treeAfterRun = null;
  try {
    if (initialHashError) throw new Error(initialHashError);
    const after = initiallyClean ? worktreeStatus(repoRoot) : null;
    treeAfterRun = after?.head === repo.head && after.files.length === 0 && after.conflicts.length === 0
      ? repo.tree
      : hashWorkingTree();
  } catch (error) {
    failure ??= `❌ Cannot verify working tree stability: ${error.message}`;
    if (exitCode === 0) exitCode = 2;
  }
  // Synchronous: a piped stderr is written asynchronously, and the self-signal
  // below would drop these lines before they flush.
  if (tree !== treeAfterRun && !failure) {
    failure = `❌ The working tree changed while pregate ran (${tree.slice(0, 12)} → ${treeAfterRun?.slice(0, 12) ?? 'unhashable'}); rerun on the resulting tree.`;
    if (treeAfterRun) failure += describeChangedPaths(repoRoot, tree, treeAfterRun);
    exitCode = 1;
  }
  if (failure) writeSync(2, `${failure}\n`);
  else if (owner.signal) writeSync(2, `⚠️ Received ${owner.signal} after every stage passed.\n`);

  return { failure, exitCode };
}
