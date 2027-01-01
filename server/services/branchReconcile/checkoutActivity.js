/**
 * Reads whether somebody still works on an unfinished branch, for the
 * reconcile scan and for a worker's recheck before it changes the branch (#26389).
 *
 * A leaf so the claim-ownership recheck can ask the scan's question without
 * importing branch reconciliation, which statically imports that recheck.
 */
import { execGit } from '../../lib/execGit.js';
import { endedOwnerAt } from '../../lib/claimContinuation.js';
import { probeProcessCwdInside } from '../../lib/processCwdProbe.js';
import { isPidConfirmedDead } from '../../lib/processLiveness.js';
import { decideBranchHandover, decideWith } from '../branchRetirementDecision.js';
import { readCheckoutPresence } from '../worktree/status.js';
import { checkoutIdleMs } from './checkoutIdle.js';

/** Time since the commit at a branch's tip was made, or null when unreadable. */
async function tipCommitAgeMs(repoPath, ref) {
  const log = await execGit(['log', '-1', '--format=%ct', ref, '--'], repoPath, { ignoreExitCode: true }).catch(() => null);
  const seconds = log?.exitCode === 0 ? Number(log.stdout.trim() || NaN) : NaN;
  return Number.isFinite(seconds) ? Math.max(0, Date.now() - seconds * 1000) : null;
}

/**
 * Why this unfinished branch must not go to an agent yet, with the time to ask
 * again; null when it may go.
 *
 * @param {{ repoPath: string, branch: string, checkoutPath?: string|null, agents: object[]|null, tipRef?: string }} input
 *   agents: the run registry, which says whether the run that owned the branch ended
 *   tipRef: the ref whose tip stands in for a checkout, when that is not the local branch
 * @param {{ probeProcess?: (dir: string) => Promise<boolean|null> }} [options] one shared process listing for a scan of many branches
 * @returns {Promise<{ reason: string, retryAt: string }|null>}
 */
export async function readBranchHandoverHold({ repoPath, branch, checkoutPath = null, agents, manualReconcile = false, tipRef = `refs/heads/${branch}` }, { probeProcess = probeProcessCwdInside } = {}) {
  const endedRunAt = endedOwnerAt({ agents, branchName: branch, holderPath: checkoutPath, sourceWorkspace: repoPath });
  const decision = await decideWith(facts => decideBranchHandover({ checkoutPath, endedRunAt, manualReconcile, facts }), {
    checkoutPresent: () => readCheckoutPresence(checkoutPath),
    checkoutProcess: () => probeProcess(checkoutPath),
    idleMs: () => checkoutIdleMs(checkoutPath),
    tipAgeMs: () => tipCommitAgeMs(repoPath, tipRef),
  });
  return decision.hold ?? null;
}

/**
 * Whether a checkout's `git worktree lock` still stands for somebody. Agent
 * tools lock their checkout with a reason that names their process, for example
 * `(pid 1234)`, and leave the lock behind when they die: such a lock counts only
 * while a process it names may be alive. A lock that names none is a decision
 * and always counts. Removing a locked checkout does not ask this.
 */
export function isWorktreeLockHeld({ locked, lockReason } = {}, { isDead = isPidConfirmedDead } = {}) {
  if (!locked) return false;
  const pids = [...String(lockReason ?? '').matchAll(/\bpid\b[\s:=#]*(\d+)/gi)].map(match => Number(match[1]));
  return !pids.length || !pids.every(pid => isDead(pid));
}
