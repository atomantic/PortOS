/**
 * Completion-time "did this run commit?" probe that knows the run's own committer identity.
 *
 * The spawners overlay `GIT_COMMITTER_EMAIL` from `resolveForgeTokenEnv(workspacePath)` when the
 * repo's owner or the app pins a forge account, so that run's commits carry the pinned identity, not
 * the checkout's `user.email`. Re-deriving the overlay from the same function and input yields the
 * identity without persisting a field (old agent records work too). The lookup is cached per token.
 * If a pinned identity cannot be resolved the answer is unknown (null), never zero.
 */

import { committedDuringRun } from '../../lib/gitCommitProbe.js';
import { resolveForgeTokenEnv } from '../forgeAuth.js';

const IDENTITY_LOOKUP_MS = 8000;

export async function committedDuringRunAsRun(workspacePath, sinceMs) {
  if (!workspacePath || typeof workspacePath !== 'string') return null;
  const overlay = await resolveForgeTokenEnv(workspacePath, { timeoutMs: IDENTITY_LOOKUP_MS }).catch((err) => {
    console.log(`ℹ️ Run committer identity unresolved for ${workspacePath}: ${err.message}`);
    return null;
  });
  if (overlay === null) return null;
  const committerEmail = overlay?.GIT_COMMITTER_EMAIL;
  return committedDuringRun(workspacePath, sinceMs, ...(committerEmail ? [{ committerEmail }] : []));
}
