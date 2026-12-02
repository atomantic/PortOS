/** Bind a blocked claim to its issues and check for closure with the app's forge account. */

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
import { getAgentsWithArchive } from './cos/cosAgentHistory.js';

const isIssueNumber = number => Number.isSafeInteger(number) && number > 0;
const issueRepo = target => repoIssueUrlBase(target) ? `${target.webHost}/${target.fullName}` : null;
const ISSUE_READ_TIMEOUT_MS = 10_000;

export async function resolveBlockedClaimIssues(task, app, agent, observedBranch) {
  if (!app) return [];
  const runs = await getAgentsWithArchive({ taskIds: [task.id] });
  const agentBranches = [...runs, agent].flatMap(run => {
    const metadata = run?.metadata;
    const bound = metadata?.claimBranches ?? run?.claimBranches;
    return [metadata?.claimBranch ?? run?.claimBranch, ...(Array.isArray(bound) ? bound : [])];
  });
  const target = String(task.metadata?.claimTarget ?? '');
  const numbers = new Set([
    /^\d+$/.test(target) ? Number(target) : null,
    ...[observedBranch, agent?.metadata?.worktreeBranch, task.metadata?.existingBranch, ...agentBranches]
      .map(issueNumberFromRef),
  ].filter(isIssueNumber));
  if (!numbers.size) return [];
  const resolved = await resolveAppForgeTarget(app, {
    repoPath: expandHome(agent?.metadata?.sourceWorkspace || app.repoPath),
  });
  if (resolved.tracker !== resolved.target?.forge) return [];
  const repo = issueRepo(resolved.target);
  return repo ? [...numbers].sort((a, b) => a - b).map(number => ({ number, repo })) : [];
}

export async function stampBlockedClaimIssue(task, taskUpdate, agent, observedBranch = null) {
  if (taskUpdate?.status !== 'blocked' || taskUpdate.metadata?.blockedCategory === 'user-terminated'
    || !hasClaimFlowContract(task)) return;
  const app = await getAppDataForTask(task).catch(() => null);
  const blockedIssues = await resolveBlockedClaimIssues(task, app, agent, observedBranch).catch(() => []);
  if (blockedIssues.length) taskUpdate.metadata = { ...taskUpdate.metadata, blockedIssues };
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
