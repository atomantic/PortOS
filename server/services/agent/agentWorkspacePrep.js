/**
 * Resolve an agent’s working directory and coordinate checkout preparation before spawn.
 *
 * Side effects that don't touch spawn-local state (creating a conflict task,
 * flipping the task to pending/blocked, creating worktrees, recording JIRA
 * fields on `task.metadata`) happen inline. Outcomes that the caller
 * must finish are returned as a discriminated result so the caller can fire
 * `cleanupOnError` + the matching `agent:deferred` / `agent:error` event:
 *
 *   { outcome: 'ready', workspacePath, resolvedApp, resolvedAppName, worktreeInfo, jiraTicket, jiraBranchName, explicitWorktree, claimCheckout }
 *     (`claimCheckout` names the `claim/issue-<n>` checkout PortOS cut for a pinned forge claim; worktreeInfo stays null)
 *   { outcome: 'deferred', reason, deferReason, branch }   // git conflict — task paused on a `git-conflict-wait` cooldown
 *   { outcome: 'blocked', reason }                          // explicit worktree requested but creation failed
 *                                                           // (`worktree-busy` blocks are a TIMED pause and revive themselves)
 *
 * Unexpected errors propagate to the spawn caller.
 */

import { CAST_METAHUMAN_BUILD_STALE, isCastMetaHumanBuildTask } from '../../lib/catalog/catalogMetaHumanBuildContract.js';
import { isAuditTaskType } from '../../lib/auditCatalog.js';
import { isPrivateSecurityTask } from '../../lib/privateSecurityPolicy.js';
import { isStitchEvaluationTask } from '../../lib/stitchEvaluationTypes.js';
import { PORTOS_APP_ID } from '../../lib/appIdentity.js';
import { withGitMutationLifetime } from '../../lib/gitMutationLifetime.js';
import { execGit } from '../../lib/execGit.js';
import { emitLog } from '../cos/cosEvents.js';
import { getAppById } from '../apps.js';
import { isTruthyMeta, isFalsyMeta } from './agentState.js';
import { PATHS, ensureDir } from '../../lib/fileUtils.js';
import { resolveSpawnCwd, usesCreativeDirectorScratchCwd, creativeDirectorScratchCwd, usesDoReviewScratchCwd, doReviewScratchCwd } from '../../lib/spawnCwd.js';
import { resolveTaskTargetBranch } from '../../lib/taskTargetBranch.js';
import { canRunHostPrRemediation, hasTrustedForkHead } from '../../lib/prHandbackPolicy.js';
import { UPSTREAM_SCREEN_BLOCKED_CATEGORY } from '../../lib/taskBlockCategories.js';
import { resolveTaskForkHead } from '../../lib/forkHead.js';
import { getAppWorkspace } from './agentAppWorkspace.js';
import { INVESTIGATION_TASK_DELIVERY, isInvestigationTask } from '../../lib/investigationTasks.js';
import { explicitPrCompletion, PR_COMPLETIONS } from '../../lib/prDisposition.js';
import { provisionClaimCheckout, serverClaimCheckoutBranch } from '../claimCheckoutProvision.js';
import { matchesNotificationIssueRepository } from '../../lib/githubNotificationIssue.js';
import { admitClaimWorkspace, blockTask, refuseUnsafeLaunchTarget, resolveTaskPinnedHead, WORKTREE_BUSY_COOLDOWN_MS, WORKTREE_BUSY_MAX_ATTEMPTS } from './agentWorkspaceAdmission.js';
import { adoptFeatureAgentWorktree, prepareRequestedWorktree, provisionConflictWorktree } from './agentWorkspaceWorktrees.js';
import { prepareJiraBranch, pullSharedCheckout } from './agentWorkspaceBranches.js';

const ROOT_DIR = PATHS.root;

/**
 * Prepare the workspace (and any worktree/JIRA branch) for an agent task.
 *
 * @param {{ agentId: string, task: object }} params
 * @returns {Promise<object>} discriminated outcome (see module doc)
 */
export async function prepareAgentWorkspace({ agentId, task, inboxEnv, onPrepared = result => result }) {
  // Recheck persisted tasks on every attempt, before a checkout or provider launch
  // can grant a fork the ordinary host validation and CI repair path.
  if (isTruthyMeta(task.metadata?.prRemediationFollowUp)
    && !canRunHostPrRemediation(task.metadata.prRemediationWriteAccess, task.metadata.forkHead)) {
    const reason = 'Local PR remediation requires a verified same-repository head. Returning the PR to its opener.';
    await blockTask(task, reason, 'pr-validation-unavailable');
    return onPrepared({ outcome: 'blocked', reason });
  }
  // Covers a task saved before PortOS recorded this, and every retry of it.
  if (resolveTaskForkHead(task.metadata) && !hasTrustedForkHead(task.metadata)) {
    const reason = 'This pull request comes from a fork, and this task has no record that PortOS checked its author. Delete this task, then press Resolve & merge or Untrusted:Review for the pull request on the app\'s PRs / MRs tab.';
    await blockTask(task, reason, 'pr-validation-unavailable');
    return onPrepared({ outcome: 'blocked', reason });
  }
  // Fork authority must be verified before any scratch or checkout early return.
  let pinnedForkApp = null;
  if (task.metadata?.contributionModeAtQueue === 'origin' && task.metadata?.contributionTargetAtQueue) {
    try {
      const { resolvePinnedForkOperationApp } = await import('../managedAppRepositories.js');
      const app = await getAppById(task.metadata.app);
      pinnedForkApp = await resolvePinnedForkOperationApp(app, task.metadata);
    } catch (error) {
      await blockTask(task, error.message, 'worktree-failed');
      return onPrepared({ outcome: 'blocked', reason: error.message });
    }
  }
  // The Cast modeling run already carries a server-owned local workspace
  // and snapshot digest. Never route it through app checkout/pull/worktree.
  if (isCastMetaHumanBuildTask(task)) {
    try {
      const { prepareCastMetaHumanBuildWorkspace } = await import('../catalog/catalogMetaHumanBuild.js');
      const workspacePath = await prepareCastMetaHumanBuildWorkspace(task);
      return onPrepared({ outcome: 'ready', workspacePath, resolvedApp: null, resolvedAppName: null, worktreeInfo: null,
        jiraTicket: null, jiraBranchName: null, explicitWorktree: false });
    } catch (error) {
      const reason = `Cast MetaHuman modeling workspace is unavailable: ${error.message}`;
      // A canceled/replaced task must not be revived as blocked because its
      // comparison preflight noticed that the queued binding is now stale.
      if (error.code !== CAST_METAHUMAN_BUILD_STALE) await blockTask(task, reason, 'workspace-invalid');
      return onPrepared({ outcome: 'blocked', reason });
    }
  }

  if (isPrivateSecurityTask(task) || isStitchEvaluationTask(task)) {
    const { privateSecurityScratchCwd } = await import('../../lib/privateSecuritySandbox.js');
    const workspacePath = privateSecurityScratchCwd(agentId);
    await ensureDir(workspacePath);
    return onPrepared({ outcome: 'ready', workspacePath, resolvedApp: null, resolvedAppName: null, worktreeInfo: null,
      jiraTicket: null, jiraBranchName: null, explicitWorktree: false });
  }

  // A slashdo delivery starts inside a new import-free git root. Even if the
  // provider fails to switch to its independent clone, there are no app refs
  // or remotes here for gh checkout to mutate. This is Git isolation, not a jail.
  if (usesDoReviewScratchCwd(task)) {
    const workspacePath = doReviewScratchCwd(agentId);
    await ensureDir(workspacePath);
    try {
      await execGit(['init'], workspacePath);
    } catch (err) {
      const reason = `Could not prepare an isolated Do:Review workspace: ${err.message}`;
      await blockTask(task, reason, 'workspace-invalid');
      return onPrepared({ outcome: 'blocked', reason });
    }
    return onPrepared({ outcome: 'ready', workspacePath, resolvedApp: null, resolvedAppName: null, worktreeInfo: null,
      jiraTicket: null, jiraBranchName: null, explicitWorktree: false });
  }

  // Creative Director treatment/plan/evaluate tasks are HTTP-PATCH deliverables
  // and never asked for a worktree. Pin them to an isolated scratch cwd BEFORE
  // the PortOS-root resolution / git-pull / conflict scan, so a CLI/TUI provider
  // cannot natively discover the repo AGENTS.md tree (#4650).
  if (usesCreativeDirectorScratchCwd(task)) {
    const workspacePath = creativeDirectorScratchCwd(agentId);
    await ensureDir(workspacePath);
    // Codex (and any CLI that refuses a non-git cwd) needs a repo root here.
    // Initializing INSIDE the scratch makes the scratch itself the git root, so
    // native AGENTS.md discovery cannot walk up into the PortOS checkout —
    // `--skip-git-repo-check` would only cover Codex's exec path, not TUI.
    await execGit(['init'], workspacePath).catch((err) => {
      emitLog('warn', `⚠️ CD scratch git init failed for ${agentId}: ${err.message}`, {
        taskId: task.id, workspace: workspacePath,
      });
    });
    emitLog('info', `📂 Agent workspace: ${workspacePath} (creative-director scratch)`, {
      taskId: task.id, workspace: workspacePath,
    });
    return onPrepared({
      outcome: 'ready',
      workspacePath,
      resolvedApp: null,
      resolvedAppName: null,
      worktreeInfo: null,
      jiraTicket: null,
      jiraBranchName: null,
      explicitWorktree: false,
    });
  }

  // Pre-change investigation tasks may already be persisted without delivery
  // flags. Normalize them at the last common spawn boundary so an old queued
  // investigation cannot fall back to committing in the shared checkout.
  if (isInvestigationTask(task)) {
    const completion = explicitPrCompletion(task);
    task.metadata = {
      ...(task.metadata || {}), ...INVESTIGATION_TASK_DELIVERY,
      // Keep a deliberate reviewed or human-held handoff; only legacy or
      // unattended investigations use the automatic default.
      ...([PR_COMPLETIONS.REVIEW_THEN_MERGE, PR_COMPLETIONS.LEAVE_OPEN].includes(completion)
        ? { prCompletion: completion } : {}),
    };
  }

  // Determine workspace path and resolve app name
  const isReadOnly = isTruthyMeta(task.metadata?.readOnly);
  let workspacePath = task.metadata?.app
    ? await getAppWorkspace(task.metadata.app)
    : ROOT_DIR;
  // The record itself, not just its name: the spawn also needs its `workTracker`
  // pin to resolve the forge behind the workspace's origin (a self-hosted forge
  // on a neutral domain is classified by that pin alone), and reading it twice
  // would be two `getAppById` calls for one record.
  const resolvedApp = pinnedForkApp || (task.metadata?.app
    ? await getAppById(task.metadata.app).catch(() => null)
    : null);
  if (pinnedForkApp && workspacePath && workspacePath !== pinnedForkApp.repoPath) {
    try {
      const app = await getAppById(task.metadata.app);
      const { resolvePinnedForkOperationApp } = await import('../managedAppRepositories.js');
      await resolvePinnedForkOperationApp(app, task.metadata, workspacePath);
    } catch (error) {
      await blockTask(task, error.message, 'worktree-failed');
      return onPrepared({ outcome: 'blocked', reason: error.message });
    }
  }
  const resolvedAppName = resolvedApp?.name || null;

  // Refuse to run an agent whose app didn't resolve to a usable directory.
  // Previously both failures fell through to the PortOS root and the agent
  // silently did its work in the PortOS checkout instead of the user's app
  // (issue #3180) — a wrong-repo commit is far worse than a blocked task, and
  // the block carries the exact thing to fix. Validated ONCE here rather than in
  // each of the three spawn helpers (TUI / runner / direct), which all take
  // their cwd from this function.
  if (task.metadata?.app && !workspacePath) {
    // The reason line is now the whole Blocked card, so it has to cover both
    // ways this resolves to nothing: the app is registered but carries no
    // Repository Path, OR nothing in Apps matches that id/name at all (the
    // shape a task gets when a producer used `app` as a feature tag rather
    // than as routing — see migration 234).
    const reason = `App '${task.metadata.app}' didn't resolve to a repository directory — it must name an app in Apps `
      + `that has a Repository Path set. Fix the app (or clear it from the task), then re-run this task. `
      + `(The agent was not started, so it could not write into the PortOS directory by mistake.)`;
    emitLog('error', `❌ ${reason}`, { taskId: task.id });
    await blockTask(task, reason, 'app-unresolved');
    return onPrepared({ outcome: 'blocked', reason });
  }
  // Same resolver the /runs spawn paths use, so a `~/Projects/App` repoPath
  // expands here too and a repoPath pointing at a FILE is rejected up front
  // rather than flowing into the git operations below with a non-directory cwd.
  // Reusing it is what keeps the two validation sites from drifting — an
  // inline existsSync here did both of those wrong.
  try {
    // The source repo is validated here and logged later, after a worktree (if
    // any) replaces it. Logging it as the task cwd made every isolated run look
    // like it was about to edit the primary checkout.
    workspacePath = resolveSpawnCwd(workspacePath, ROOT_DIR, `Task ${task.id}`, { log: false });
  } catch (err) {
    const reason = `${err.message} (Task blocked before the agent started, so it could not write into the PortOS directory by mistake.)`;
    emitLog('error', `❌ ${reason}`, { taskId: task.id, workspace: workspacePath });
    // A task with no `app` lands here only if the PortOS root itself is
    // unusable, which is a different problem than a mis-configured app record —
    // don't file it under the app category.
    await blockTask(task, reason, task.metadata?.app ? 'app-unresolved' : 'workspace-invalid');
    return onPrepared({ outcome: 'blocked', reason });
  }

  const prepareAndRegister = async () => {
    const result = await prepareResolvedWorkspace({ agentId, task, workspacePath, resolvedApp, resolvedAppName, isReadOnly, inboxEnv });
    if (result.outcome === 'ready' && task.metadata?.pendingMergeGuardTarget) {
      const { validatePendingMergeRecovery } = await import('../pendingMergeRecovery.js');
      const refused = await validatePendingMergeRecovery({ target: task.metadata.pendingMergeGuardTarget, workspacePath: result.workspacePath, requireCheckout: true, launchTaskId: task.id });
      if (refused) {
        await blockTask(task, refused, 'pr-head-moved');
        return onPrepared({ outcome: 'blocked', reason: refused });
      }
      task.metadata.pendingMergeGuardLaunchEvidence = task.metadata.pendingMergeGuardTarget;
      task.metadata.pendingMergeGuardTarget = undefined;
      result.cleanupReviewPinConsumed = true;
    }
    if (result.outcome === 'ready' && task.metadata?.cleanupReviewTarget) {
      const { validateCleanupReviewTarget } = await import('../cos/cosMergeHandoff.js');
      const refused = await validateCleanupReviewTarget({ target: task.metadata.cleanupReviewTarget, workspacePath: result.workspacePath, requireCheckout: true, launchTaskId: task.id });
      if (refused) {
        await blockTask(task, refused, 'pr-head-moved');
        return onPrepared({ outcome: 'blocked', reason: refused });
      }
      // This is an initial-launch pin. Dispatch registers the owner, then saves
      // this metadata before starting the provider. A pre-registration failure
      // leaves the persisted pin intact; a registered coordinator may fix code
      // and resume under its existing ownership/budget without the initial SHA
      // blocking its own new commits. Keep the admission as historical evidence.
      task.metadata.cleanupReviewLaunchEvidence = task.metadata.cleanupReviewTarget;
      task.metadata.cleanupReviewTarget = undefined;
      result.cleanupReviewPinConsumed = true;
    }
    return onPrepared(result);
  };
  // Resolve once, then admit the entire preparation → registration → spawn
  // lifetime. A create/adopt helper's shorter permit cannot protect dependency
  // changes or an owner which has not yet been durably registered.
  const prepare = async () => {
    if (!resolvedApp || resolvedApp.id === PORTOS_APP_ID) return prepareAndRegister();
    const { withDependencyAdmission } = await import('../worktree/managedDependencyAdmission.js');
    return withDependencyAdmission(workspacePath, false, prepareAndRegister);
  };
  const probe = await execGit(['rev-parse', '--is-inside-work-tree'], workspacePath, { ignoreExitCode: true });
  if (probe.stdout.trim() !== 'true') {
    if (probe.exitCode === 128 && /^fatal: not a git repository \(or any (?:of the parent directories|parent up to mount point)/im.test(probe.stderr || '')) return prepare();
    throw new Error('Cannot establish workspace repository identity before dispatch');
  }
  return withGitMutationLifetime(prepare);
}

/**
 * Block a launch in a repository other people write until its safety check passes, because the agent
 * runs there with permission prompts off. A task pinned to the fork is included: the fork carries the
 * same upstream code.
 * @returns {Promise<object|null>} the blocked outcome, or null when the run may continue
 */
async function refuseUnscreenedUpstream({ task, resolvedApp, workspacePath, contribution = null }) {
  const forkOfUpstream = task.metadata?.contributionModeAtQueue === 'origin' && Boolean(task.metadata.contributionTargetAtQueue);
  if (!resolvedApp || (resolvedApp.contributionMode !== 'upstream' && !forkOfUpstream)) return null;
  const { assertUpstreamLaunchClear } = await import('../upstreamScreening.js');
  try {
    await assertUpstreamLaunchClear({ app: resolvedApp, repoPath: workspacePath, contribution });
    return null;
  } catch (error) {
    emitLog('info', `🛡️ Task ${task.id} held: ${error.message}`, { taskId: task.id });
    await blockTask(task, error.message, UPSTREAM_SCREEN_BLOCKED_CATEGORY);
    return { outcome: 'blocked', reason: error.message };
  }
}

/**
 * Pick the checkout the agent runs in. The provisioning steps run in this fixed
 * order and any refusal, deferral, continued claim or JIRA branch returns at
 * once, so a later step never has to infer an earlier outcome from a flag.
 */
async function prepareResolvedWorkspace({ agentId, task, workspacePath: sourceWorkspace, resolvedApp, resolvedAppName, isReadOnly, inboxEnv }) {
  const refusal = await refuseUnsafeLaunchTarget({ task, workspacePath: sourceWorkspace });
  if (refusal) return refusal;

  const inboxIssue = task.metadata?.githubIssueClaim;
  if (inboxIssue) {
    const { resolveAppForgeTarget } = await import('../managedAppWorkTracker.js');
    const { tracker, target } = resolvedApp ? await resolveAppForgeTarget(resolvedApp, { repoPath: sourceWorkspace, ...(resolvedApp.contributionMode === 'upstream' ? { purpose: 'issue' } : {}) }) : {};
    if (tracker !== 'github' || !matchesNotificationIssueRepository(target, inboxIssue)
      || String(task.metadata.claimTarget) !== String(inboxIssue.number)) {
      const reason = 'The managed app no longer points to the GitHub issue requested in the inbox. Restore the repository and tracker or queue the claim again.';
      await blockTask(task, reason, 'github-inbox-issue-mismatch');
      return { outcome: 'blocked', reason };
    }
  }

  if (task.metadata?.contributionAuthorityConflict) {
    const reason = 'Federated task copies disagree about the contribution target. Requeue a fresh task for the intended repository.';
    await blockTask(task, reason, 'worktree-failed');
    return { outcome: 'blocked', reason };
  }
  const queuedMode = task.metadata?.contributionModeAtQueue;
  const issueOnlyAudit = isAuditTaskType(task.metadata?.analysisType) && isTruthyMeta(task.metadata?.fileIssues)
    && !isPrivateSecurityTask(task);
  if (queuedMode && (issueOnlyAudit || (!isReadOnly && !isTruthyMeta(task.metadata?.noCodeOutput)))
    && queuedMode !== (resolvedApp?.contributionMode === 'upstream' ? 'upstream' : 'origin')) {
    const reason = 'Managed app contribution mode changed after queueing. Requeue the task for the intended repository.';
    await blockTask(task, reason, 'worktree-failed');
    return { outcome: 'blocked', reason };
  }
  const priorContribution = task.metadata?.contributionExecution;
  let contribution = null;
  if (task.metadata?.contributionModeAtQueue === 'upstream' || task.metadata?.contributionExecution || task.metadata?.contributionFollowUp || resolvedApp?.contributionMode === 'upstream') {
    try {
      if (resolvedApp?.contributionMode === 'upstream' && (issueOnlyAudit || (!isReadOnly && !isTruthyMeta(task.metadata?.noCodeOutput)))) {
        if (task.metadata?.jiraTicketId || task.metadata?.reviewLoopFollowUp || task.metadata?.prRemediationFollowUp || task.metadata?.featureAgentRun) {
          throw new Error('This workflow is not supported in upstream contribution mode. Queue a new contribution or exact PR follow-up.');
        }
        const { prepareContributionTask } = await import('./upstreamContributionDelivery.js');
        contribution = await prepareContributionTask({ app: resolvedApp, task, sourceWorkspace, issueOnlyAudit });
      } else if (resolvedApp?.contributionMode === 'upstream' && !task.metadata?.contributionExecution && !task.metadata?.contributionFollowUp) {
        // A read-only/plan task still reads the originally authorized repository,
        // not the stale issue numbers of a previous fork after reconfiguration.
        const { verifyQueuedContributionTarget } = await import('./upstreamContributionDelivery.js');
        await verifyQueuedContributionTarget(resolvedApp, task.metadata, sourceWorkspace);
      } else if (task.metadata?.contributionExecution || task.metadata?.contributionFollowUp || (task.metadata?.contributionModeAtQueue === 'upstream' && resolvedApp?.contributionMode !== 'upstream')) {
        throw new Error('Contribution authority changed; original work is preserved.');
      }
    } catch (error) {
      await blockTask(task, error.message, 'worktree-failed');
      return { outcome: 'blocked', reason: error.message };
    }
  }
  const unscreened = await refuseUnscreenedUpstream({ task, resolvedApp, workspacePath: sourceWorkspace, contribution });
  if (unscreened) return unscreened;
  const remediationPin = resolveTaskPinnedHead(task.metadata);
  const explicitWorktree = isTruthyMeta(task.metadata?.useWorktree) || isTruthyMeta(task.metadata?.openPR) || remediationPin !== null;
  // A task pointed at an existing branch must run in a worktree whatever isolated
  // the ORIGINAL run, because that is the only way to reach the work: the branch
  // has to be checked out somewhere, and an adoptable tree has to be attached.
  // Keyed on `existingBranch` so it covers both producers — a resume pointer and
  // the review-loop follow-up. Without it, a run that got its worktree from
  // conflict AUTO-detection resumes into the shared workspace on retry (conflict
  // detection returns `proceed` once the dead agent is gone) and silently
  // abandons the work the pointer was recorded to save.
  const existingBranch = resolveTaskTargetBranch(task.metadata);
  const wantsWorktree = explicitWorktree || !!existingBranch;
  const ready = async ({ workspacePath, worktreeInfo, jiraTicket = null, jiraBranchName = null, claimCheckout = null }) => {
    // A contribution starts at the commit checked above. Any other run may have pulled the shared
    // checkout or attached a branch since, so check the commit it really starts from.
    const moved = contribution ? null : await refuseUnscreenedUpstream({ task, resolvedApp, workspacePath });
    if (moved) return moved;
    // Announce the FINAL cwd, after any worktree reassignment, so the task log
    // names the directory the agent actually runs in rather than the repo it was
    // cut from (#3180).
    emitLog('info', `📂 Agent workspace: ${workspacePath}`, { taskId: task.id, workspace: workspacePath });
    if (contribution) task.metadata.contributionExecution = { ...contribution, assignedBranch: claimCheckout?.branchName || worktreeInfo?.branchName };
    return { outcome: 'ready', workspacePath, resolvedApp, resolvedAppName, worktreeInfo, jiraTicket, jiraBranchName, explicitWorktree, claimCheckout };
  };

  // A checked-out claim branch skips every later provisioner so it cannot fall
  // through to the shared checkout. A remediation follow-up never continues one.
  const claim = !contribution && remediationPin === null ? await admitClaimWorkspace({ task, agentId, workspacePath: sourceWorkspace }) : null;
  if (claim?.outcome) return claim;
  if (claim) return ready(claim);

  // An already-owned continuation above has the claim's durable ownership proof.
  // A new launch must prove the issue is still claimable before it cuts or marks
  // a checkout. It can have closed or acquired an owner/PR while in the queue.
  if (inboxIssue) {
    const { prepareAppIssueClaim } = await import('../appIssues.js');
    const result = inboxEnv && await prepareAppIssueClaim({ ...resolvedApp, repoPath: sourceWorkspace }, String(inboxIssue.number), 'github', {
      expectedGithubIssue: { ...inboxIssue, login: task.metadata.githubAccount?.login },
      readOnly: true,
      inboxEnv,
    }).then(() => ({ ok: true }), error => ({ code: error.code, message: error.message }));
    if (!result?.ok) {
      if (result?.code === 'UPSTREAM_SCREEN_HELD') {
        await blockTask(task, result.message, UPSTREAM_SCREEN_BLOCKED_CATEGORY);
        return { outcome: 'blocked', reason: result.message };
      }
      const reason = result?.code === 'ISSUE_IN_FLIGHT'
        ? 'This GitHub issue is now closed, claimed, or covered by an open pull request.'
        : 'PortOS could not verify that the GitHub issue is still claimable with the inbox account.';
      await blockTask(task, reason, 'github-inbox-issue-unavailable');
      return { outcome: 'blocked', reason };
    }
  }

  // A pinned forge claim whose prompt omits the checkout phase. Refusing is the
  // only safe answer when the checkout cannot be cut: the prompt tells the agent
  // it is already standing in it.
  const serverClaimBranch = remediationPin === null ? serverClaimCheckoutBranch(task) : null;
  if (serverClaimBranch) {
    const provisioned = await provisionClaimCheckout({
      app: resolvedApp, sourceWorkspace, branch: serverClaimBranch,
      // A person picked this issue, so an earlier run's leftovers are the work to
      // finish. Scheduled claims leave them to branch-reconcile.
      takeOver: !contribution && task.taskType === 'user',
      ...(contribution ? { contributionBase: contribution } : {}),
    });
    if (provisioned.refused) {
      const detail = `PortOS could not create the claim checkout for ${serverClaimBranch}: ${provisioned.refused}. Nothing was claimed.`;
      // Git or the forge could not be read, or somebody still works on the
      // leftover branch. Retry on the same timed cooldown a busy worktree uses
      // before asking a person.
      const attempt = (Number(task.metadata?.worktreeBusyAttempts) || 0) + 1;
      if (provisioned.transient && attempt <= WORKTREE_BUSY_MAX_ATTEMPTS) {
        emitLog('info', `🌳 ${detail} Retrying after a short cooldown (attempt ${attempt}/${WORKTREE_BUSY_MAX_ATTEMPTS})`, { taskId: task.id, branch: serverClaimBranch });
        await blockTask(task, `${detail} Retrying after a short cooldown.`, 'worktree-busy', {
          cooldownUntil: provisioned.retryAt || new Date(Date.now() + WORKTREE_BUSY_COOLDOWN_MS).toISOString(),
          worktreeBusyAttempts: attempt,
        });
        return { outcome: 'blocked', reason: detail };
      }
      const reason = provisioned.inUse
        ? `${detail} It was still in use after ${WORKTREE_BUSY_MAX_ATTEMPTS} checks; stop that work or let it finish, then re-run this task.`
        : provisioned.transient
        ? `${detail} It failed ${WORKTREE_BUSY_MAX_ATTEMPTS} times; check that this machine can reach origin, then re-run this task.`
        : `${detail} If another run owns that branch, let it finish; otherwise remove the stale branch or directory and re-run this task.`;
      emitLog('warn', `🌳 ${reason}`, { taskId: task.id, branch: serverClaimBranch });
      await blockTask(task, reason, 'worktree-failed');
      return { outcome: 'blocked', reason };
    }
    const { takeover } = provisioned.claimCheckout;
    emitLog('info', `🌳 Agent ${agentId} claim checkout ${serverClaimBranch} ${takeover ? `continues ${takeover.from}` : 'provisioned'} at ${provisioned.claimCheckout.worktreePath}`, {
      agentId, taskId: task.id, branchName: serverClaimBranch, worktreePath: provisioned.claimCheckout.worktreePath,
    });
    return ready({ workspacePath: provisioned.claimCheckout.worktreePath, worktreeInfo: null, claimCheckout: provisioned.claimCheckout });
  }

  let jira = { jiraTicket: null, jiraBranchName: null };
  let featureCheckout = null;
  if (!isReadOnly && !contribution) {
    const deferred = await pullSharedCheckout({ task, workspacePath: sourceWorkspace, resolvedAppName, wantsWorktree });
    if (deferred) return deferred;
    jira = await prepareJiraBranch({ task, workspacePath: sourceWorkspace });
    if (jira.metadataPatch) task.metadata = { ...task.metadata, ...jira.metadataPatch };
    featureCheckout = await adoptFeatureAgentWorktree(task);
  }
  const current = { workspacePath: sourceWorkspace, worktreeInfo: null, ...featureCheckout, jiraTicket: jira.jiraTicket, jiraBranchName: jira.jiraBranchName };
  // The JIRA feature branch was cut in the shared checkout; the agent works there.
  if (current.jiraBranchName) return ready(current);

  // A read-only public-review stage still needs a disposable checkout: it may
  // run repository commands and the action stage's provider-specific sandbox
  // needs it for tests/patch inspection. Never let `readOnly` turn an explicit
  // isolation request into the live application checkout.
  if (wantsWorktree) {
    const worktreeOutcome = await prepareRequestedWorktree({
      agentId,
      workspacePath: current.workspacePath,
      task,
      existingBranch,
      // Where that branch lives when the task points at a fork PR's head — read
      // here rather than inside the worktree layer, which has no forge client.
      forkHead: resolveTaskForkHead(task.metadata),
      allowSharedWorkspaceFallback: !isReadOnly && !explicitWorktree,
      contributionStartupRetry: priorContribution && contribution && !task.metadata.contributionFollowUp
        ? { branch: priorContribution.assignedBranch, baseSha: priorContribution.baseSha, worktreePath: task.metadata.resumeWorktreePath } : null,
    });
    if (worktreeOutcome.outcome !== 'ready') return worktreeOutcome;
    return ready({ ...current, workspacePath: worktreeOutcome.workspacePath, worktreeInfo: worktreeOutcome.worktreeInfo });
  }

  if (!isReadOnly && !isFalsyMeta(task.metadata?.useWorktree)) {
    const conflictWorktree = await provisionConflictWorktree({ agentId, task, workspacePath: current.workspacePath });
    if (conflictWorktree) return ready({ ...current, workspacePath: conflictWorktree.worktreePath, worktreeInfo: conflictWorktree });
  }
  return ready(current);
}
