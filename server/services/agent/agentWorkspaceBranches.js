/** Prepare a shared checkout for dispatch, including conflict deferral and optional Jira branch creation. */

import { execGit } from '../../lib/execGit.js';
import { emitLog } from '../cos/cosEvents.js';
import { addTask } from '../cos/cosTaskStore.js';
import { isTruthyMeta } from './agentState.js';
import { getRepoBranches } from '../git/status.js';
import { checkout, createBranch, ensureLatest, fetchOrigin } from '../git/sync.js';
import { enforceSafeBranchUpstream } from '../../lib/branchUpstreamGuard.js';
import { getAppDataForTask } from './agentAppWorkspace.js';
import { createJiraTicketForTask } from '../promptSections/appContext.js';
import { captureGitConflictTarget } from './gitConflictCompletion.js';

import { blockTask } from './agentWorkspaceAdmission.js';

// How long a task blocked by an unpullable shared checkout waits before retrying.
const GIT_CONFLICT_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * File a resolver task for the shared checkout that will not pull, and pause this
 * task on a cooldown until it lands.
 */
async function deferForGitConflict({ task, workspacePath, resolvedAppName, pullResult }) {
  const target = await captureGitConflictTarget(workspacePath, pullResult.branch).catch(() => null);
  const branch = target?.branch ?? pullResult.branch;
  emitLog('warn', `🔀 Git conflict in ${workspacePath} (branch: ${branch}): ${pullResult.error}`, {
    taskId: task.id, workspace: workspacePath, branch
  });
  const checkoutName = resolvedAppName || workspacePath;
  const conflict = `Git conflict in ${checkoutName} (branch ${branch})`;
  let reason = `${conflict}; PortOS could not verify the resolver target`;
  // The description's first line is the duplicate key, so it stays stable
  // across retries; the (varying) git error goes in the context.
  if (target) {
    const resolver = await addTask({
      description: `Resolve git conflict in ${checkoutName} on branch ${branch}. `
        + `The branch has diverged from origin and automatic rebase failed.`,
      priority: 'HIGH',
      app: task.metadata?.app || null,
      targetInstanceId: target.instanceId,
      metadata: { gitConflictResolution: true },
      context: `Error: ${pullResult.error}\n`
        + `This conflict is blocking task ${task.id}: "${task.description}". `
        + `Inspect the shared checkout at ${JSON.stringify(target.repoPath)} and restore ${branch} to a clean state aligned with origin/${branch}. `
        + `If the checkout is already aligned, report no action needed. Skip a conflicting patch only after verifying its work already shipped. `
        + `Preserve local edits and use the normal delivery workflow for unpublished work.`,
      position: 'top'
    }, 'internal', { gitConflictTarget: target }).catch(() => null);
    reason = resolver && !resolver.error ? `${conflict}; waiting for the resolver task`
      : `${conflict}; PortOS could not queue the resolver task`;
  }

  // A timed pause, not `pending`: a pending task is re-dequeued within
  // seconds and re-runs the same failing rebase in a hot loop until the
  // resolver lands. The cooldown sweeper revives it.
  await blockTask(task, reason, 'git-conflict-wait', {
    cooldownUntil: new Date(Date.now() + GIT_CONFLICT_COOLDOWN_MS).toISOString(),
  });
  return {
    outcome: 'deferred',
    reason,
    deferReason: 'git-conflict',
    branch
  };
}

/**
 * Pull the shared checkout a task is about to run in.
 * @returns {Promise<object|null>} the deferred outcome on an unresolvable conflict, else null
 */
export async function pullSharedCheckout({ task, workspacePath, resolvedAppName, wantsWorktree }) {
  const isFeatureAgentRun = isTruthyMeta(task.metadata?.featureAgentRun);
  // Isolated tasks fetch their base in createWorktree; never rebase the
  // shared checkout as a side effect of preparing a separate workspace.
  // Feature Agents still fast-forward the source checkout before creating
  // their worktree so changes pushed from another machine land locally too.
  // The conflict-resolution task works on the very checkout that won't pull;
  // gating it on a clean pull would defer it forever.
  const pullResult = (wantsWorktree && !isFeatureAgentRun) ? { skipped: 'isolated-task' }
    : isTruthyMeta(task.metadata?.gitConflictResolution) ? { skipped: 'git-conflict-resolver' }
    : await (wantsWorktree ? ensureLatest(workspacePath, { allowRebase: false }) : ensureLatest(workspacePath)).catch(err => {
      emitLog('warn', `⚠️ Pre-task git pull failed for ${workspacePath}: ${err.message}`, { taskId: task.id, workspace: workspacePath });
      return { success: false, error: err.message };
    });

  if (pullResult.skipped === 'dirty-working-tree') {
    const paths = pullResult.dirtyPaths.slice(0, 5).map(path => JSON.stringify(path)).join(', ');
    emitLog('warn', `Pre-task git pull skipped: dirty-working-tree (${pullResult.behind} commits behind origin). Local changes: ${paths}`, {
      taskId: task.id, workspace: workspacePath
    });
  } else if (pullResult.skipped) {
    emitLog('debug', `Pre-task git pull skipped: ${pullResult.skipped}`, { taskId: task.id, workspace: workspacePath });
  } else if (pullResult.conflict) {
    if (wantsWorktree) {
      emitLog('warn', `⚠️ Pre-task git pull skipped: ${pullResult.error}`, { taskId: task.id, workspace: workspacePath });
      return null;
    }
    return deferForGitConflict({ task, workspacePath, resolvedAppName, pullResult });
  } else if (pullResult.success && !pullResult.upToDate) {
    emitLog('info', `📥 Pulled latest for ${resolvedAppName || 'workspace'} (branch: ${pullResult.branch})`, {
      taskId: task.id, workspace: workspacePath, branch: pullResult.branch
    });
  } else if (!pullResult.success) {
    emitLog('warn', `⚠️ Pre-task git pull error: ${pullResult.error}`, { taskId: task.id, workspace: workspacePath });
  }
  return null;
}

/**
 * Create a JIRA ticket and its feature branch when the app has JIRA enabled and
 * the task opted in. Writes nothing to the task: the fields the ticket adds to
 * `task.metadata` are returned as `metadataPatch` for the caller to record.
 *
 * @returns {Promise<{ jiraTicket: object|null, jiraBranchName: string|null, metadataPatch: object|null }>}
 *   `jiraBranchName` is null when the branch could not be created, even with a ticket
 */
export async function prepareJiraBranch({ task, workspacePath }) {
  const none = { jiraTicket: null, jiraBranchName: null, metadataPatch: null };
  if (!task.metadata?.createJiraTicket) return none;
  const appData = await getAppDataForTask(task);
  if (!appData?.jira?.enabled) return none;
  const jiraTicket = await createJiraTicketForTask(task, appData);
  if (!jiraTicket) return none;

  const slug = (task.description || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 40);
  let jiraBranchName = `feature/${jiraTicket.ticketId}-${slug}`;

  if (task.metadata?.app) {
    await fetchOrigin(workspacePath).catch(() => {});
    const { baseBranch: defaultBranch } = await getRepoBranches(workspacePath).catch(() => ({ baseBranch: null }));
    if (defaultBranch) {
      await checkout(workspacePath, defaultBranch).catch(() => {});
      await execGit(['merge', '--ff-only', `origin/${defaultBranch}`], workspacePath).catch(err => { emitLog('warn', `Fast-forward merge of ${defaultBranch} failed: ${err.message}`, { taskId: task.id }); });
    }
  }

  await createBranch(workspacePath, jiraBranchName)
    // `checkout -b` off a LOCAL branch doesn't auto-track under git's default
    // `branch.autoSetupMerge`, but a repo configured `always` records the base
    // branch as this one's upstream — and a config-derived push
    // (`git push <remote> HEAD:<merge>`) then lands the agent's work on the base
    // branch instead of opening a PR (#4172). Verify before handing it over.
    .then(() => enforceSafeBranchUpstream(workspacePath, jiraBranchName))
    .then(() => {
      emitLog('success', `Created feature branch ${jiraBranchName}`, { taskId: task.id, ticketId: jiraTicket.ticketId });
    })
    .catch(err => {
      emitLog('warn', `Failed to create JIRA branch ${jiraBranchName}: ${err.message}`, { taskId: task.id });
      jiraBranchName = null;
    });

  return {
    jiraTicket,
    jiraBranchName,
    metadataPatch: {
      jiraTicketId: jiraTicket.ticketId,
      jiraTicketUrl: jiraTicket.ticketUrl,
      jiraBranch: jiraBranchName,
      jiraInstanceId: appData.jira.instanceId,
      jiraCreatePR: appData.jira.createPR !== false
    },
  };
}
