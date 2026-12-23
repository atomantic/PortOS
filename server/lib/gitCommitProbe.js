/**
 * Run-window git probe: the machine-checkable "did this run leave a commit behind?" primitive.
 *
 * It answers the success criterion by committer date and identity. Lives in `server/lib/` because several
 * agent paths (finalize, run completion, runner completion, orphan recovery) share the answer.
 */

import { execGit } from './execGit.js';

/**
 * The committer emails that count as this run's own: every explicit one the caller knows (the spawn
 * env's `GIT_COMMITTER_EMAIL`), plus the identity git itself would commit with in the checkout
 * (`git var GIT_COMMITTER_IDENT`), since a commit made under the checkout's identity inside the
 * run's own checkout is still local work. Empty when none resolves.
 */
async function resolveCommitterEmails(workspacePath, committerEmail) {
  const explicit = (Array.isArray(committerEmail) ? committerEmail : [committerEmail])
    .filter(email => typeof email === 'string' && email.trim())
    .map(email => email.trim());
  // The address git itself would stamp on a commit here: it also comes from the environment or the
  // user and host name, so `user.email` alone is not enough.
  const result = await execGit(['var', 'GIT_COMMITTER_IDENT'], workspacePath, { ignoreExitCode: true, timeout: 10_000 })
    .catch(() => null);
  const configured = result?.exitCode === 0 ? /<([^<>]+)>/.exec(String(result.stdout))?.[1]?.trim() || '' : '';
  return [...new Set(configured ? [...explicit, configured] : explicit)];
}

/**
 * Count commits reachable from HEAD that fall inside the run window AND were committed by the run's
 * own identity. The date alone is not attribution: a merge or squash commit the code host creates
 * carries the merge time as its committer date, so history pulled into a shared checkout during the
 * window would otherwise read as this agent's work. Commits the agent creates, amends or rebases are
 * stamped now with its own committer identity and still count.
 *
 * Returns null when Git cannot establish a count or no committer identity resolves. Only a
 * successful count proves zero.
 *
 * @param {string} workspacePath
 * @param {number} sinceMs - epoch ms marking the start of the run window
 * @param {Object} [options]
 * @param {string|string[]} [options.committerEmail] - the run's committer email(s) when the spawn env set one
 * @returns {Promise<number|null>}
 */
export async function commitsSince(workspacePath, sinceMs, { committerEmail } = {}) {
  if (!workspacePath || typeof workspacePath !== 'string' || !Number.isFinite(sinceMs)) return null;
  const since = new Date(sinceMs);
  if (Number.isNaN(since.getTime())) return null;
  const emails = await resolveCommitterEmails(workspacePath, committerEmail);
  if (!emails.length) return null;
  // Repeated --committer patterns are alternatives, so a commit by any run identity counts.
  const result = await execGit(
    ['rev-list', '--count', `--since=${since.toISOString()}`, '--fixed-strings', '--regexp-ignore-case',
      ...emails.map(email => `--committer=<${email}>`), 'HEAD'],
    workspacePath,
    { ignoreExitCode: true, timeout: 10_000 },
  ).catch(() => null);
  const value = result?.exitCode === 0 ? result.stdout.trim() : '';
  const count = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(count) ? count : null;
}

/**
 * Coerce an agent record's `startedAt` to epoch ms. In-memory agent maps stamp `Date.now()` (a
 * NUMBER) while persisted records stamp an ISO string; a bare `Date.parse(number)` returns NaN and
 * would silently skip the commit probe for that spawn path.
 *
 * @returns {number} epoch ms, or NaN when there is no usable timestamp.
 */
export function toEpochMs(startedAt) {
  if (typeof startedAt === 'number') return startedAt;
  if (typeof startedAt === 'string') return Date.parse(startedAt);
  if (startedAt instanceof Date) return startedAt.getTime();
  return NaN;
}

/** Did this run leave a commit behind? null preserves an unavailable count. */
export async function committedDuringRun(workspacePath, sinceMs, options) {
  const count = await commitsSince(workspacePath, sinceMs, options);
  return count === null ? null : count > 0;
}
