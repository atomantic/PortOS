// Run a local Git write and report ordinary nonzero exits as typed refusals.
import { stripAnsi } from '../../lib/ansiStrip.js';
import { execGit } from '../../lib/execGit.js';
import { redactRemoteUrlCredentials } from '../../lib/gitRemote.js';
import { ServerError } from '../../lib/http/serverError.js';

const MAX_DIAGNOSTIC_CHARS = 1024;

const diagnosticText = output => stripAnsi(output || '').trim()
  .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, redactRemoteUrlCredentials);

/**
 * Why a push failed. Only a pre-push hook writes to a push's stdout, and its
 * reason is at the end of what can be a whole test log.
 */
export const pushDiagnostic = ({ stdout, stderr }) =>
  diagnosticText(`${stdout || ''}\n${stderr || ''}`).slice(-MAX_DIAGNOSTIC_CHARS);

export async function execGitMutation(args, dir, code, options) {
  const result = await execGit(args, dir, { ...options, ignoreExitCode: true });
  if (result.terminated) {
    throw Object.assign(new Error(`git command cancelled by ${result.signal}`), {
      name: 'AbortError', signal: result.signal, terminated: true, exitCode: result.exitCode
    });
  }
  if (result.exitCode !== 0) {
    const diagnostic = code === 'GIT_PUSH_FAILED' ? pushDiagnostic(result) : diagnosticText(result.stderr) || diagnosticText(result.stdout);
    const message = (diagnostic || `git exited with code ${result.exitCode}`)
      .replace(/[\r\n]+[\t ]*/g, ' ')
      .slice(0, MAX_DIAGNOSTIC_CHARS);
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
