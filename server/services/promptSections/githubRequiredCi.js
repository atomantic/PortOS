// Resolve GitHub base-branch check requirements for managed-app prompts.

import { resolveAppForgeTarget } from '../../lib/workTracker.js';
import { resolveForgeExecOptions } from '../forgeExecOptions.js';
import { readRequiredCheckNamesForBase } from '../prView.js';

const REQUIRED_CI_TTL_MS = 10 * 60 * 1000;
const requirements = new Map();

async function readRequirements(app, base) {
  const { target } = await resolveAppForgeTarget(app);
  if (target?.forge !== 'github') return null;
  const options = await resolveForgeExecOptions(app.repoPath, { forgeAccount: app.forgeAccount });
  if (!base) {
    const { execGh } = await import('../github/github.js');
    base = (await execGh(['repo', 'view', target.repoSpec, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'],
      undefined, options)).trim();
  }
  if (!base) return null;
  const names = await readRequiredCheckNamesForBase(base, { ...options, repoSpec: target.repoSpec });
  return { base, names };
}

/** Share one in-flight lookup and cache its verdict, including unknown, for ten minutes. */
export function readGithubPromptRequirements(app, { base = null } = {}) {
  if (!app?.repoPath) return null;
  const key = JSON.stringify([app.id, app.repoPath, app.forgeAccount || null, app.workTracker || null, base]);
  const now = Date.now();
  const cached = requirements.get(key);
  if (cached && cached.expiresAt > now) return cached.promise;
  for (const [entryKey, entry] of requirements) {
    if (entry.expiresAt <= now) requirements.delete(entryKey);
  }
  const entry = { expiresAt: Infinity, promise: null };
  entry.promise = readRequirements(app, base).catch(() => null).then(result => {
    entry.expiresAt = Date.now() + REQUIRED_CI_TTL_MS;
    return result;
  });
  requirements.set(key, entry);
  return entry.promise;
}
