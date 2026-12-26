/** Publish worktree changes and hand off review or merge after checkout release. */

import { PORTOS_APP_ID } from '../../lib/appIdentity.js';
import { emitLog } from '../cos/cosEvents.js';
import { updateAgent } from '../cos/cosAgentLifecycle.js';
import { getDefaultBranch, getRepoBranches } from '../git/status.js';
import { push } from '../git/sync.js';
import { createPR, generatePRDescription, requestCopilotReview, suggestPRTitle } from '../git/prs.js';
import { deleteBranch } from '../git/cleanup.js';
import { resolveForgeForRepo } from '../forgeAuth.js';
import { execGit } from '../../lib/execGit.js';
import { parsePullRequestUrl } from '../../lib/gitForge.js';
import { parseGitRemoteUrl, readOriginRemoteUrl } from '../../lib/gitRemote.js';
import { githubApiHost } from '../../lib/workTracker.js';
import { PR_COMPLETIONS, PR_COMPLETION_VALUES, leavesPrForHuman } from '../../lib/prDisposition.js';
import { DEFAULT_REVIEWER, DEFAULT_REVIEWERS, normalizeReviewers } from '../../lib/reviewerConfig.js';
import { findPullRequestForBranch } from '../github/github.js';
import { lockfileDeliverable } from './agentResumePointers.js';
import { spawnReviewLoopFollowUp } from './agentFollowUpSpawning.js';

export async function openWorktreePullRequest(context, publicationHolds) {
  const { agentId, sourceWorkspace, worktreeBranch, worktreePath, warnings, description, agentOutput } = context;
  emitLog('info', `🌳 Opening PR for worktree agent ${agentId} branch ${worktreeBranch}`, { agentId, branchName: worktreeBranch });

  // PortOS's pre-push hook is the same gate, so a validated head is pushed past it.
  const gated = context.originalTask?.metadata?.app === PORTOS_APP_ID;
  if (gated) {
    try {
      publicationHolds.set(agentId, { status: 'running' });
      await updateAgent(agentId, { metadata: { publicationValidation: { status: 'running', startedAt: new Date().toISOString() } } });
      const { validatePublication } = await import('../publicationValidation.js');
      const validation = await validatePublication(context);
      publicationHolds.set(agentId, validation);
      await updateAgent(agentId, { metadata: { publicationValidation: validation } });
      if (validation.status !== 'passed') {
        warnings.push(`Publication validation blocked for ${worktreeBranch}: ${validation.reason}. Worktree preserved at ${worktreePath}; resolve validation before resuming the task.`);
        return warnings;
      }
      publicationHolds.delete(agentId);
    } catch (error) {
      publicationHolds.set(agentId, { status: 'blocked', reason: 'recording-failed' });
      warnings.push(`Publication validation could not be recorded for ${worktreeBranch}: ${error.message}. Worktree preserved at ${worktreePath}.`);
      return warnings;
    }
  }

  const [pushResult, branchInfo] = await Promise.all([
    push(worktreePath, worktreeBranch, { skipHook: gated }).then(() => true).catch(err => {
      emitLog('warn', `🌳 Failed to push worktree branch ${worktreeBranch}: ${err.message}`, { agentId });
      return false;
    }),
    getRepoBranches(sourceWorkspace).catch(() => ({ baseBranch: null, devBranch: null }))
  ]);

  if (!pushResult) {
    warnings.push(`Push failed for branch ${worktreeBranch} — worktree preserved at ${worktreePath} for manual retry`);
    emitLog('warn', `🌳 Push failed for ${worktreeBranch} — worktree preserved at ${worktreePath} for manual retry`, { agentId, branchName: worktreeBranch });
    return warnings;
  }
  let targetBranch = branchInfo.baseBranch;
  if (!targetBranch) {
    targetBranch = await getDefaultBranch(sourceWorkspace, { allowRemote: false }).catch(() => null) || 'main';
  }
  const prTitle = await suggestPRTitle(worktreePath, targetBranch, worktreeBranch, description);

  const prBody = await generatePRDescription(worktreePath, targetBranch, worktreeBranch, agentOutput, context.securityScan, context.securityScanControl);

  const prResult = await createPR(worktreePath, {
    title: prTitle,
    body: prBody,
    base: targetBranch,
    head: worktreeBranch,
    ...(context.originalTask?.metadata?.prCompletion === PR_COMPLETIONS.DRAFT ? { draft: true } : {})
  }).catch(err => {
    emitLog('warn', `🌳 Failed to create PR for ${worktreeBranch}: ${err.message}`, { agentId });
    return null;
  });

  if (!prResult?.success) return handlePrCreationFailure(context, prResult, targetBranch);
  const { found, publishedPrHead } = await observeOpenWorktreePr(context, prResult, targetBranch);
  return completeOpenedPullRequest(context, prResult, {
    publishedPrHead: found?.url === prResult.url ? publishedPrHead : null,
  });
}

async function observeOpenWorktreePr({ worktreeBranch, worktreePath, originalTask }, { cli, account }, targetBranch) {
  const forge = await resolveForgeForRepo(worktreePath).catch(() => null);
  const found = forge && forge.cli === cli && forge.account === account
    ? await lookupOpenWorktreePr(cli, forge.env, worktreeBranch, worktreePath).catch(() => null)
    : null;
  // The checkout can be released only at the open request's published head,
  // in the repository and target this cleanup intended to deliver to.
  const open = found?.status === 'found' && ['OPEN', 'opened'].includes(found.detail);
  const pr = open && parsePullRequestUrl(found.url);
  const draft = originalTask?.metadata?.prCompletion === PR_COMPLETIONS.DRAFT;
  if (!pr || found.sameRepository !== true || found.headBranch !== worktreeBranch
    || found.baseBranch !== targetBranch || found.isDraft !== draft || !found.headRefOid) return { found };
  const remote = await readOriginRemoteUrl(worktreePath).catch(() => null);
  const origin = parseGitRemoteUrl(remote, { allowSubgroups: cli === 'glab' });
  if (!origin || githubApiHost(origin.host).toLowerCase() !== pr.host.toLowerCase()
    || `${origin.owner}/${origin.repo}`.toLowerCase() !== `${pr.owner}/${pr.repo}`.toLowerCase()) return { found };

  const tip = await execGit(['rev-parse', '--verify', `refs/heads/${worktreeBranch}`], worktreePath, { ignoreExitCode: true })
    .catch(() => null);
  return { found, publishedPrHead: tip?.exitCode === 0 && tip.stdout.trim() === found.headRefOid ? found.headRefOid : null };
}

async function reconcileExistingWorktreePr(context, prResult, targetBranch) {
  const { agentId, worktreeBranch, warnings } = context;
  const { cli, account, owner, host } = prResult;
  const { found, publishedPrHead } = await observeOpenWorktreePr(context, prResult, targetBranch);
  if (publishedPrHead) {
    return completeOpenedPullRequest(context, { success: true, url: found.url, cli, account, owner, host },
      { adopted: true, publishedPrHead });
  }

  // GitHub can include a link even when its subsequent list call fails.
  const reportedUrl = prResult.error.match(/https?:\/\/[^\s@"<>]+?(?:\/pull\/|\/-\/merge_requests\/)\d+\b/i)?.[0];
  const url = found?.url || (host && parsePullRequestUrl(reportedUrl)?.host === host ? reportedUrl : null);
  const warning = `Existing PR (${url || 'URL unavailable'}) blocks creation for ${worktreeBranch}; worktree preserved.`;
  emitLog('warn', `🌳 ${warning}`, { agentId, branchName: worktreeBranch, prUrl: url });
  warnings.push(warning);
  return warnings;
}

async function lookupOpenWorktreePr(cli, env, branch, cwd) {
  if (cli === 'glab') {
    const { findMergeRequestForBranch } = await import('../gitlab.js');
    return findMergeRequestForBranch(branch, cwd, { openOnly: true, includeDraft: true });
  }
  return findPullRequestForBranch(branch, { cwd, env: env || null, openOnly: true, includeDraft: true });
}

async function handlePrCreationFailure(context, prResult, targetBranch) {
  const { agentId, sourceWorkspace, worktreeBranch, worktreePath, warnings, originalTask } = context;
  const reason = prResult?.error || 'unknown error (createPR returned null or threw)';
  if (/a pull request for branch [^\r\n]+? already exists|another open merge request already exists/i.test(reason)) {
    return reconcileExistingWorktreePr(context, prResult, targetBranch);
  }

  // "No commits between X and Y" means the agent made no code changes.
  // Clean up the worktree silently — nothing to review or merge.
  // Also delete the remote branch it pushed before PR creation, leased on the
  // head it pushed: a branch that moved since is someone's work and is kept.
  if (reason.includes('No commits between')) {
    emitLog('info', `🌳 No commits on ${worktreeBranch} vs ${targetBranch} — agent made no changes, cleaning up`, { agentId });
    const remoteKept = await deletePushedEmptyBranch(sourceWorkspace, worktreePath, worktreeBranch);
    if (remoteKept) {
      emitLog('warn', `🌳 Remote branch ${worktreeBranch} kept: ${remoteKept}`, { agentId, branchName: worktreeBranch });
      warnings.push(`Remote branch ${worktreeBranch} kept: ${remoteKept}`);
    }
    const { removeWorktree } = await import('../worktreeManager.js');
    const result = await removeWorktree(agentId, sourceWorkspace, worktreeBranch, { merge: false, ...lockfileDeliverable(originalTask) }).catch(err => {
      emitLog('warn', `🌳 Worktree cleanup failed for ${agentId}: ${err.message}`, { agentId });
      return { warnings: [`Worktree cleanup failed for ${agentId}: ${err.message}`] };
    });
    warnings.push(...(result?.warnings || []));
    return warnings;
  }

  const cliName = prResult?.cli || 'gh';
  const authHint = prResult?.account
    ? ` (${cliName} authed as ${prResult.account} for ${prResult.owner})`
    : prResult?.owner
      ? ` (${cliName} on ${prResult.host || prResult.owner} — no account auto-pinned)`
      : '';
  emitLog('error', `🌳 PR creation failed for ${worktreeBranch}${authHint}: ${reason}`, { agentId, branchName: worktreeBranch, cli: prResult?.cli, account: prResult?.account, owner: prResult?.owner, host: prResult?.host });
  warnings.push(`PR creation failed for branch ${worktreeBranch}: ${reason}. Worktree preserved for manual PR creation.`);
  return warnings;
}

/** Delete origin's copy of a branch whose PR found no commits, only at the head
 * this worktree pushed. Returns why the remote branch was kept, or null. */
async function deletePushedEmptyBranch(sourceWorkspace, worktreePath, branch) {
  const pushed = await execGit(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], worktreePath, { ignoreExitCode: true })
    .catch(() => null);
  const head = pushed?.exitCode === 0 ? pushed.stdout.trim() : '';
  if (!head) return 'pushed head unavailable';
  const deleted = await deleteBranch(sourceWorkspace, branch, { remote: true, expectedRemoteHead: head })
    .catch(err => ({ results: { remote: `failed: ${err.message}` } }));
  const outcome = deleted?.results?.remote;
  return outcome === 'deleted' || outcome === 'not found' ? null : outcome || 'remote deletion unverified';
}

async function completeOpenedPullRequest(context, prResult, { adopted = false, publishedPrHead = null } = {}) {
  const { agentId, sourceWorkspace, worktreeBranch, worktreePath, warnings, originalTask } = context;
  if (originalTask?.metadata?.prCompletion === PR_COMPLETIONS.DRAFT) {
    const { verifyPrClaim } = await import('./agentPrVerification.js');
    const verdict = await verifyPrClaim({ task: originalTask, workspacePath: worktreePath, success: true, prExpected: true })
      .catch(() => ({ ok: false }));
    if (!verdict?.ok || !verdict.branch) {
      warnings.push(`Draft PR disposition could not be verified for ${worktreeBranch}; worktree preserved for review`);
      return warnings;
    }
  }

  await updateAgent(agentId, { metadata: { publishedPrUrl: prResult.url } });
  const { recordBranchCompletionPolicy } = await import('../branchCompletionPolicy.js');
  await recordBranchCompletionPolicy({ agentId, task: originalTask, repoPath: sourceWorkspace,
    branch: worktreeBranch, prUrl: prResult.url });
  const cliName = prResult.cli || 'gh';
  emitLog(adopted ? 'info' : 'success', `🌳 ${adopted ? 'Adopting existing PR' : 'Created PR:'} ${prResult.url} (${cliName}${prResult.account ? ` authed as ${prResult.account}` : ''})`, { agentId, branchName: worktreeBranch, cli: prResult.cli, account: prResult.account, owner: prResult.owner, host: prResult.host });

  const policy = worktreeDeliveryPolicy(context);
  await preRequestWorktreeReview(context, prResult, policy.prCompletion === PR_COMPLETIONS.REVIEW_THEN_MERGE, policy.reviewerList);

  // Release the PR branch BEFORE anything is queued against it. A follow-up
  // spawned below attaches its OWN worktree to `worktreeBranch`, and the CoS
  // evaluation tick preps that task within a second or two — comfortably
  // inside the window this cleanup needs for its own teardown. Removing
  // afterwards lost that race (~0.7s in the reported incident): the
  // follow-up's `git worktree add` failed with "is already used by worktree
  // at …", the task was blocked, and the pull request it existed to land was
  // orphaned. Nothing below this point reads the worktree — the Copilot
  // pre-request above is the last user of that checkout.
  const { removeWorktree } = await import('../worktreeManager.js');
  const result = await removeWorktree(agentId, sourceWorkspace, worktreeBranch, {
    merge: false, ...lockfileDeliverable(originalTask), ...(publishedPrHead && { publishedPrHead }),
  }).catch(err => {
    emitLog('warn', `🌳 Worktree cleanup failed for ${agentId}: ${err.message}`, { agentId });
    return { cleanupIncomplete: true, warnings: [`Worktree cleanup failed: ${err.message}`] };
  });
  warnings.push(...(result?.warnings || []));

  // The PR itself is already open and stays reported as such; only work that
  // needs the branch FREE is gated on whether the release actually happened.
  // `cleanupIncomplete` means a removal was attempted and failed. A tree merely
  // preserved for uncommitted work (`removed:false` without it) is deliberately
  // not gated: the follow-up adopts that surviving holder rather than racing it
  // (agentWorkspacePrep's adoptWorktreeHoldingBranch), which is the data-safe path.
  await completeReleasedPullRequest(context, prResult, policy, {
    branchHeld: !!result?.cleanupIncomplete,
  });
  return warnings;
}

function worktreeDeliveryPolicy({ prCompletion, legacyRequestCopilotReview, reviewers }) {
  // Production completion paths pass a resolver-backed policy. Keep the
  // former option as a narrow compatibility fallback for direct callers.
  const resolvedPrCompletion = PR_COMPLETION_VALUES.includes(prCompletion)
    ? prCompletion
    : (legacyRequestCopilotReview ? PR_COMPLETIONS.REVIEW_THEN_MERGE : PR_COMPLETIONS.MERGE_ON_GREEN);
  // Keep the pre-reviewer-chain API contract for direct callers: the legacy
  // flag explicitly requested Copilot, whereas an explicitly supplied empty
  // list means the caller opted into no reviewers. Production callers pass
  // the resolved list, so a fresh install remains reviewer-free by default.
  const reviewerList = reviewers === undefined
    ? (legacyRequestCopilotReview ? [DEFAULT_REVIEWER] : [...DEFAULT_REVIEWERS])
    : normalizeReviewers({ reviewers });
  return { prCompletion: resolvedPrCompletion, reviewerList };
}

export async function handoffPublishedPullRequest(context, cli) {
  await completeReleasedPullRequest(context, { url: context.publishedPrUrl, cli: cli || 'gh' }, worktreeDeliveryPolicy(context));
  return context.warnings;
}

async function preRequestWorktreeReview({ agentId, worktreePath, warnings }, prResult, runsReviewLoop, reviewerList) {
  const copilotIsFirst = reviewerList[0] === DEFAULT_REVIEWER;
  const nonCopilotReviewers = reviewerList.filter(r => r !== DEFAULT_REVIEWER);
  // Pre-request the native Copilot review ONLY when copilot LEADS the order — it
  // then reviews the freshly-opened PR. When copilot is configured after a CLI
  // reviewer (e.g. [codex, copilot]), pre-requesting now would make Copilot review
  // the stale pre-CLI-fix diff; instead the follow-up agent requests it at copilot's
  // turn, after the earlier reviewer's fixes are pushed. This pre-request is a
  // latency optimization only — the follow-up requests Copilot at its turn
  // regardless, so a failed/absent pre-request is recoverable (no reviewer dropped).
  if (runsReviewLoop && copilotIsFirst) {
    const reviewResult = await requestCopilotReview(worktreePath, prResult.url).catch(err => ({ success: false, error: err.message }));
    if (reviewResult.success && reviewResult.skipped) {
      emitLog('info', `🤖 Skipping Copilot pre-request for ${prResult.url} (non-GitHub forge)`, { agentId, prUrl: prResult.url });
    } else if (reviewResult.success) {
      emitLog('success', `🤖 Requested initial Copilot review on ${prResult.url}`, { agentId, prUrl: prResult.url });
    } else {
      emitLog('warn', `🤖 Copilot pre-request failed for ${prResult.url}: ${reviewResult.error} — follow-up will re-request at its turn`, { agentId, prUrl: prResult.url });
      warnings.push(`Copilot review request failed for ${prResult.url}: ${reviewResult.error}`);
    }
  }
  if (runsReviewLoop && nonCopilotReviewers.length > 0) {
    emitLog('info', `🤖 Follow-up will run CLI reviewers: ${nonCopilotReviewers.join(', ')}`, { agentId, prUrl: prResult.url });
  }
}

async function completeReleasedPullRequest(context, prResult, { prCompletion: resolvedPrCompletion, reviewerList }, { branchHeld = false } = {}) {
  const { agentId, originalTask } = context;
  const runsReviewLoop = resolvedPrCompletion === PR_COMPLETIONS.REVIEW_THEN_MERGE;
  if (resolvedPrCompletion === PR_COMPLETIONS.LEAVE_OPEN) {
    emitLog('info', `🤝 Leaving ${prResult.url} open by task completion policy`, { agentId, prUrl: prResult.url });
  } else if (leavesPrForHuman(originalTask) && !runsReviewLoop) {
    emitLog('info', `🤝 Leaving ${prResult.url} open for a human — JIRA-tracked task, no reviewers configured`, { agentId, prUrl: prResult.url });
  } else if (!await queueWorktreeMerge(context, prResult, resolvedPrCompletion)) {
    if (branchHeld) deferFollowUpWhileBranchHeld(context, prResult.url);
    else {
      await handoffFollowUpAfterRelease(context, prResult.url, {
        prCompletion: resolvedPrCompletion,
        reviewers: runsReviewLoop ? reviewerList : [],
        usernames: runsReviewLoop ? context.usernames : [],
        optionalReviewers: runsReviewLoop ? context.optionalReviewers : [],
        reviewerMaxRounds: runsReviewLoop ? context.reviewerMaxRounds : {},
      });
    }
    return;
  }
  await updateAgent(agentId, { metadata: { handedOffPrUrl: prResult.url } });
}

async function queueWorktreeMerge({ agentId, worktreeBranch, originalTask, description }, prResult, resolvedPrCompletion) {
  // A merge-only GitHub PR needs no model while CI is healthy. Hand it to the
  // merge queue instead; its sweep merges green PRs directly and recreates this exact follow-up only for a failed check or
  // conflict. Non-GitHub forges and unscoped tasks retain the legacy agent
  // path because the merge queue intentionally speaks gh against managed apps.
  const canQueueDeterministicMerge = resolvedPrCompletion === PR_COMPLETIONS.MERGE_ON_GREEN
    && prResult.cli === 'gh'
    && !!originalTask?.metadata?.app;
  let queuedDeterministicMerge = false;
  if (canQueueDeterministicMerge) {
    const parsedPr = parsePullRequestUrl(prResult.url);
    try {
      const { queuePendingMerge } = await import('../mergeQueue.js');
      queuedDeterministicMerge = await queuePendingMerge(originalTask.metadata.app, {
        prUrl: prResult.url,
        prNumber: parsedPr?.number,
        prBranch: worktreeBranch,
        sourceAgentId: agentId,
        sourceTask: {
          id: originalTask?.id || null,
          priority: originalTask?.priority || 'MEDIUM',
          description: originalTask?.description || description || 'CoS automated task',
          metadata: {
            app: originalTask.metadata.app,
            provider: originalTask.metadata.provider,
            providerId: originalTask.metadata.providerId,
            model: originalTask.metadata.model,
            effort: originalTask.metadata.effort,
            executionOptions: originalTask.metadata.executionOptions,
          }
        }
      });
    } catch (err) {
      emitLog('warn', `🤖 Failed to queue deterministic merge for ${prResult.url}: ${err.message}`, { agentId, prUrl: prResult.url });
    }
    if (queuedDeterministicMerge) {
      emitLog('info', `🤖 Queued ${prResult.url} for deterministic merge on the next merge-queue sweep`, { agentId, prUrl: prResult.url });
    }
  }
  return queuedDeterministicMerge;
}

// A follow-up attaches its OWN worktree to the PR branch, which `git worktree
// add` refuses while the old checkout still holds it. When cleanup could not
// release the branch, dispatching now just blocks the task and orphans the PR it
// exists to land — so the dispatch is withheld and the state is reported as a
// retryable cleanup warning. That warning holds the worktree step, so the replay
// when the process exits or PortOS starts retries the removal and hands the PR
// over; branch reconcile drives a PR whose branch is still held then. The PR
// itself is untouched: it stays open/merged as it was.
export function deferFollowUpWhileBranchHeld({ agentId, worktreeBranch, worktreePath, warnings }, prUrl) {
  // The failed removal that left the branch held reported itself; this line only records the deferral.
  emitLog('info', `🌳 Deferring follow-up for ${prUrl} — worktree ${agentId} still holds ${worktreeBranch}`, { agentId, prUrl, branchName: worktreeBranch });
  warnings.push(`PR follow-up for ${prUrl} deferred — worktree ${worktreePath || agentId} still holds branch ${worktreeBranch}; retry the worktree cleanup, then re-dispatch the follow-up`);
}

// Call only after removeWorktree settles: the follow-up attaches its own
// checkout to this branch. Both PR creation and failed-agent recovery use this
// one argument builder; their completion/reviewer compatibility defaults differ.
export async function handoffFollowUpAfterRelease(context, prUrl, overrides, failureKind = 'created') {
  const { agentId, worktreeBranch, sourceWorkspace, warnings, originalTask,
    prCompletion, reviewers, usernames, optionalReviewers, reviewerMaxRounds,
    reviewStopMode, reviewerModels, reviewerEfforts } = context;
  // A replay after the follow-up ended would otherwise queue the next one, for ever.
  if (context.handedOffPrUrl === prUrl) return;
  await spawnReviewLoopFollowUp({
    originalAgentId: agentId, originalTask, prUrl, prBranch: worktreeBranch,
    sourceWorkspace, prCompletion, reviewers, usernames, optionalReviewers,
    reviewerMaxRounds, reviewStopMode, reviewerModels, reviewerEfforts,
    leaveOpen: leavesPrForHuman(originalTask),
    ...overrides,
  }).then(() => updateAgent(agentId, { metadata: { handedOffPrUrl: prUrl } })).catch(err => {
    if (failureKind === 'orphaned') {
      emitLog('warn', `🌳 Failed to spawn a follow-up for orphaned ${prUrl}: ${err.message}`, { agentId });
      warnings.push(`Could not queue a follow-up for ${prUrl}: ${err.message}`);
    } else {
      emitLog('warn', `🤖 Failed to spawn PR follow-up for ${prUrl}: ${err.message}`, { agentId, prUrl });
      warnings.push(`PR follow-up spawn failed for ${prUrl}: ${err.message}`);
    }
  });
}
