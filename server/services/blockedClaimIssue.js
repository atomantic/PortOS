/** Bind a blocked claim to its issues and check for closure with the app's forge account. */

import { hasClaimFlowContract } from '../lib/claimFlowTaskTypes.js';
import { repoIssueUrlBase } from '../lib/workTracker.js';
import { resolveAppForgeTarget } from './managedAppWorkTracker.js';
import { safeJSONParse } from '../lib/fileUtils.js';
import { withGlabJson } from '../lib/glabArgs.js';
import { expandHome } from '../lib/paths.js';
import { issueNumberFromRef } from './issueReconcile.js';
import { getAppDataForTask } from './agent/agentAppWorkspace.js';
import { execGh } from './github/github.js';
import { execGlab } from './gitlab.js';
import { resolveForgeExecOptions } from './forgeExecOptions.js';
import { getAgentsWithArchive } from './cos/cosAgentHistory.js';

const isIssueNumber = number => Number.isSafeInteger(number) && number > 0;
// Swarm integration branches retain the exact issue set after their children
// hand off; a closed issue proof must cover the whole batch.
function issueNumbersFromBranch(branch) {
  if (typeof branch !== 'string') return [];
  const batch = /^(?:refs\/heads\/)?claim\/batch-(\d+(?:-\d+)+)$/.exec(branch);
  return batch ? batch[1].split('-').map(Number).filter(isIssueNumber) : [issueNumberFromRef(branch)].filter(isIssueNumber);
}
const issueRepo = target => repoIssueUrlBase(target) ? `${target.webHost}/${target.fullName}` : null;
const ISSUE_READ_TIMEOUT_MS = 10_000;

export async function resolveBlockedClaimIssues(task, app, agent, observedBranch) {
  if (!app?.repoPath) return [];
  const runs = await getAgentsWithArchive({ taskIds: [task.id] });
  const target = String(task.metadata?.claimTarget ?? '');
  const numbers = new Set([
    /^\d+$/.test(target) ? Number(target) : null,
    ...issueNumbersFromBranch(task.metadata?.existingBranch),
    ...issueNumbersFromBranch(observedBranch),
  ].filter(isIssueNumber));
  const sourcePaths = new Set();
  for (const run of [...runs, agent].filter(Boolean)) {
    const metadata = run.metadata;
    const bound = metadata?.claimBranches ?? run.claimBranches;
    const branches = [metadata?.claimBranch ?? run.claimBranch, ...(Array.isArray(bound) ? bound : []), metadata?.worktreeBranch];
    if (run === agent) branches.push(observedBranch);
    const boundNumbers = branches.flatMap(issueNumbersFromBranch);
    for (const number of boundNumbers) numbers.add(number);
    const source = metadata?.sourceWorkspace ?? run.sourceWorkspace;
    if (boundNumbers.length && typeof source === 'string' && source) sourcePaths.add(expandHome(source));
  }
  if (!numbers.size) return [];
  const repoPath = expandHome(app.repoPath);
  const resolved = await resolveAppForgeTarget(app, { repoPath, ...(app.contributionMode === 'upstream' ? { purpose: 'issue' } : {}) });
  if (resolved.tracker !== resolved.target?.forge) return [];
  const repo = issueRepo(resolved.target);
  if (!repo) return [];
  // A recorded checkout can still point at an earlier repo after the app moves.
  sourcePaths.delete(repoPath);
  for (const source of sourcePaths) {
    const historical = await resolveAppForgeTarget(app, { repoPath: source, ...(app.contributionMode === 'upstream' ? { purpose: 'issue' } : {}) });
    if (historical.tracker !== historical.target?.forge || issueRepo(historical.target) !== repo) return [];
  }
  return [...numbers].sort((a, b) => a - b).map(number => ({ number, repo }));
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
  const { tracker, target } = await resolveAppForgeTarget(app, { repoPath, ...(app.contributionMode === 'upstream' ? { purpose: 'issue' } : {}) });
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
