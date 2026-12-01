/** Bind a blocked claim to its issue and check for closure with the app's forge account. */

import { hasClaimFlowContract } from '../lib/claimFlowTaskTypes.js';
import { repoIssueUrlBase, resolveAppForgeTarget } from '../lib/workTracker.js';
import { safeJSONParse } from '../lib/fileUtils.js';
import { withGlabJson } from '../lib/glabArgs.js';
import { expandHome } from '../lib/paths.js';
import { issueNumberFromRef } from './issueReconcile.js';
import { getAppDataForTask } from './agent/agentAppWorkspace.js';
import { execGh } from './github.js';
import { execGlab } from './gitlab.js';
import { resolveForgeExecOptions } from './forgeExecOptions.js';

const isIssueNumber = number => Number.isSafeInteger(number) && number > 0;
const issueRepo = target => repoIssueUrlBase(target) ? `${target.webHost}/${target.fullName}` : null;
const ISSUE_READ_TIMEOUT_MS = 10_000;

export async function stampBlockedClaimIssue(task, taskUpdate, agent, observedBranch = null) {
  if (taskUpdate?.status !== 'blocked' || taskUpdate.metadata?.blockedCategory === 'user-terminated'
    || !hasClaimFlowContract(task)) return;
  const metadata = agent?.metadata;
  const target = String(task.metadata?.claimTarget ?? '');
  const boundBranches = Array.isArray(metadata?.claimBranches) ? metadata.claimBranches : [];
  const numbers = new Set([
    /^\d+$/.test(target) ? Number(target) : null,
    ...[observedBranch, metadata?.claimBranch, metadata?.worktreeBranch, task.metadata?.existingBranch, ...boundBranches]
      .map(issueNumberFromRef),
  ].filter(isIssueNumber));
  // A swarm or an ambiguous checkout can't be released on a single issue's closure.
  if (numbers.size !== 1) return;
  const app = await getAppDataForTask(task).catch(() => null);
  if (!app) return;
  const resolved = await resolveAppForgeTarget(app, {
    repoPath: expandHome(metadata?.sourceWorkspace || app.repoPath),
  }).catch(() => null);
  if (!resolved || resolved.tracker !== resolved.target?.forge) return;
  const repo = issueRepo(resolved.target);
  if (repo) taskUpdate.metadata = { ...taskUpdate.metadata, blockedIssue: { number: [...numbers][0], repo } };
}

export async function isBlockedClaimIssueClosed(app, issue) {
  if (!app?.repoPath || !isIssueNumber(issue?.number) || typeof issue.repo !== 'string') return false;
  const repoPath = expandHome(app.repoPath);
  const { tracker, target } = await resolveAppForgeTarget(app, { repoPath });
  // A changed app remote cannot use a similarly numbered issue to settle old work.
  if (tracker !== target?.forge || issueRepo(target) !== issue.repo) return false;
  const number = String(issue.number);
  let raw;
  if (tracker === 'github') {
    const options = await resolveForgeExecOptions(repoPath, { forgeAccount: app.forgeAccount });
    raw = await execGh(['issue', 'view', number, '--repo', target.repoSpec, '--json', 'number,state'], ISSUE_READ_TIMEOUT_MS, options);
  } else {
    raw = await execGlab(withGlabJson(['issue', 'view', number, '--repo', issue.repo]), repoPath, ISSUE_READ_TIMEOUT_MS, { rejectOnError: true });
  }
  const result = safeJSONParse(raw, null);
  return (tracker === 'github' ? result?.number : result?.iid) === issue.number
    && typeof result.state === 'string' && result.state.toLowerCase() === 'closed';
}
