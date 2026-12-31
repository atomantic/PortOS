/** Validate the PR reviewer's decisions against their screened revisions, apply forge actions, and record their results. */
import { sameGithubPullRequestUrl } from '../../lib/gitForge.js';
import { repairResolutionRequiresCi, repairResolutionFor } from '../prRepairResolutionState.js';
import { detectDeterministicModelAbuseSignals } from '../../lib/modelAbuseGuard.js';
import { renderFinding, renderReviewBody, reviewReportText } from '../../lib/prReviewReport.js';
import { PR_HANDBACK, PR_REVIEW_OUTCOME } from '../../lib/prHandbackPolicy.js';
import { getAppById } from '../apps.js';
import { screenedPullRequestFingerprintMatches } from '../../lib/prReviewContent.js';
import { trimTo } from '../../lib/textUtils.js';
import { MAX_DIFF_CHARS, eligibilityFactsStillCurrent, notifyPendingApproval, advanceApprovedPullRequest, createDropLog, assessCurrentPullRequest, formatAssessmentFailureReason, withdrawClosedPullRequestWarnings, approvalAuthorityStillCurrent } from './pullRequestApprovals.js';
import { readState, persistState, approvalEntries, approvalStatePatch } from './state.js';
import { resolveContext, readPullRequest, readDiff, submitReview, postReviewFallback } from './forgeClient.js';
import { createHandbackTracker, handbackStatePatch, applyPullRequestHandback } from './handback.js';

/** Changed RIGHT-side lines that GitHub accepts as inline review anchors. */
export function parseAddedDiffLines(diff) {
  const anchors = new Set();
  let path = null;
  let newLine = 0;
  for (const line of String(diff || '').split('\n')) {
    if (line.startsWith('+++ ')) {
      const raw = line.slice(4).trim();
      path = raw === '/dev/null' ? null : raw.replace(/^b\//, '');
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!path || line.startsWith('diff --git ') || line.startsWith('--- ')) continue;
    if (line.startsWith('+')) {
      anchors.add(`${path}\u0000RIGHT\u0000${newLine}`);
      newLine += 1;
    } else if (!line.startsWith('-') && !line.startsWith('\\ No newline')) {
      newLine += 1;
    }
  }
  return anchors;
}

function normalizeFinding(finding, anchors) {
  if (!finding || typeof finding !== 'object') return null;
  const path = trimTo(finding.path, 500);
  const side = String(finding.side || '').toUpperCase();
  const line = Number(finding.line);
  const rendered = renderFinding(finding);
  if (!path || side !== 'RIGHT' || !Number.isInteger(line) || line < 1 || !rendered) return null;
  if (!anchors.has(`${path}\u0000${side}\u0000${line}`)) return null;
  return {
    comment: { path, side, line, body: rendered.body },
    label: rendered.label,
  };
}

function normalizeReviewDecision(value) {
  if (!value || typeof value !== 'object' || !Number.isInteger(value.number)) return null;
  const verdict = ['approve', 'request_changes', 'defer'].includes(value.verdict) ? value.verdict : null;
  const ciPolicy = ['required', 'skippable'].includes(value.ciPolicy) ? value.ciPolicy : null;
  if (!verdict || !ciPolicy || typeof value.rebaseRequired !== 'boolean') return null;
  return {
    number: value.number,
    headSha: trimTo(value.headSha, 80),
    verdict,
    ciPolicy,
    rebaseRequired: value.rebaseRequired,
    findings: Array.isArray(value.findings) ? value.findings : [],
  };
}

export function isTaskOutputPayload(payload) {
  return Boolean(payload && typeof payload === 'object' && !Array.isArray(payload)
    && Array.isArray(payload.issueComments) && Array.isArray(payload.pullRequests));
}

function hasUnsafeGeneratedOutput(payload) {
  const generatedText = [
    ...payload.issueComments.map((item) => item?.body),
    ...payload.pullRequests.flatMap((item) => reviewReportText(item)),
  ];
  return generatedText.some((value) => detectDeterministicModelAbuseSignals(value).length > 0);
}

/** The ledger entry a fresh APPROVE hands to `advanceApprovedPullRequest`. */
function approvalRecordFor(pr, target, decision, app, repairReview, forkAuthority) {
  const repair = repairResolutionFor(app, pr.number);
  return {
    ...(repair?.head === pr.headRefOid && repairReview?.id === repair.id && repairReview.head === pr.headRefOid ? { repairRunId: repair.id } : {}),
    number: pr.number,
    headSha: pr.headRefOid,
    contentFingerprint: target.contentFingerprint,
    authorLogin: target.authorLogin,
    eligibilityFacts: target.eligibilityFacts,
    url: pr.url,
    ...(forkAuthority ? { forkAuthority } : {}),
    ciPolicy: target.eligibilityFacts?.operatorListedAuthor || repairResolutionRequiresCi(app, pr.number, pr.headRefOid) ? 'required' : decision.ciPolicy,
    rebaseRequired: repairResolutionRequiresCi(app, pr.number, pr.headRefOid) ? false : decision.rebaseRequired,
    reviewedAt: new Date().toISOString(),
    ticks: 0,
  };
}

/**
 * Anchor the reviewer's findings to the diff and decide whether its verdict
 * can become a GitHub APPROVE.
 */
function reviewPlanFor(decision, diff, target) {
  const anchors = parseAddedDiffLines(diff);
  const normalizedFindings = decision.findings.map((finding) => normalizeFinding(finding, anchors)).filter(Boolean);
  const hasInvalidFinding = normalizedFindings.length !== decision.findings.length;
  const diffInsufficient = target.diffTruncated || diff.length > MAX_DIFF_CHARS;
  return {
    normalizedFindings,
    findings: normalizedFindings.map(({ comment }) => comment),
    hasInvalidFinding,
    // Every finding blocks, valid or not: a legacy blocking:false is a severity
    // hint, never permission to approve past a finding.
    canApprove: decision.verdict === 'approve'
      && !diffInsufficient
      && decision.findings.length === 0,
  };
}

/**
 * Post the review for a PR the coordinator will not approve, then hand the PR
 * to whoever can act on it. `{ reviewed, handedBack }` report what happened.
 */
async function postNonApprovingReview({ app, ctx, pr, raw, decision, review, target, handbacks, drops, recheck }) {
  const { normalizedFindings, findings, hasInvalidFinding } = review;
  if (!await recheck()) return { reviewed: false, handedBack: false };
  const downgraded = hasInvalidFinding && decision.verdict !== 'request_changes';
  const shouldRequestChanges = decision.verdict === 'request_changes' || decision.findings.length > 0;
  const summary = renderReviewBody({
    report: raw,
    verdict: shouldRequestChanges ? 'request_changes' : 'defer',
    findings: normalizedFindings,
    downgraded,
  });
  const posted = shouldRequestChanges
    ? await submitReview(ctx, pr.number, pr.headRefOid, { body: summary, event: 'REQUEST_CHANGES', comments: findings })
      || await submitReview(ctx, pr.number, pr.headRefOid, { body: summary, event: 'COMMENT', comments: findings })
    : await submitReview(ctx, pr.number, pr.headRefOid, { body: summary, event: 'COMMENT', comments: findings })
      || await postReviewFallback(ctx, pr.number, summary);
  if (!posted) {
    drops.record(pr.number, 'GitHub rejected the review comment');
    return { reviewed: false, handedBack: false };
  }
  // The review is posted and the PR is going nowhere on its own. Hand it to
  // whoever can act on it — a remediation agent when the head branch is
  // writable and the findings are concrete, the opener otherwise.
  const handback = await applyPullRequestHandback({
    app, ctx, pr, tracker: handbacks,
    authorLogin: target.authorLogin,
    reason: 'the review reported blocking findings',
    reviewOutcome: shouldRequestChanges ? PR_REVIEW_OUTCOME.REQUEST_CHANGES : PR_REVIEW_OUTCOME.DEFER,
    downgraded,
  });
  return { reviewed: true, handedBack: handback !== PR_HANDBACK.NONE };
}

/**
 * Re-verify one reviewed PR against the content the security scan screened,
 * with a single exit carrying the reason.
 *
 * These checks are what stand between a model's verdict and a real merge, and
 * they are the reason the loop can silently do nothing. Keeping them in one
 * place means the NEXT guard added here cannot forget to name itself — which is
 * exactly how the last one got lost.
 */
async function verifyScreenedPullRequest(ctx, raw, expectedPullRequests, toolFreeReview) {
  const decision = normalizeReviewDecision(raw);
  if (!decision) {
    return { number: raw?.number ?? '?', reason: 'the reviewer returned a decision this hook could not validate' };
  }
  const { number } = decision;
  const target = expectedPullRequests.get(number);
  if (!target || decision.headSha !== target.headSha) {
    return { number, reason: 'it is not the screened PR/commit this run was handed' };
  }
  const pr = await readPullRequest(ctx, number);
  if (!pr) return { number, reason: 'it could not be read from GitHub' };
  if (pr.state !== 'OPEN' || pr.headRefOid !== target.headSha) {
    return { number, reason: 'it closed or moved to a new head commit during the review' };
  }
  // Check the raw evidence before normalization can discard or relabel it.
  if (toolFreeReview && Array.isArray(raw.testEvidence) && raw.testEvidence.some(item => item?.status !== 'not-run')) {
    return { number, pr, reason: 'the tool-free reviewer reported a test run', notify: true };
  }
  const diff = await readDiff(ctx, number);
  if (diff === null) return { number, reason: 'its diff could not be re-read for verification' };
  // A PR description can change without changing its head SHA. Require the
  // exact content screened before cognition, not merely the same revision,
  // before any review, rebase, or merge action.
  if (!screenedPullRequestFingerprintMatches(target.contentFingerprint, pr, diff)) {
    // `pr` rides along so the notification can still link to it.
    return { number, pr, reason: 'its content no longer matches what the security scan screened', notify: true };
  }
  const assessment = await assessCurrentPullRequest(ctx, pr, diff);
  if (!assessment.ok) {
    return {
      number, pr, reason: formatAssessmentFailureReason(assessment), notify: true,
      retryFresh: assessment.code === 'security-action-forge-state-changed'
    };
  }
  return { ok: true, decision, target, pr, diff, assessment };
}

/**
 * Strict pull request coverage: no issue comments, and exactly one decision per
 * handed PR at its screened head, each of which carries a screened fingerprint.
 */
function coversExpectedPullRequests(payload, expectedPullRequests) {
  const seen = new Set();
  return payload.issueComments.length === 0
    && payload.pullRequests.length === expectedPullRequests.size
    && payload.pullRequests.every((raw) => {
      const decision = normalizeReviewDecision(raw);
      if (!decision || seen.has(decision.number)) return false;
      seen.add(decision.number);
      const target = expectedPullRequests.get(decision.number);
      return Boolean(target && decision.headSha === target.headSha && target.contentFingerprint);
    });
}

/**
 * Verify, review and (when approved) land one PR decision, recording its approval disposition.
 */
async function reviewScreenedPullRequest({ app, ctx, raw, expectedPullRequests, drops, handbacks, approvalChanges, requireEligibilityFacts, toolFreeReview, repairReview, forkAuthority }) {
  let verified = await verifyScreenedPullRequest(ctx, raw, expectedPullRequests, toolFreeReview);
  if (verified.retryFresh) {
    // A check or base can settle during local screening. Re-read and screen
    // once on the new state, still requiring the original screened head and diff.
    verified = await verifyScreenedPullRequest(ctx, raw, expectedPullRequests, toolFreeReview);
  }
  if (!verified.ok) {
    drops.record(verified.number, verified.reason);
    if (verified.notify) {
      await notifyPendingApproval(app, { number: verified.number, url: verified.pr?.url || null },
        `The review finished, but ${verified.reason}, so PortOS took no action on it.`);
    }
    return { reviewed: false, handedBack: false, landing: null };
  }
  const { decision, target, pr, diff, assessment } = verified;
  const skipped = () => ({ reviewed: false, handedBack: false, landing: null });
  const eligibilityRequired = requireEligibilityFacts
    || Object.hasOwn(target, 'eligibilityFacts');
  const eligibilityStillCurrent = async () => {
    if (forkAuthority && !await approvalAuthorityStillCurrent(app, ctx, { number: pr.number, url: pr.url, forkAuthority }, pr)) {
      drops.record(decision.number, 'the verified fork changed before action');
      return false;
    }
    if (!await assessment.stillCurrent()) {
      drops.record(decision.number, 'the assessed contribution or CI changed before action');
      return false;
    }
    if (!eligibilityRequired) return true;
    const current = await eligibilityFactsStillCurrent(ctx, pr, target, app.id);
    if (!current) {
      approvalChanges.set(pr.number, null);
      drops.record(decision.number, target.eligibilityFacts?.operatorListedAuthor
        ? 'the linked issue or PR author policy changed since the eligibility gate ran'
        : 'the linked issue state or author assignment changed since the eligibility gate ran');
    }
    return current;
  };
  const review = reviewPlanFor(decision, diff, target);
  if (!review.canApprove) {
    const outcome = await postNonApprovingReview({
      app, ctx, pr, raw, decision, review, target, handbacks, drops, recheck: eligibilityStillCurrent,
    });
    return { reviewed: outcome.reviewed, handedBack: outcome.handedBack, landing: null };
  }
  if (!await eligibilityStillCurrent()) return skipped();
  // Every accepted finding is blocking, so an approvable review never carries inline comments.
  const approved = await submitReview(ctx, pr.number, pr.headRefOid, {
    body: renderReviewBody({ report: raw, verdict: 'approve' }),
    event: 'APPROVE',
  });
  if (!approved) {
    drops.record(decision.number, 'GitHub rejected the approving review, so no CI approval or merge could follow');
    return skipped();
  }
  const landing = await advanceApprovedPullRequest({
    app, ctx, pr, diff, handbacks, source: 'fresh',
    approval: approvalRecordFor(pr, target, decision, app, repairReview, forkAuthority),
    recheck: eligibilityStillCurrent,
  });
  if (landing.kind === 'hold') approvalChanges.set(pr.number, landing.approval);
  if (landing.kind === 'merged' || landing.kind === 'handed-back' || landing.kind === 'repair-refresh') approvalChanges.set(pr.number, null);
  return { reviewed: true, handedBack: false, landing };
}

/** Validated review/rebase/merge pass run after cognition. */
export async function processTaskOutput({ appId, success, payload, task, requireEligibilityFacts = false, toolFreeReview = false } = {}) {
  if (!appId || !success) return { action: 'no-op', reason: !success ? 'agent-failed' : 'missing-app' };
  if (!isTaskOutputPayload(payload)) return { action: 'no-op', reason: 'unparseable-response' };
  // A compromised reviewer must not be able to smuggle an instruction through
  // its own summary/comment text. Validate the complete generated envelope
  // before reading fresh forge state or performing any mutation; one unsafe
  // field invalidates the whole batch rather than allowing earlier decisions
  // to be posted before a later one is inspected.
  if (hasUnsafeGeneratedOutput(payload)) return { action: 'no-op', reason: 'unsafe-model-output' };
  const expected = task?.metadata?.issueWatcher;
  if (!expected || !Array.isArray(expected.issueComments) || !Array.isArray(expected.pullRequests)) {
    return { action: 'no-op', reason: 'missing-hook-metadata' };
  }
  const expectedPullRequests = new Map(expected.pullRequests.map((item) => [item.number, item]));
  if (expected.strictPullRequestCoverage === true && !coversExpectedPullRequests(payload, expectedPullRequests)) {
    return { action: 'no-op', reason: 'incomplete-pull-request-response' };
  }
  const app = await getAppById(appId);
  const expectedReviewTarget = task.metadata?.expectedReviewTarget;
  const forkAuthority = expected.forkAuthority || expectedReviewTarget?.forkAuthority;
  if (forkAuthority || app?.contributionMode === 'upstream') {
    const { resolvePinnedForkOperationApp } = await import('../managedAppRepositories.js');
    if (forkAuthority?.contributionModeAtQueue !== 'origin' || !await resolvePinnedForkOperationApp(app, forkAuthority).catch(() => null)) {
      return { action: 'no-op', reason: 'repo-unavailable' };
    }
  }
  const ctx = app ? await resolveContext(app) : null;
  if (expectedReviewTarget?.url && !sameGithubPullRequestUrl(expectedReviewTarget.url, `https://${ctx?.host}/${ctx?.repoFullName}/pull/${task.metadata.targetPullRequest}`)) {
    return { action: 'no-op', reason: 'repo-unavailable' };
  }
  if (!app || !ctx || ctx.repoFullName !== expected.repoFullName
    || (forkAuthority && forkAuthority.contributionTargetAtQueue.originRepo.toLowerCase() !== ctx.repoSpec.toLowerCase())) {
    return { action: 'no-op', reason: 'repo-unavailable' };
  }
  await withdrawClosedPullRequestWarnings(app, ctx);

  const approvalChanges = new Map();
  const drops = createDropLog();
  const handbacks = createHandbackTracker(app);
  // One disposition per approved PR; the result counts are tallied from them.
  const landings = [];
  let reviewed = 0;
  let handedBack = 0;
  for (const raw of payload.pullRequests) {
    const step = await reviewScreenedPullRequest({
      app, ctx, raw, expectedPullRequests, drops, handbacks, approvalChanges, requireEligibilityFacts, toolFreeReview,
      repairReview: { id: task.metadata.repairResolutionId, head: task.metadata.repairExpectedHeadSha }, forkAuthority,
    });
    if (step.reviewed) reviewed += 1;
    if (step.handedBack) handedBack += 1;
    if (step.landing) landings.push(step.landing);
  }

  const handbackPatch = handbackStatePatch(handbacks);
  await persistState(appId, (state) => ({
    ...approvalStatePatch(state, approvalEntries(readState(app)), approvalChanges),
    lastCheckedAt: new Date().toISOString(),
    lastError: null,
    ...(typeof handbackPatch === 'function' ? handbackPatch(state) : handbackPatch),
  }));
  const landed = (kind) => landings.filter((outcome) => outcome.kind === kind).length;
  return {
    action: 'processed',
    reviewed,
    rebased: landed('rebased'),
    merged: landed('merged'),
    handedBack: handedBack + landings.filter((outcome) => outcome.handedBack).length,
    dropped: drops.dropped,
  };
}
