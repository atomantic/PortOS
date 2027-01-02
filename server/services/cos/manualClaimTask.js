import { ServerError } from '../../lib/errorHandler.js';
import { applyIssueDispatchHints } from '../../lib/issueDispatchHints.js';
import { matchesGithubActionsIssueLogin } from '../../lib/cos/githubActionsIssueAuthor.js';
import { titleMarksEpic } from '../../lib/dispatchLabels.js';
import { workTrackerLabel } from '../../lib/workTracker.js';
import { prepareAppIssueClaim } from '../appIssues.js';
import { buildClaimWorkTask, resolveClaimAuthorFilter, resolveClaimWorkMetadata } from './cosTaskClaimWork.js';

/** The targeted or next-item claim used by both Issues and the GitHub inbox. */
export async function buildManualClaimTask(appObj, workflow, claimOptions, { expectedGithubIssue } = {}) {
  const { useWorktree, openPR, worktreeChangesExpected } = workflow.settings;
  let expectedContributionTarget;
  let autoCandidate = false;
  if (appObj.contributionMode === 'upstream' && !claimOptions.target) {
    const [{ metadata }, { detectGithubIssues }, { resolveForgeExecOptions }] = await Promise.all([
      resolveClaimWorkMetadata(appObj),
      import('../perpetualWork.js'),
      import('../forgeExecOptions.js'),
    ]);
    const { env } = await resolveForgeExecOptions(appObj.repoPath, { forgeAccount: appObj.forgeAccount });
    const detected = await detectGithubIssues(appObj, {
      issueAuthorFilter: resolveClaimAuthorFilter(claimOptions.issueAuthorFilter, metadata),
      issueExcludeLabels: metadata.issueExcludeLabels,
      issueMinAgeMinutes: metadata.issueMinAgeMinutes,
      requireComplete: true,
      env,
    });
    const candidate = detected.candidates?.[0];
    if (!candidate) throw new ServerError(`No eligible upstream issue to claim (${detected.reason || 'no-actionable-issues'}).${detected.remedy ? ` ${detected.remedy}` : ''}`, {
      status: detected.transient ? 503 : 409, code: 'UPSTREAM_CLAIM_UNAVAILABLE',
    });
    expectedContributionTarget = candidate.contributionTargetAtQueue;
    claimOptions = { ...claimOptions, target: String(candidate.number) };
  }
  const { target, issueContext, expectedIssueUrl } = claimOptions;
  // A manual forge claim is verified by prepareAppIssueClaim below before the
  // task is queued, so the prompt can skip repeating that work. A non-epic
  // title is assumed optimistically; a label-only epic rebuilds the full prompt.
  const forgeTarget = /^#?\d+$/.test(String(target ?? '').trim());
  if (appObj.contributionMode === 'upstream' && !forgeTarget) {
    throw new ServerError('Select an individual numbered upstream issue to claim.', { status: 400, code: 'CLAIM_TARGET_REQUIRED' });
  }
  let claim = await buildClaimWorkTask(appObj, {
    ...claimOptions,
    ...(forgeTarget ? { preverified: true, nonEpic: !titleMarksEpic(issueContext?.title) } : {})
  });
  const checkExpectedTarget = candidate => {
    if (expectedGithubIssue && (candidate.tracker !== 'github' || candidate.target !== target)) {
      throw new ServerError('This app is not configured to claim this GitHub issue', { status: 409, code: 'CLAIM_TRACKER_MISMATCH' });
    }
  };
  checkExpectedTarget(claim);
  if (!claim.target && !claim.taskMetadata?.swarmCount && ['github', 'gitlab'].includes(claim.tracker)) {
    // For an ordinary built-in next-item run, resolve the same eligible issue
    // before model selection. Custom prompts and agent-driven swarms retain
    // their own selection flow, and a failed optional probe retains the
    // existing unpinned coordinator rather than inventing a target.
    const { metadata, interval } = await resolveClaimWorkMetadata(appObj);
    const authorFilter = resolveClaimAuthorFilter(claimOptions.issueAuthorFilter, metadata);
    if (!interval?.prompt && authorFilter !== 'any') {
      const { detectActionableWork } = await import('../perpetualWork.js');
      const detected = await detectActionableWork(claim.tracker === 'gitlab' ? 'claim-issue-gitlab' : 'claim-issue', appObj, {
        issueAuthorFilter: authorFilter,
        issueExcludeLabels: metadata.issueExcludeLabels, issueMinAgeMinutes: metadata.issueMinAgeMinutes,
        requireComplete: true,
      }).catch(() => null);
      const candidate = detected?.candidates?.[0];
      if (detected?.actionable && Number.isSafeInteger(candidate?.number) && candidate.number > 0 && !candidate.epic && !matchesGithubActionsIssueLogin(candidate.author)) {
        autoCandidate = true;
        claimOptions = { ...claimOptions, target: String(candidate.number) };
        claim = await buildClaimWorkTask(appObj, { ...claimOptions, preverified: true, nonEpic: true });
      }
    }
  }
  if (claim.target && ['github', 'gitlab'].includes(claim.tracker)) {
    const preflight = await prepareAppIssueClaim(appObj, claim.target, claim.tracker, { includePreflight: true, ...(expectedGithubIssue ? { expectedGithubIssue } : {}), ...((expectedIssueUrl || (appObj.contributionMode === 'upstream' && issueContext?.url)) ? { expectedIssueUrl: expectedIssueUrl || issueContext.url } : {}), ...(expectedContributionTarget ? { expectedContributionTarget } : {}) });
    const epic = preflight?.epic === true;
    if (appObj.contributionMode === 'upstream' && epic) {
      throw new ServerError('Select an individual non-epic upstream issue; PortOS cannot decompose or label upstream issues.', { status: 400, code: 'UPSTREAM_EPIC_UNSUPPORTED' });
    }
    const needsRebuild = Boolean(
      autoCandidate
      || (epic && !titleMarksEpic(issueContext?.title))
      || preflight?.commentsClear
      || preflight?.linkedWorkClear
      || preflight?.forgeContext
      || preflight?.linkedItems?.length
      || (!issueContext && preflight?.issueContext)
    );
    if (needsRebuild) {
      claim = await buildClaimWorkTask(appObj, {
        ...claimOptions,
        // Prefer the text that was just read and checked over the copy the browser loaded earlier.
        issueContext: appObj.contributionMode === 'upstream' ? preflight?.issueContext : preflight?.issueContext || issueContext,
        preverified: !autoCandidate || !matchesGithubActionsIssueLogin(preflight?.issueAuthor),
        nonEpic: !epic,
        // Inbox work can wait in the queue. Keep the existing live comment
        // screen available if someone posts after the operator presses Claim.
        commentsClear: !expectedGithubIssue && preflight?.commentsClear === true,
        linkedWorkClear: preflight?.linkedWorkClear === true,
        forgeContext: preflight?.forgeContext || null,
        linkedItems: preflight?.linkedItems || null,
      });
      checkExpectedTarget(claim);
    }
    applyIssueDispatchHints(claim.taskMetadata, preflight?.dispatchHints);
  }
  if (appObj.contributionMode === 'upstream' && (!claim.taskMetadata?.claimServerCheckout || !claim.taskMetadata?.contributionTargetAtQueue)) {
    throw new ServerError('Upstream contribution requires the built-in pinned claim prompt.', { status: 400, code: 'UPSTREAM_CLAIM_PROMPT_UNSUPPORTED' });
  }
  const scope = claim.target
    ? `claim ${workTrackerLabel(claim.tracker)} item ${claim.target}`
    : `claim next ${workTrackerLabel(claim.tracker)} item`;
  return {
    description: `${workflow.label} for ${appObj.name} — ${scope} and ship it`,
    // The claim body is the agent's PROMPT, not a human note (#4153) — see
    // server/lib/cos/cosTaskPrompt.js for the field split.
    prompt: claim.prompt,
    // claim.taskMetadata overrides the catalog posture only where it carries a
    // key. All current claim flows (plan-task / claim-issue / claim-issue-gitlab
    // / claim-issue-jira) self-manage their worktree + MR/PR, so false/false
    // remains the CoS provisioning posture. `claimFlow` is a separate
    // lifecycle marker so the prompt builder cannot mistake false/false for a
    // commit-only handoff. The spread stays for a future delegated type that
    // needs CoS-managed isolation. `worktreeChangesExpected` is one such key: the
    // claim flow derives it from the app's RESOLVED work tracker (a file
    // tracker commits its checklist, a forge tracker doesn't), which is more
    // specific than the catalog's commit-shaped default, so the spread wins.
    taskMetadata: {
      useWorktree,
      openPR,
      worktreeChangesExpected,
      ...(claim.target ? { claimTarget: claim.target } : {}),
      ...claim.taskMetadata,
      claimFlow: true
    },
  };
}
