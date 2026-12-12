// Run a local Git write and report ordinary nonzero exits as typed refusals.
import { stripAnsi } from '../../lib/ansiStrip.js';
import { execGit } from '../../lib/execGit.js';
import { redactRemoteUrlCredentials } from '../../lib/gitRemote.js';
import { ServerError } from '../../lib/http/serverError.js';

export async function execGitMutation(args, dir, code, options) {
  const result = await execGit(args, dir, { ...options, ignoreExitCode: true });
  if (result.terminated) {
    throw Object.assign(new Error(`git command cancelled by ${result.signal}`), {
      name: 'AbortError', signal: result.signal, terminated: true, exitCode: result.exitCode
    });
  }
  if (result.exitCode !== 0) {
    const diagnostic = stripAnsi(result.stderr).trim() || stripAnsi(result.stdout).trim() || `git exited with code ${result.exitCode}`;
    const message = diagnostic
      .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, redactRemoteUrlCredentials)
      .replace(/[\r\n]+[\t ]*/g, ' ')
      .slice(0, 1024);
    throw Object.assign(new ServerError(message, { status: 409, code }), { exitCode: result.exitCode });
  }
  return result;
}

export async function throwMergeRefusal(dir, error) {
  if (error.code !== 'GIT_MERGE_FAILED') throw error;
  // An unmerged index can also belong to a rebase or cherry-pick.
  const mergeHead = await execGit(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], dir, { ignoreExitCode: true });
  if (mergeHead.exitCode !== 0) throw error;
  const unmerged = await execGit(['diff', '--name-only', '--diff-filter=U', '-z'], dir, { ignoreExitCode: true });
  const conflicted = unmerged.exitCode === 0 ? unmerged.stdout.split('\0').filter(Boolean) : [];
  if (!conflicted.length) throw error;

  const files = conflicted.map(file => JSON.stringify(file)).join(', ');
  const summary = files.length > 768 ? `${files.slice(0, 768)}…` : files;
  throw new ServerError(
    `Merge in progress with conflicts in ${summary}. Resolve the conflicts and commit, or run git merge --abort.`,
    { status: 409, code: 'GIT_MERGE_CONFLICT', context: { conflicted } }
  );
}
