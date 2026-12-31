/** Recheck screened pull requests and advance fresh and previously queued approvals through CI, rebase, and merge. */
import { getInstanceId } from '../instanceIdentity.js';
import { collectRepairFeedback } from '../prRepairEvidence.js';
import { mergeGithubPullRequest } from '../appPullRequestMerge.js';
import { execGh } from '../github/github.js';
import { repairResolutionFor, ACTIVE_REPAIR_STATUSES, REPAIR_MAX_AGE_MS, repairCheckNameCounts } from '../prRepairResolutionState.js';
import { createConcurrencyGate } from '../../lib/concurrencyGate.js';
import { createKeyedFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { MODEL_ABUSE_GUARD_MAX_INPUT_CHARS, issuePrerequisiteWaived, linkedIssueAssignmentFact, linkedIssueAssignmentsAllowReview, linkedIssueIntentFingerprint } from '../../lib/modelAbuseGuard.js';
import { PR_HANDBACK } from '../../lib/prHandbackPolicy.js';
import { mergePR } from '../git/prs.js';
import { getAppById } from '../apps.js';
import { isListedPrReviewerAuthor } from '../../lib/prReviewerAuthors.js';
import { getOriginInfo } from '../../lib/gitRemote.js';
import { githubApiHost } from '../../lib/workTracker.js';
import { sameGithubPullRequestUrl } from '../../lib/gitForge.js';
import { replaceByMetadata, getNotifications, removeNotification, NOTIFICATION_TYPES, PRIORITY_LEVELS } from '../notifications.js';
import { normalizeEligibilityFacts } from '../modelAbuseGuard.js';
import { screenedPullRequestFingerprintMatches } from '../../lib/prReviewContent.js';
import { parseGitDiffHeader } from '../../lib/diffHiddenContentScan.js';
import { classifyChecks } from '../../lib/pullRequestReadiness.js';
import { sameLogin, isOpenIssue, runGh, runJson, apiArgs, readPullRequest, readDiff, readBehindBy, updatePullRequestBranch } from './forgeClient.js';
import { readState, persistState, approvalEntries, approvalStatePatch } from './state.js';
import { createHandbackTracker, handbackStatePatch, applyPullRequestHandback } from './handback.js';

export const MAX_DIFF_CHARS = MODEL_ABUSE_GUARD_MAX_INPUT_CHARS;

export const MAX_PENDING_APPROVAL_TICKS = 12;

export const MAX_CONCURRENT_PULL_REQUESTS = 3;

// Cap simultaneous unqueued `gh pr view` / `gh pr diff` reads across nested
// app and PR concurrency so multi-app sweeps do not multiply GitHub CLI traffic.
export const MAX_CONCURRENT_FORGE_READS = 3;

const forgeReadGate = createConcurrencyGate(MAX_CONCURRENT_FORGE_READS);

const readPullRequestGuarded = (ctx, number) => forgeReadGate.run(() => readPullRequest(ctx, number));
const readDiffGuarded = (ctx, number) => forgeReadGate.run(() => readDiff(ctx, number));

// Serialize repository-mutating actions (`mergePR` and `updatePullRequestBranch`)
// per actual repository so concurrent approvals (even across multiple apps
// pointing to the same repository) do not race on the base branch.
const queueRepoMutation = createKeyedFileWriteQueue();

function repoMutationKey(app, ctx) {
  if (ctx?.host && ctx?.repoFullName) {
    return `${String(ctx.host).toLowerCase()}/${String(ctx.repoFullName).toLowerCase()}`;
  }
  if (ctx?.repoSpec) return String(ctx.repoSpec).toLowerCase();
  if (app?.repoPath) return String(app.repoPath);
  return app?.id || null;
}

// Two paths reach the same outcome — the review pass and the merge poller both
// find an approved PR with a red check — so the hand-back reads identically
// whichever one got there first.
const CI_FAILING_HANDBACK_REASON = 'the PR was approved but CI is failing';

// GitHub holds the workflow runs of a first-time fork contributor until a
// maintainer clicks "Approve and run", so an approved external PR otherwise
// sits at zero checks and never merges. CI is deliberately NOT started before
// that point: an unreviewed or rejected PR must not spend runner minutes or
// get a foothold on the runners. Only once the coordinator has posted its own
// APPROVE on content it screened and reviewed does it approve the held runs
// itself — and never when the PR edits a workflow file, since that run would
// execute the contributor's workflow changes; those stay for a human.
const WORKFLOW_PATH_RE = /^\.github\/workflows\//;

// Read from the complete screened diff: `gh pr view --json files` stops at 100
// files without saying so. A missing diff or an unreadable header proves
// nothing about the paths, so it counts as a workflow edit.
const touchesWorkflowFiles = (diff) => typeof diff !== 'string' || diff.split('\n').some((line) => {
  if (!line.startsWith('diff --git ')) return false;
  const paths = parseGitDiffHeader(line);
  return !paths || WORKFLOW_PATH_RE.test(paths.oldPath) || WORKFLOW_PATH_RE.test(paths.newPath);
});

// A held run is CI that has not finished, but the check rollup does not list it:
// the PR reads as having no checks, or as green when only another check passed.
const HELD_RUNS = Object.freeze({ NONE: 'none', FOUND: 'found', UNREADABLE: 'unreadable' });

const HELD_RUN_HOLD_REASONS = {
  [HELD_RUNS.FOUND]: 'a workflow run that needs approval has not finished',
  [HELD_RUNS.UNREADABLE]: 'its workflow runs could not be read from GitHub',
};

/**
 * Approve the PR's held runs and report whether it had any (`HELD_RUNS`), or
 * null when `authorize` refused. A run approved here still counts as found: its
 * checks attach later, so the rollup this pass read cannot include them.
 */
async function approveHeldWorkflowRuns(ctx, pr, diff, authorize) {
  const runs = await runJson(apiArgs(ctx, `repos/${ctx.repoFullName}/actions/runs?head_sha=${pr.headRefOid}&status=action_required&per_page=20`), ctx);
  if (!Array.isArray(runs?.workflow_runs)) return HELD_RUNS.UNREADABLE;
  const held = runs.workflow_runs;
  if (held.length === 0) return HELD_RUNS.NONE;
  if (touchesWorkflowFiles(diff)) return HELD_RUNS.FOUND;
  let approved = 0;
  for (const run of held) {
    if (!Number.isInteger(run?.id)) continue;
    if (!await authorize()) return null;
    const ok = await runGh(apiArgs(ctx, `repos/${ctx.repoFullName}/actions/runs/${run.id}/approve`, { method: 'POST' }), ctx)
      .then(() => true)
      .catch(() => false);
    if (ok) approved += 1;
  }
  if (approved > 0) console.log(`✅ pr-reviewer: approved ${approved} held workflow run(s) for PR #${pr.number}`);
  return HELD_RUNS.FOUND;
}

function sameNumberList(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  return a.length === b.length && a.every((number, index) => number === b[index]);
}

/**
 * Re-fetch the issue facts that admitted a public PR immediately before an
 * action. Issue state and assignees can change while Stage 2/3 is running; an
 * old allowlist must never remain sufficient for a later review or merge.
 */
export async function eligibilityFactsStillCurrent(ctx, pr, target, appId) {
  const expected = normalizeEligibilityFacts(target?.eligibilityFacts);
  const authorLogin = typeof target?.authorLogin === 'string' ? target.authorLogin.trim() : '';
  if (!authorLogin || !sameLogin(pr?.author?.login, authorLogin)) return false;
  if (expected.operatorListedAuthor) {
    const app = appId ? await getAppById(appId, { fresh: true }) : null;
    if (app?.archived || app?.repoPath !== ctx.cwd || !isListedPrReviewerAuthor(app, ctx.host, ctx.repoFullName, authorLogin)) return false;
    // The app path can stay the same while the operator changes its Git origin.
    // Do not allow the cached forge context to authorize a write on a new repo.
    const origin = await getOriginInfo(app.repoPath).catch(() => null);
    if (!isListedPrReviewerAuthor(app, githubApiHost(origin?.host), origin?.fullName, authorLogin)) return false;
  }
  // Operator opt-in waives assignment, never intent already assessed.
  const waived = issuePrerequisiteWaived(expected);
  if (waived && !expected.intentFingerprint) return true;
  if (!expected.issueLookupComplete) return false;

  const issues = await Promise.all(expected.linkedIssueNumbers.map((number) => (
    runJson(apiArgs(ctx, `repos/${ctx.repoFullName}/issues/${number}`), ctx)
  )));
  if (issues.some((issue, index) => issue?.number !== expected.linkedIssueNumbers[index]
    || !['open', 'closed'].includes(String(issue.state).toLowerCase()))) return false;

  const openIssues = issues.filter((issue) => (
    !issue.pull_request && isOpenIssue(issue)
  ));
  const openLinkedIssueNumbers = openIssues.map((issue) => issue.number);
  const assignmentFacts = { openerAssignedIssueNumbers: [], unassignedIssueNumbers: [] };
  for (const issue of openIssues) {
    const assignment = linkedIssueAssignmentFact(issue, authorLogin);
    if (assignment) assignmentFacts[assignment].push(issue.number);
  }
  const actual = normalizeEligibilityFacts({
    linkedIssueNumbers: expected.linkedIssueNumbers,
    openLinkedIssueNumbers,
    ...assignmentFacts,
    issueLookupComplete: true,
  });
  if (!waived && (!linkedIssueAssignmentsAllowReview(actual)
    || !sameNumberList(expected.openLinkedIssueNumbers, actual.openLinkedIssueNumbers)
    || !sameNumberList(expected.openerAssignedIssueNumbers, actual.openerAssignedIssueNumbers)
    || !sameNumberList(expected.unassignedIssueNumbers, actual.unassignedIssueNumbers))) return false;

  // The gate judged the diff against the issue text as it read at scan time. A
  // requirement that was rewritten since is a different requirement, so the old
  // verdict no longer covers it. Facts recorded before intent was screened
  // carry no fingerprint and keep their previous meaning.
  if (!expected.intentFingerprint) return true;
  const currentIntent = linkedIssueIntentFingerprint(openIssues.map((issue) => ({
    number: issue.number, title: issue.title, body: issue.body,
  })));
  return currentIntent === expected.intentFingerprint;
}

// The durable original grant, not the app's current writable fork alone, owns
// a pending decision. Ordinary legacy approvals without a URL retain their
// old behavior, but a known URL mismatch and any unpinned fork fail closed.
export async function approvalAuthorityStillCurrent(app, ctx, approval, pr = null) {
  const canonical = `https://${ctx?.host}/${ctx?.repoFullName}/pull/${approval.number}`;
  if (approval.url && (!sameGithubPullRequestUrl(approval.url, canonical) || (pr && !sameGithubPullRequestUrl(approval.url, pr.url)))) return false;
  if (!approval.forkAuthority && app?.contributionMode !== 'upstream') {
    // Re-read the app defaults without adding a fresh-forge gate to ordinary
    // approvals. The fork path below always requires a fresh topology proof.
    const current = approval.url && app?.id ? await getAppById(app.id) : app;
    return Boolean(current && current.contributionMode !== 'upstream');
  }
  if (approval.forkAuthority?.contributionModeAtQueue !== 'origin' || !approval.url || !app?.id) return false;
  const pin = approval.forkAuthority.contributionTargetAtQueue;
  if (pin?.originRepo?.toLowerCase() !== ctx.repoSpec?.toLowerCase()) return false;
  const currentApp = await getAppById(app.id, { fresh: true });
  const { resolvePinnedForkOperationApp } = await import('../managedAppRepositories.js');
  return Boolean(await resolvePinnedForkOperationApp(currentApp, approval.forkAuthority).catch(() => null));
}

async function keepPendingApproval(app, approval, reason, { patch = {}, ctx = null, pr = null, tracker = null } = {}) {
  const next = { ...approval, ...patch, ticks: (approval.ticks || 0) + 1 };
  if (next.ticks >= MAX_PENDING_APPROVAL_TICKS) {
    await notifyPendingApproval(app, approval, `PortOS stopped polling after ${MAX_PENDING_APPROVAL_TICKS} checks because ${reason}.`);
    // Polling gave up, so this is the last moment anything is watching the PR.
    // Hand it over rather than leave an approved-but-unlandable PR unowned.
    // `pr` is null when a forge read (the PR or its diff) failed: there is
    // nothing to decide from, and our own failed read is no reason to hand back.
    if (pr && await approvalAuthorityStillCurrent(app, ctx, approval, pr)) await applyPullRequestHandback({
      app, ctx, pr, tracker,
      authorLogin: approval.authorLogin,
      reason: `PortOS stopped polling because ${reason}`,
      notMergeReady: true,
    });
    return null;
  }
  return next;
}

async function evaluatePendingApproval({ app, ctx, approval, initialHandbackLedger }) {
  const tracker = { ledger: [...initialHandbackLedger], written: new Map() };
  const authorityChanged = async () => {
    if (approval.autoMergeEnabled === true) {
      if (!approval.autoMergeRevocationFailed) await notifyPendingApproval(app, approval,
        'The original repository authority is no longer current. PortOS cannot safely revoke the armed auto-merge; check the original pull request.');
      return { remainingEntry: { ...approval, autoMergeRevocationFailed: true }, drop: null, tracker };
    }
    return { remainingEntry: null, drop: { number: approval.number, reason: 'its original repository authority changed' }, tracker };
  };
  try {
    if (!await approvalAuthorityStillCurrent(app, ctx, approval)) return authorityChanged();
    const pr = await readPullRequestGuarded(ctx, approval.number);
    if (!pr || pr.number !== approval.number || !['OPEN', 'CLOSED', 'MERGED'].includes(pr.state)) {
      // An unreadable or malformed receipt cannot establish that a legacy
      // remote auto-merge was revoked or became terminal. Keep this fence
      // indefinitely, just as for a failed explicit revocation: dropping it
      // after the ordinary read budget would permit a concurrent repair write
      // while GitHub may still land the old branch.
      if (approval.autoMergeEnabled === true) {
        if (!approval.autoMergeRevocationFailed) await notifyPendingApproval(app, approval,
          'GitHub could not confirm the pull request state, so its armed auto-merge may still be active. PortOS will keep the receipt until it can verify closure or disable auto-merge.');
        return { remainingEntry: { ...approval, autoMergeRevocationFailed: true }, drop: null, tracker };
      }
      const remainingEntry = await keepPendingApproval(app, approval, 'it could not be read from GitHub', { tracker });
      return { remainingEntry, drop: null, tracker };
    }
    if (!await approvalAuthorityStillCurrent(app, ctx, approval, pr)) return authorityChanged();
    if (pr.state !== 'OPEN') return { remainingEntry: null, drop: null, tracker };
    // Upgrade old queues before any further wait/action: GitHub auto-merge
    // would otherwise bypass the current content and security-model gates.
    let currentApproval = approval;
    if (currentApproval.autoMergeEnabled) {
      if (!await approvalAuthorityStillCurrent(app, ctx, currentApproval, pr)) return authorityChanged();
      const disabled = await runGh(['pr', 'merge', String(pr.number), '--repo', ctx.repoSpec, '--disable-auto'], ctx)
        .then(() => true, () => false);
      if (!disabled) {
        // An armed remote action must remain tracked even when the ordinary
        // polling budget expires. Notify once, then keep retrying revocation.
        if (!currentApproval.autoMergeRevocationFailed) {
          await notifyPendingApproval(app, currentApproval, 'GitHub auto-merge could not be disabled for security reassessment. Disable it on the PR; PortOS will keep trying.');
        }
        return { remainingEntry: { ...currentApproval, autoMergeRevocationFailed: true }, drop: null, tracker };
      }
      currentApproval = { ...currentApproval, autoMergeEnabled: false };
    }
    if (pr.headRefOid !== currentApproval.headSha) {
      return { remainingEntry: null, drop: { number: pr.number, reason: 'a new head commit replaced the approved one' }, tracker };
    }
    const repair = repairResolutionFor(app, pr.number);
    if (repair?.head === pr.headRefOid && ACTIVE_REPAIR_STATUSES.has(repair.status)
      && (currentApproval.repairRunId !== repair.id || !Number.isFinite(Date.parse(currentApproval.reviewedAt || ''))
        || Date.parse(currentApproval.reviewedAt) < Date.parse(repair.createdAt))) {
      return { remainingEntry: null, drop: { number: pr.number, reason: 'an explicit repair resolution requires a fresh approval' }, tracker };
    }
    const approvedDiff = await readDiffGuarded(ctx, pr.number);
    // A failed read says nothing about the content, so it cannot discard the approval.
    if (approvedDiff === null) {
      const remainingEntry = await keepPendingApproval(app, currentApproval, 'its diff could not be read from GitHub');
      return { remainingEntry, drop: null, tracker };
    }
    if (approvedDiff.length > MAX_DIFF_CHARS) {
      return { remainingEntry: null, drop: { number: pr.number, reason: 'its diff is larger than the security scan accepts' }, tracker };
    }
    if (!screenedPullRequestFingerprintMatches(currentApproval.contentFingerprint, pr, approvedDiff)) {
      // A maintainer can edit the title/body or a contributor can replace the
      // head after the review. An old approval is never enough to merge the
      // new content, so discard the pending action and require a fresh run.
      return { remainingEntry: null, drop: { number: pr.number, reason: 'its content no longer matches the approved revision' }, tracker };
    }
    const [assessment, eligibilityCurrent] = await Promise.all([
      assessCurrentPullRequest(ctx, pr, approvedDiff),
      currentApproval.eligibilityFacts !== undefined
        ? eligibilityFactsStillCurrent(ctx, pr, currentApproval, app.id)
        : true,
    ]);
    if (!assessment.ok) {
      const remainingEntry = await keepPendingApproval(app, currentApproval, formatAssessmentFailureReason(assessment));
      return { remainingEntry, drop: null, tracker };
    }
    if (!eligibilityCurrent) {
      await notifyPendingApproval(app, currentApproval, currentApproval.eligibilityFacts?.operatorListedAuthor
        ? 'The linked issue or PR author policy changed, so the previous approval was discarded.'
        : 'The linked issue state or assignee changed, so the previous approval was discarded.');
      return { remainingEntry: null, drop: null, tracker };
    }
    const outcome = await advanceApprovedPullRequest({
      app, ctx, pr, diff: approvedDiff, approval: currentApproval, handbacks: tracker, source: 'queued',
      recheck: async () => await approvalAuthorityStillCurrent(app, ctx, currentApproval, pr)
        && await assessment.stillCurrent()
        && (!currentApproval.eligibilityFacts?.operatorListedAuthor || await eligibilityFactsStillCurrent(ctx, pr, currentApproval, app.id)),
    });
    if (outcome.kind === 'hold') {
      const remainingEntry = await keepPendingApproval(app, outcome.approval, outcome.reason, { ctx, pr, tracker });
      return { remainingEntry, drop: null, tracker };
    }
    return { remainingEntry: null, drop: null, tracker };
  } catch (err) {
    console.error(`❌ pr-reviewer: pending approval check failed for PR #${approval.number}: ${err.message}`);
    return { remainingEntry: approval, drop: null, tracker };
  }
}

export async function processPendingApprovals(app, ctx) {
  await withdrawClosedPullRequestWarnings(app, ctx);
  const approvals = approvalEntries(readState(app));
  const remaining = [];
  const drops = createDropLog();
  const handbacks = createHandbackTracker(app);
  const initialHandbackLedger = [...handbacks.ledger];

  const results = await mapWithConcurrency(approvals, MAX_CONCURRENT_PULL_REQUESTS, (approval) => (
    evaluatePendingApproval({ app, ctx, approval, initialHandbackLedger })
  ));

  for (const result of results) {
    if (result.drop) drops.record(result.drop.number, result.drop.reason);
    if (result.remainingEntry) remaining.push(result.remainingEntry);
    for (const [number, entry] of result.tracker.written) {
      handbacks.ledger = [...handbacks.ledger.filter((item) => item.number !== number), entry];
      handbacks.written.set(number, entry);
    }
  }

  const handbackPatch = handbackStatePatch(handbacks);
  if (approvals.length) {
    const changes = new Map(approvals.map(({ number }) => [number, null]));
    for (const entry of remaining) changes.set(entry.number, entry);
    await persistState(app.id, (state) => ({
      ...approvalStatePatch(state, approvals, changes),
      ...(typeof handbackPatch === 'function' ? handbackPatch(state) : handbackPatch),
    }));
  }
}

export async function withdrawClosedPullRequestWarnings(app, ctx) {
  const notifications = await getNotifications();
  const warnings = notifications.filter((notification) => (
    notification.type === NOTIFICATION_TYPES.AGENT_WARNING
    && notification.metadata?.appId === app.id
    && Number.isInteger(notification.metadata?.issueWatcherPrNumber)
  ));
  await mapWithConcurrency(warnings, MAX_CONCURRENT_PULL_REQUESTS, async (notification) => {
    try {
      const pr = await readPullRequestGuarded(ctx, notification.metadata.issueWatcherPrNumber);
      if (pr && pr.state !== 'OPEN') await removeNotification(notification.id);
    } catch (err) {
      console.error(`❌ pr-reviewer: failed to check warning for PR #${notification.metadata.issueWatcherPrNumber}: ${err.message}`);
    }
  });
}

export async function notifyPendingApproval(app, approval, description) {
  return replaceByMetadata('issueWatcherPrNumber', approval.number, {
    type: NOTIFICATION_TYPES.AGENT_WARNING,
    priority: PRIORITY_LEVELS.HIGH,
    title: `PR Reviewer: PR #${approval.number} needs attention`,
    description,
    link: approval.url,
    metadata: { appId: app.id, issueWatcherPrNumber: approval.number },
  }, (notification) => notification.metadata?.appId === app.id
    && notification.metadata?.issueWatcherPrNumber === approval.number).catch((err) => {
    console.error(`❌ pr-reviewer: failed to notify about PR #${approval.number}: ${err.message}`);
    return null;
  });
}

/**
 * Where the two landing paths genuinely differ, carried as data so the ladder
 * in `advanceApprovedPullRequest` exists once. `fresh` is an APPROVE posted in
 * this pass, `queued` one polled from the persisted ledger. Unifying any row is
 * a policy change, not a refactor.
 *
 * - `releaseHeldRuns`: a fresh approval releases held fork CI right after its
 *   own APPROVE; a queued one only when its rollup would otherwise let it merge.
 * - `dropStale`: a fresh approval that fails its pre-mutation recheck is
 *   abandoned (and rechecked again before it may enter the ledger at all); a
 *   queued one waits another tick, which re-verifies it from scratch.
 * - `ciHoldPatch`: fields a fresh approval settles when it is first queued.
 */
const APPROVAL_LANDING = {
  fresh: {
    releaseHeldRuns: 'after-approve',
    dropStale: true,
    ciHoldPatch: { autoMergeEnabled: false, rebaseRequired: false },
    ciFailedNotice: 'CI reported a failing status, so PortOS did not merge this approved PR.',
  },
  queued: {
    releaseHeldRuns: 'before-merge',
    dropStale: false,
    ciHoldPatch: {},
    ciFailedNotice: 'CI reported a failing status, so PortOS stopped automatic merge polling.',
  },
};

const DROPPED = Object.freeze({ kind: 'dropped' });

/**
 * Advance one approved PR through rebase → CI → merge, or park it.
 *
 * Every forge mutation on the untrusted PR (update-branch, merge) is preceded
 * by the caller's `recheck` — its current eligibility and security-assessment
 * guard — at exactly one call site each. Returns a disposition:
 * `merged` | `rebased` (a fresh review must follow) | `handed-back` (CI
 * failed; `handedBack` says whether anyone took it) | `dropped` | `hold`
 * (`approval` is the entry to keep polling, `reason` why it is waiting).
 * `diff` is the complete diff the caller matched to the screened fingerprint.
 */
export async function advanceApprovedPullRequest({ app, ctx, pr, diff, approval, handbacks, recheck: verifyContent, source }) {
  const verifyAuthority = () => approvalAuthorityStillCurrent(app, ctx, approval, pr);
  const recheck = async () => await verifyAuthority() && await verifyContent();
  if (!await verifyAuthority()) return DROPPED;
  const policy = APPROVAL_LANDING[source];
  // `held` parks the approval as-is; `hold` first re-guards it when a stale
  // approval must drop; `refused` answers a failed pre-mutation recheck.
  const held =(reason, patch = {}) => ({ kind: 'hold', reason, approval: { ...approval, ...patch } });
  const hold = async (reason, patch) => (policy.dropStale && !await recheck() ? DROPPED : held(reason, patch));
  const refused = (reason, patch) => (policy.dropStale ? DROPPED : held(reason, patch));

  const repair = repairResolutionFor(app, pr.number);
  const repairingHead = repair?.head === pr.headRefOid;
  if (repairingHead) {
    approval = { ...approval, ciPolicy: 'required', rebaseRequired: false };
    if (repair.status !== 'awaiting-review' || repair.ownerInstanceId !== await getInstanceId().catch(() => null) || !Number.isFinite(Date.parse(repair.createdAt)) || Date.now() - Date.parse(repair.createdAt) > REPAIR_MAX_AGE_MS
      || approval.repairRunId !== repair.id || !Number.isFinite(Date.parse(approval.reviewedAt || ''))
      || Date.parse(approval.reviewedAt) < Date.parse(repair.createdAt)) return held('the repair authorization or fresh exact-head review is not current');
  }
  const listedAuthor = approval.eligibilityFacts?.operatorListedAuthor === true;
  const releaseHeldRuns = async () => {
    if (!await verifyAuthority() || (listedAuthor && !await recheck())) return null;
    return approveHeldWorkflowRuns(ctx, pr, diff, verifyAuthority);
  };
  let heldRuns = null;
  if (policy.releaseHeldRuns === 'after-approve') {
    heldRuns = await releaseHeldRuns();
    if (!heldRuns) return DROPPED;
  }
  const mutationKey = repoMutationKey(app, ctx);
  const serializeRepoMutation = (fn) => (mutationKey ? queueRepoMutation(mutationKey, fn) : fn());
  if (approval.rebaseRequired) {
    const behindBy = await readBehindBy(ctx, pr);
    if (behindBy === null) return hold('its base relationship could not be read');
    if (behindBy > 0) {
      return serializeRepoMutation(async () => {
        if (!await recheck()) return refused('its required rebase could not be applied');
        if (await updatePullRequestBranch(ctx, pr.number, pr.headRefOid)) return { kind: 'rebased' };
        return held('its required rebase could not be applied');
      });
    }
  }

  const checkRollup = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
  const checks = classifyChecks(checkRollup);
  if (checks === 'failed') {
    if (!await verifyAuthority()) return DROPPED;
    await notifyPendingApproval(app, approval, policy.ciFailedNotice);
    // Dropped from the poll list, so this is the PR's last owner-less moment.
    const handback = await applyPullRequestHandback({
      app, ctx, pr, tracker: handbacks,
      authorLogin: approval.authorLogin,
      reason: CI_FAILING_HANDBACK_REASON,
      notMergeReady: true,
    });
    return { kind: 'handed-back', handedBack: handback !== PR_HANDBACK.NONE };
  }
  if (repairingHead && checks === 'green') {
    const counts = repairCheckNameCounts(checkRollup.map(check => check.name || check.context));
    // Never collapse outcomes by name: two workflows can share a job label.
    // Every actual entry must succeed, and prior multiplicities must be met.
    if (pr.isDraft !== false || !['CLEAN', 'BEHIND'].includes(pr.mergeStateStatus) || ['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(pr.reviewDecision)
      || checkRollup.some(check => !(check.name || check.context) || String(check.conclusion || check.state || '').toUpperCase() !== 'SUCCESS')
      || [...repairCheckNameCounts(repair.expectedChecks)].some(([name, expected]) => (counts.get(name) || 0) < expected)) {
      return hold('the repaired PR still has unresolved review/merge gates or missing/non-success hosted checks', policy.ciHoldPatch);
    }
  }
  // This PR already carries the coordinator's APPROVE, so release any run
  // GitHub still holds before trusting an empty or green rollup.
  if (policy.releaseHeldRuns === 'before-merge' && (checkRollup.length === 0 || checks === 'green')) {
    heldRuns = await releaseHeldRuns();
    if (!heldRuns) return refused('its approval could not be confirmed as current');
  }
  // An empty rollup is ambiguous immediately after review: CI may simply not
  // have attached yet. A low-risk PR may skip CI only after two consecutive
  // scheduled observations see no checks. Active checks are never waived.
  const maySkipEmptyChecks = !listedAuthor && approval.ciPolicy === 'skippable'
    && checkRollup.length === 0
    && approval.noChecksObserved === true;
  // A held run proves CI exists, so it also cancels an earlier such observation.
  const ciHold = {
    ...policy.ciHoldPatch,
    noChecksObserved: (approval.noChecksObserved === true && heldRuns !== HELD_RUNS.FOUND)
      || (checkRollup.length === 0 && heldRuns === HELD_RUNS.NONE),
  };
  if (HELD_RUN_HOLD_REASONS[heldRuns]) return hold(HELD_RUN_HOLD_REASONS[heldRuns], ciHold);
  if ((checks === 'green' || maySkipEmptyChecks) && pr.mergeable === 'MERGEABLE') {
    const mergeOutcome = await serializeRepoMutation(async () => {
      if (!await recheck()) return refused('CI or mergeability did not settle', ciHold);
      if (app.contributionMode === 'upstream') {
        // Never let a ref change turn a fork review into an upstream merge.
        const { resolveAppContributionTarget } = await import('../managedAppRepositories.js');
        const currentApp = await getAppById(app.id);
        const topology = await resolveAppContributionTarget(currentApp).catch(() => null);
        if (!topology || topology.origin.repoSpec.toLowerCase() !== ctx.repoSpec.toLowerCase()) {
          return refused('the verified writable fork changed', ciHold);
        }
      }
      if (repairingHead) {
        // Re-read all review discussions immediately before the standard,
        // remote-only merge. A stale/outdated unresolved thread is still open.
        const [owner, repo] = ctx.repoFullName.split('/');
        const feedback = await collectRepairFeedback({ runGh: args => execGh(args, undefined, { cwd: ctx.cwd, env: ctx.env, maxOutputBytes: 512_000 }),
          parsed: { host: ctx.host, owner, repo }, repo: ctx.repoFullName, number: pr.number, head: pr.headRefOid, required: false }).catch(() => null);
        if (!feedback || feedback.length) {
          const message = feedback ? 'Waiting for unresolved reviewer discussions to be resolved or acknowledged; no review was dismissed.' : 'Review-thread evidence is unavailable; merge held.';
          await persistState(app.id, state => ({ repairResolutions: (state.repairResolutions || []).map(entry => entry.id === repair.id && entry.head === pr.headRefOid && entry.status === 'awaiting-review' ? { ...entry, message } : entry) })).catch(() => {});
          return held('unresolved review discussions or unavailable review-thread evidence', ciHold);
        }
        const latest = await readPullRequestGuarded(ctx, pr.number);
        if (!latest || latest.headRefOid !== pr.headRefOid || latest.baseRefOid !== pr.baseRefOid || latest.state !== 'OPEN'
          || latest.isDraft !== false || latest.mergeable !== 'MERGEABLE' || !['CLEAN', 'BEHIND'].includes(latest.mergeStateStatus)
          || ['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(latest.reviewDecision)
          || JSON.stringify(latest.statusCheckRollup) !== JSON.stringify(pr.statusCheckRollup)) {
          return held('the exact repair merge evidence changed', ciHold);
        }
        // GitHub's PR baseRefOid can lag the actual branch. Verify the actual
        // default ref as well; the standard merge command still honors the
        // forge's branch protection and exact-head lease.
        const encodeBranch = branch => branch.split('/').map(encodeURIComponent).join('/');
        const repoInfo = await runJson(apiArgs(ctx, `repos/${ctx.repoFullName}`), ctx);
        if (repoInfo?.default_branch !== latest.baseRefName) return held('the default branch could not be verified', ciHold);
        const behindBy = await readBehindBy(ctx, latest);
        if (!Number.isSafeInteger(behindBy) || behindBy < 0) return held('the exact current base-to-head ancestry could not be verified', ciHold);
        const ref = await runJson(apiArgs(ctx, `repos/${ctx.repoFullName}/git/ref/heads/${encodeBranch(latest.baseRefName)}`), ctx);
        if (ref?.ref !== `refs/heads/${latest.baseRefName}` || ref.object?.type !== 'commit' || ref.object.sha !== latest.baseRefOid) return held('the actual default branch advanced; recheck the repaired PR', ciHold);
        const latestApp = await getAppById(app.id);
        const authorization = repairResolutionFor(latestApp, pr.number);
        if (authorization?.id !== repair.id || authorization.head !== latest.headRefOid || authorization.status !== 'awaiting-review'
          || Date.now() - Date.parse(authorization.createdAt) > REPAIR_MAX_AGE_MS || latestApp.repoPath !== app.repoPath || latestApp.forgeAccount !== app.forgeAccount) {
          return held('the repair authorization changed before merge', ciHold);
        }
        if (behindBy > 0) {
          // CLEAN does not prove that CI ran against today's default branch.
          // Transfer ownership to the durable resolver: it verifies both refs,
          // publishes only a screened fast-forward two-parent merge, then
          // queues a new pinned-head review and CI. Never land the old head.
          let queued = false;
          await persistState(app.id, state => ({ repairResolutions: (state.repairResolutions || []).map(entry => {
            if (entry.id !== repair.id || entry.head !== latest.headRefOid || entry.status !== 'awaiting-review') return entry;
            queued = true;
            return { ...entry, status: 'queued', refreshBaseSha: latest.baseRefOid, updatedAt: new Date().toISOString(),
              message: 'The contributor branch is behind the current default branch. Refreshing its exact base before fresh CI and review.' };
          }) })).catch(() => { queued = false; });
          return queued ? { kind: 'repair-refresh' } : held('the safe base refresh could not be queued', ciHold);
        }
        if (latest.mergeStateStatus !== 'CLEAN') return held('the current merge readiness has not settled', ciHold);
        if (!await verifyAuthority()) return refused('the original repository authority changed', ciHold);
        await mergeGithubPullRequest({ number: pr.number, headSha: pr.headRefOid }, { repoSpec: ctx.repoSpec, cwd: ctx.cwd, env: ctx.env, method: 'merge', deleteBranch: false }).catch(() => null);
        const receipt = await readPullRequestGuarded(ctx, pr.number);
        if (receipt?.state === 'MERGED' && receipt.headRefOid === pr.headRefOid) return { kind: 'merged' };
        return held('GitHub has not confirmed the exact-head merge', ciHold);
      }
      if (app.contributionMode === 'upstream') {
        if (!await verifyAuthority()) return refused('the original repository authority changed', ciHold);
        const merged = await mergeGithubPullRequest({ number: pr.number, headSha: approval.headSha },
          { repoSpec: ctx.repoSpec, cwd: ctx.cwd, env: ctx.env, method: 'merge', deleteBranch: false }).catch(() => null);
        return merged?.ok ? { kind: 'merged' } : null;
      }
      const merged = await mergePR(app.repoPath, approval.number, { expectedHeadSha: approval.headSha, forgeAccount: app.forgeAccount || null }).catch(() => ({ success: false }));
      if (merged.success) return { kind: 'merged' };
      return null;
    });
    if (mergeOutcome) return mergeOutcome;
  }
  // PortOS owns the wait so a later merge must pass fresh security checks.
  return hold('CI or mergeability did not settle', ciHold);
}

/**
 * Records a completed review decision that was thrown away, and why.
 *
 * Every guard in the action loop fails closed by skipping the PR, which is the
 * right posture and a terrible signal: the pipeline reported three green stages
 * over a PR it had not touched, and nothing anywhere named the reason. A
 * fingerprint builder that had drifted out of sync with the preflight's looked
 * exactly like "the contributor pushed mid-review" — from the outside, both are
 * silence (#7323). So a drop is logged AND carried in the hook's result, which
 * is what the pipeline hands back as the stage's own outcome.
 */
export function createDropLog() {
  const dropped = [];
  return {
    dropped,
    record(number, reason) {
      dropped.push({ number, reason });
      console.warn(`⚠️ pr-reviewer: no action on PR #${number} — ${reason}`);
    },
  };
}

export function formatAssessmentFailureReason(assessment) {
  if (assessment?.code === 'security-action-forge-state-changed') {
    return `the forge evidence did not stabilize (${assessment.message})`;
  }
  // `code`/`cause`/`message` on `assessPullRequestForAction` failures are
  // server-authored, never model prose, so surfacing them is safe and tells
  // operators whether the assessment timed out, exceeded context, or withheld.
  const detail = [assessment?.cause || assessment?.code, assessment?.message].filter(Boolean).join(' — ');
  return detail
    ? `the current security-model assessment did not pass (${detail})`
    : 'the current security-model assessment did not pass';
}

export async function assessCurrentPullRequest(ctx, pr, diff) {
  const { assessPullRequestForAction } = await import('../prReviewerSecurity.js');
  return assessPullRequestForAction({
    pr, diff, repoFullName: ctx.repoFullName,
    readPr: () => readPullRequestGuarded(ctx, pr.number),
    readDiff: () => readDiffGuarded(ctx, pr.number),
    readIssue: (number) => runJson(apiArgs(ctx, `repos/${ctx.repoFullName}/issues/${number}`), ctx),
  }).catch(() => ({ ok: false }));
}
