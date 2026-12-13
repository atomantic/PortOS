/**
 * Completion-time "did this run commit?" probe that knows the run's own committer identity.
 *
 * The identity is the one the run was SPAWNED with, recorded by the spawner (agentRunIdentity.js).
 * A run with no record predates that; for it the identity is re-derived from `resolveForgeTokenState`
 * (the spawners' own lookup) and the answer is unknown (null, never zero) whenever the re-derivation
 * cannot be trusted: an inbox-account task (its identity rides provider.envVars, which this lookup
 * never sees), or a pinned forge account whose lookup produced no committer email.
 */

import { committedDuringRun } from '../../lib/gitCommitProbe.js';
import { resolveForgeTokenState } from '../forgeAuth.js';
import { readRunCommitterEmail } from './agentRunIdentity.js';

const IDENTITY_LOOKUP_MS = 8000;
const INBOX_ACCOUNT_KEYS = ['githubNotificationAccount', 'githubNotificationResolve', 'githubSecurityFix', 'githubAccount'];

const probe = (workspacePath, sinceMs, committerEmail) =>
  committedDuringRun(workspacePath, sinceMs, ...(committerEmail ? [{ committerEmail }] : []));

/**
 * @param {string} workspacePath
 * @param {number} sinceMs
 * @param {Object} [run]
 * @param {string} [run.agentId] - locates the identity recorded at spawn
 * @param {Object} [run.taskMetadata] - the task's metadata, for the legacy inbox-account check
 */
export async function committedDuringRunAsRun(workspacePath, sinceMs, { agentId, taskMetadata } = {}) {
  if (!workspacePath || typeof workspacePath !== 'string') return null;
  const recorded = await readRunCommitterEmail(agentId).catch(() => undefined);
  if (recorded !== undefined) return probe(workspacePath, sinceMs, recorded);

  if (INBOX_ACCOUNT_KEYS.some(key => taskMetadata?.[key])) return null;
  const state = await resolveForgeTokenState(workspacePath, { timeoutMs: IDENTITY_LOOKUP_MS }).catch((err) => {
    console.log(`ℹ️ Run committer identity unresolved for ${workspacePath}: ${err.message}`);
    return null;
  });
  if (state === null) return null;
  const email = state?.overlay?.GIT_COMMITTER_EMAIL;
  if (state?.pinned && !email) return null;
  return probe(workspacePath, sinceMs, email);
}
