/**
 * Server-side contract for the pr-reviewer pipeline.
 *
 * Three stages, two of them owned here in full. Security Scan (stage 0) is a
 * server-side preflight, not an agent: `runPrReviewerSecurityPreflight` lists
 * the external open PRs, runs the model-abuse scan through the direct no-tools
 * path, and writes a synthetic stage-0 result into the task metadata so the
 * rest of task creation cannot tell it from a real agent hand-off. The
 * Eligibility Gate is a reasoning-only, tool-free stage whose only durable
 * result is a boolean allowlist. The Actions stage reuses issue-watcher's
 * deterministic forge coordinator after the eligible set has been narrowed.
 *
 * `ensurePrReviewerPipeline` normalizes the stage list; `processTaskOutput`
 * validates what the agent stages return. Keeping that output wrapper separate
 * means the action hook cannot accidentally consume an eligibility response,
 * and eligibility reasons can never cross into the action stage.
 *
 * `cosTaskGenerator.js` composes the preflight into task generation: it owns
 * the spawn ladder and the gates around this one, never the scan itself.
 */

import { isDeepStrictEqual } from 'node:util';
import { MODEL_ABUSE_GUARD_ID, issuePrerequisiteWaived, linkedIssueAssignmentsAllowReview, normalizeEligibilityFacts } from '../lib/modelAbuseGuard.js';
import { isScreenedPullRequestFingerprint } from '../lib/prReviewContent.js';
import { PUBLIC_REVIEW_GATE_EXECUTION_PROFILE } from '../lib/agent/agentExecutionProfiles.js';
import { PR_ELIGIBILITY_EXAMPLE } from '../lib/prReviewReport.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { applyStageExecution } from '../lib/pipelineStageExecution.js';
import { createPrReviewerDefaultStages } from './taskScheduleRegistry.js';
import { getCosTasks } from './cos/cosTaskStore.js';
import { emitLog } from './cos/cosEvents.js';
import {
  isTaskOutputPayload as isIssueWatcherPayload,
  processTaskOutput as processIssueWatcherOutput,
} from './issueWatcher.js';
import { persistState, readState } from './issueWatcher/state.js';
import { writePublicReviewInputSnapshot } from './modelAbuseGuard.js';
import { ON_DEMAND_ORIGINS } from './taskScheduleConstants.js';

const RETRYABLE_GUARD_FAILURES = new Set(['security-guard-timeout', 'security-guard-process-failed']);

const HEAD_SHA_RE = /^[a-f0-9]{40}$/i;
const MAX_REASON_CHARS = 2_000;

const roleForPromptKey = (promptKey) => ({
  'pr-reviewer-security': 'security',
  'pr-reviewer-eligibility': 'eligibility',
  'pr-reviewer-review': 'actions',
}[promptKey] || null);

export function prReviewerStageRole(stage) {
  if (['security', 'eligibility', 'actions'].includes(stage?.role)) return stage.role;
  return roleForPromptKey(stage?.promptKey);
}

function stageWithContract(stage, role) {
  const base = { ...(stage || {}), role, managed: true, readOnly: true };
  if (role === 'security') {
    return {
      ...base,
      promptKey: 'pr-reviewer-security',
      guardId: MODEL_ABUSE_GUARD_ID,
    };
  }
  // Review yields a validated proposal. Screened code is never safe to execute.
  const executionProfile = PUBLIC_REVIEW_GATE_EXECUTION_PROFILE;
  return {
    ...base,
    promptKey: role === 'eligibility' ? 'pr-reviewer-eligibility' : 'pr-reviewer-review',
    useWorktree: true,
    openPR: false,
    simplify: false,
    reviewLoop: false,
    discardWorktree: true,
    noCodeOutput: true,
    executionProfile,
  };
}

/**
 * Normalize a pr-reviewer pipeline before it is initialized. Old persisted
 * schedules used two stages and unlabelled stage objects; insert the mandatory
 * gate while preserving the old review stage's provider/model/effort pins as
 * the optional Actions stage. The operation is idempotent.
 */
export function ensurePrReviewerPipeline(metadata) {
  const stages = metadata?.pipeline?.stages;
  if (!Array.isArray(stages) || stages.length === 0) return metadata;

  const defaultStages = createPrReviewerDefaultStages();
  const firstIsSecurity = prReviewerStageRole(stages[0]) === 'security';
  const security = stageWithContract(firstIsSecurity ? stages[0] : defaultStages[0], 'security');
  const candidates = firstIsSecurity ? stages.slice(1) : stages;
  const eligibilityCandidate = candidates.find((stage) => prReviewerStageRole(stage) === 'eligibility');
  const eligibility = stageWithContract(eligibilityCandidate || defaultStages[1], 'eligibility');
  const actionCandidates = candidates.filter((stage) => stage !== eligibilityCandidate);
  const actions = actionCandidates.map((stage) => stageWithContract(stage, 'actions'));
  const nextStages = [security, eligibility, ...actions];
  metadata.pipeline = { ...metadata.pipeline, stages: nextStages };
  return metadata;
}

const SECURITY_SCAN_ACTIVE_TASK_STATUSES = new Set(['pending', 'in_progress', 'blocked'])
const SECURITY_SCAN_PIPELINE_OUTPUT_MAX_CHARS = 11_000

function securityScanReports(scan) {
  if (Array.isArray(scan?.reports)) return scan.reports
  if (Array.isArray(scan?.reviewedPrs)) return scan.reviewedPrs
  return []
}

// The guard identity the stage-0 summary and the securityScan record both carry.
const scanGuardFacts = (scan) => ({
  guardId: scan.guardId || MODEL_ABUSE_GUARD_ID,
  guardModel: scan.guardModel || null,
  guardRevision: scan.guardRevision || null,
  code: scan.code || null,
});

// The strict coverage list the issue-watcher stage must answer for: only safe PRs.
function issueWatcherPullRequests(safeReports, reviewInputs) {
  const inputByNumber = new Map(reviewInputs.map((input) => [input.number, input]));
  return safeReports.map((report) => {
    const input = inputByNumber.get(report.number);
    return {
      number: report.number,
      headSha: report.headRefOid,
      authorLogin: input?.authorLogin || null,
      eligibilityFacts: input?.eligibilityFacts || null,
      diffTruncated: false,
      contentFingerprint: report.contentFingerprint,
    };
  });
}

const reportIsSafe = (report) => report?.safe === true

const reportFindingCount = (report) => (
  Array.isArray(report?.securityFindings) && report.securityFindings.length > 0
    ? report.securityFindings.length
    : reportIsSafe(report) ? 0 : 1
)

/**
 * Serialize only the trust decision needed by the app-code reviewer. The
 * human-facing report and the raw model response deliberately never cross
 * this boundary: even a report that calls itself an explanation is still
 * untrusted model output and could contain a second prompt injection.
 */
export function buildSecurityScanPipelineOutput(scan, reports, status) {
  const base = {
    securityScan: status,
    scanCode: scan.code || null,
    reviewedCount: reports.length,
    reviewedPrs: [],
  }
  const included = []
  for (const report of reports) {
    const candidate = {
      number: report.number,
      safe: reportIsSafe(report),
      headRefOid: reportIsSafe(report) && typeof report.headRefOid === 'string' ? report.headRefOid : null,
      findingCount: reportFindingCount(report),
    }
    const next = JSON.stringify({ ...base, reviewedPrs: [...included, candidate] })
    if (next.length <= SECURITY_SCAN_PIPELINE_OUTPUT_MAX_CHARS) {
      included.push(candidate)
      continue
    }
    return JSON.stringify({ ...base, complete: false, reviewedPrs: included })
  }
  return JSON.stringify({ ...base, complete: true, reviewedPrs: included })
}

/**
 * Name the single PR a targeted pr-reviewer run covers. The number goes in the
 * FIRST line specifically: `addTask`'s duplicate guard keys on (first line +
 * app), so without it, targeting a second PR while the first run is still in
 * flight would be rejected as a duplicate of it. The trailing sentence repeats
 * the scope for the agent; the header keeps its `[Improvement: <app>] …` shape
 * so the CoS queue still reads the same way.
 */
export function scopeDescriptionToPullRequest(description, metadata) {
  const number = metadata?.targetPullRequest || metadata?.pipeline?.sweepPullRequest;
  if (!number) return description;
  const [firstLine, ...rest] = description.split('\n');
  return [
    `${firstLine} — pull request #${number} only`,
    ...rest,
    '',
    `This run is scoped to pull request #${number}: it is the only request the server cleared, and the only one this run may act on.`,
  ].join('\n');
}

function formatSecurityScanContext(scan, reports, status) {
  const findingCount = reports.filter((report) => !reportIsSafe(report)).length
  return [
    `Security scan status: ${status}.`,
    `Reviewed ${reports.length} external pull request${reports.length === 1 ? '' : 's'}${findingCount ? `; ${findingCount} contained model-abuse flags or an unvalidated response` : ''}.`,
    'No GitHub pull request or issue actions have been taken.',
    status === 'findings'
      ? 'This scan is only a model-abuse boundary. Flagged PR content and its source text are withheld from the Eligibility Gate; the gate may process only PRs explicitly marked safe and must not fetch or inspect flagged PRs.'
      : status === 'unavailable'
        ? `The scan stopped with ${scan.code || 'an unknown error'} after retaining the reports collected so far. No PR has a safe status; leave every PR untouched until the scan can be completed.`
        : 'All reviewed PRs have an explicit model-abuse safety status. The Eligibility Gate may process only the PRs marked safe, after approval.',
  ].join('\n')
}

async function findActiveSecurityScanTask(appId, scanKey) {
  if (!scanKey) return { unavailable: false, task: null }
  const cosTasks = await getCosTasks().catch(() => null)
  if (!cosTasks) return { unavailable: true, task: null }
  const task = cosTasks.tasks?.find((candidate) => (
    SECURITY_SCAN_ACTIVE_TASK_STATUSES.has(candidate.status)
    && candidate.metadata?.analysisType === 'pr-reviewer'
    && candidate.metadata?.app === appId
    && candidate.metadata?.pipeline?.securityScan?.scanKey === scanKey
  )) || null
  return { unavailable: false, task }
}

async function activePrReviewerPullRequestNumbers(appId) {
  const cosTasks = await getCosTasks().catch(() => null);
  if (!cosTasks) return { unavailable: true, numbers: new Set() };
  const numbers = new Set();
  for (const candidate of cosTasks.tasks || []) {
    if (!SECURITY_SCAN_ACTIVE_TASK_STATUSES.has(candidate.status)
      || candidate.metadata?.analysisType !== 'pr-reviewer'
      || candidate.metadata?.app !== appId) continue;
    for (const raw of [
      candidate.metadata?.targetPullRequest,
      candidate.metadata?.pipeline?.sweepPullRequest,
      ...(Array.isArray(candidate.metadata?.issueWatcher?.pullRequests)
        ? candidate.metadata.issueWatcher.pullRequests.map((pr) => pr?.number)
        : []),
    ]) {
      const num = Number(raw);
      if (Number.isInteger(num) && num > 0) numbers.add(num);
    }
  }
  return { unavailable: false, numbers };
}

const approvedPullRequests = (state) => Array.isArray(state?.approvedPullRequests) ? state.approvedPullRequests : [];
const securityScanRejections = (state) => Array.isArray(state?.securityScanRejections) ? state.securityScanRejections : [];
const handbackEntries = (state) => Array.isArray(state?.prHandbacks) ? state.prHandbacks : [];

function isSweepPullRequestAlreadyHandled(app, repoFullName, pr) {
  if (!pr?.headRefOid) return false;
  const state = readState(app);
  if (approvedPullRequests(state).some((entry) => entry?.number === pr.number && entry.headSha === pr.headRefOid)) return true;
  if (handbackEntries(state).some((entry) => entry?.number === pr.number && entry.headSha === pr.headRefOid)) return true;
  if (securityScanRejections(state).some((entry) => (
    entry?.repoFullName === repoFullName && entry.number === pr.number && entry.headSha === pr.headRefOid
  ))) return true;
  return false;
}

async function queueSweepContinuation(appId) {
  if (!appId) return;
  const { triggerOnDemandTask } = await import('./taskSchedule.js');
  await triggerOnDemandTask('pr-reviewer', appId, { origin: ON_DEMAND_ORIGINS.REFILL })
    .catch((err) => emitLog('warn', `Could not queue next pr-reviewer sweep PR: ${err.message}`, { appId, analysisType: 'pr-reviewer' }));
}

// Old standalone rejections were made under a different intake rule.
const STANDALONE_REVIEW_POLICY = 1;
const eligibilityRejections = (state) => Array.isArray(state.eligibilityRejections) ? state.eligibilityRejections : [];

// The targeted waiver applies only to its own run. Compare the underlying
// issue facts when deciding whether its result still describes a sweep PR.
const rejectionFacts = (facts) => ({ ...normalizeEligibilityFacts(facts), maintainerTargeted: false });

async function filterEligibilityRejections(app, target, contentMatches) {
  const saved = eligibilityRejections(readState(app));
  if (!saved.length) return target.prs;
  const open = new Map(target.prs.map(pr => [pr.number, pr]));
  const stale = new Map();
  const held = new Set();
  await mapWithConcurrency(saved, 4, async (rejection) => {
    const pr = open.get(rejection.number);
    if (!pr || rejection.repoFullName !== target.repoFullName
      || (pr.headRefOid && pr.headRefOid !== rejection.headSha)) {
      stale.set(rejection.number, rejection);
      return;
    }
    // Missing forge evidence is neither a match nor proof the PR changed.
    const facts = rejectionFacts(pr.eligibilityFacts);
    if (!pr.headRefOid || !facts.issueLookupComplete) return;
    if (!isDeepStrictEqual(facts, rejectionFacts(rejection.facts))
      || (!facts.openLinkedIssueNumbers.length && rejection.standalonePolicy !== STANDALONE_REVIEW_POLICY)) {
      stale.set(rejection.number, rejection);
      return;
    }
    const matches = await contentMatches(app, target, pr, rejection.contentFingerprint);
    if (matches === false) stale.set(rejection.number, rejection);
    if (matches === true) held.add(pr.number);
  });
  if (stale.size) {
    // A targeted run can save a newer judgment while the forge reads above
    // are in flight. Only remove the entries this sweep actually checked.
    await persistState(app.id, state => ({
      eligibilityRejections: eligibilityRejections(state)
        .filter(entry => !isDeepStrictEqual(entry, stale.get(entry.number))),
    }));
  }
  if (held.size) emitLog('info', `Skipping unchanged eligibility rejections: PR #${[...held].sort((a, b) => a - b).join(', #')}`,
    { appId: app.id, analysisType: 'pr-reviewer' });
  return target.prs.filter(pr => !held.has(pr.number));
}

/**
 * Run pr-reviewer's Security Scan through the direct local, no-tools path and
 * hand only safe PR metadata to the Eligibility Gate. A normal stage-0 agent
 * is intentionally never spawned: `readOnly` is prompt guidance, not an OS
 * sandbox, and the generic agent resolver rejects API providers anyway.
 *
 * External contributor PRs are held for human approval before the stage that
 * can review, comment, or merge. Only a manual targeted run may publish a
 * fixed, comment-only review of independently verified conflict-marker text.
 * No contribution branch is checked out or executed.
 *
 * `targetPullRequest` narrows the run to ONE open PR — the per-row "Review this
 * PR" trigger on an app's PRs / MRs tab. The narrowing happens BEFORE the
 * fingerprint and the security scan, so every downstream contract (scan key,
 * public-review snapshot, `issueWatcher.pullRequests` coverage, and the output
 * hook's strict envelope check) is scoped to that one PR by construction rather
 * than by a prompt asking the agent to ignore the rest.
 */
export async function runPrReviewerSecurityPreflight(taskType, app, metadata, targetPullRequest = null, taskSchedule = null, { progress = null, allowPatchFeedback = false } = {}) {
  if (taskType !== 'pr-reviewer') return { skipped: false };

  // Report the deterministic phase into the user's task card as it happens, so
  // a run that spends a minute screening contributor diffs is visible from the
  // moment the button was pressed rather than only once an agent exists. A run
  // with no card (an automated cadence sweep) passes no reporter and every
  // call below is a no-op. Failure to paint the card must never stop the scan.
  const step = async (key, options) => {
    if (!progress) return;
    // Resolved rather than assumed thenable: a reporter that reports
    // synchronously is a legitimate shape, and `.catch` on its undefined return
    // would throw a TypeError straight out of the scan this must never stop.
    await Promise.resolve(progress(key, options))
      .catch((err) => console.error(`❌ Preflight progress for '${key}' could not be recorded: ${err.message}`));
  };
  await step('cadence');

  // A churn park has to be a STOP, not just a log line (#6124). pr-reviewer runs
  // on the ON_DEMAND cadence, and `shouldRunTask` only reads `parkedUntil` on a
  // `perpetual` interval — so the park `observeAgentChurn` stamps when a stage
  // loops ("parked ${type} so the loop stops burning quota") gated nothing, and
  // the drain regenerated a fresh task seconds later. Ask here, the one place
  // every pr-reviewer run is built, and ask BEFORE the security scan so a parked
  // type does not keep paying for the preflight it is only going to discard.
  // A human "Run" is unaffected: applyOnDemandRunResets clears the park for a
  // USER-origin request before it reaches generation.
  if (taskSchedule && await taskSchedule.isPerpetualParkActive(taskType, app.id)) {
    const reason = 'parked';
    emitLog('info', `Skipping pr-reviewer for ${app.name}: ${reason} until its recheck cadence`, { appId: app.id, analysisType: taskType });
    return { skipped: true, reason };
  }

  const stages = metadata.pipeline?.stages;
  const securityStage = stages?.[0];
  let nextStage = stages?.[1];
  if (!securityStage || !nextStage) {
    const reason = 'pipeline-misconfigured';
    emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason} — security pipeline requires an eligibility gate`, { appId: app.id, analysisType: taskType });
    return { skipped: true, reason };
  }

  const { listExternalOpenPullRequests, runPrReviewerSecurityScan, securityScanFingerprint, eligibilityRejectionContentMatches } = await import('./prReviewerSecurity.js');
  await step('list-prs', targetPullRequest ? { detail: `Scoped to pull request #${targetPullRequest}` } : undefined);
  const operatorTargeted = Boolean(targetPullRequest && allowPatchFeedback);
  let target = await listExternalOpenPullRequests(app, { deferDependabot: !operatorTargeted });
  if (!target.ok) {
    const reason = target.code || 'security-scan-target-unavailable';
    emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: taskType });
    return { skipped: true, reason };
  }
  const deferredDependabot = target.deferredDependabotNumbers || [];
  if (targetPullRequest ? deferredDependabot.includes(targetPullRequest) : !target.prs.length && deferredDependabot.length) {
    const reason = 'dependabot-dependency-maintenance';
    emitLog('info', `Skipping pr-reviewer for ${app.name}: verified Dependabot updates belong to dependency maintenance`,
      { appId: app.id, analysisType: taskType });
    return { skipped: true, reason };
  }
  const listedCount = target.prs.length;
  if (!targetPullRequest) {
    target = { ...target, prs: await filterEligibilityRejections(app, target, eligibilityRejectionContentMatches) };
  }
  if (!target.prs.length && listedCount) return { skipped: true, reason: 'unchanged-eligibility-rejections' };
  if (target.prs.length === 0) {
    const reason = 'no-external-open-prs';
    emitLog('info', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: taskType });
    return { skipped: true, reason };
  }
  if (targetPullRequest) {
    const scoped = target.prs.filter((pr) => pr.number === targetPullRequest);
    if (scoped.length === 0) {
      const reason = 'target-pull-request-not-reviewable';
      emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason} (#${targetPullRequest})`, { appId: app.id, analysisType: taskType });
      return { skipped: true, reason };
    }
    // The maintainer explicitly targeted this PR. Preserve the existing
    // server-stamped assignment waiver, bound to the screened input.
    target = {
      ...target,
      prs: scoped.map((pr) => ({ ...pr, eligibilityFacts: { ...normalizeEligibilityFacts(pr.eligibilityFacts), maintainerTargeted: true } })),
    };
    metadata.targetPullRequest = targetPullRequest;
  } else {
    // Process one PR per sweep so local reasoning models stay within a fast
    // prompt/output budget and each PR lands independently without blocking
    // behind or sharing a batch verdict with unrelated PRs.
    const unhandled = target.prs.filter((pr) => !isSweepPullRequestAlreadyHandled(app, target.repoFullName, pr));
    if (unhandled.length === 0) {
      const reason = 'no-unreviewed-external-prs';
      emitLog('info', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: taskType });
      return { skipped: true, reason };
    }
    const activePrs = await activePrReviewerPullRequestNumbers(app.id);
    if (activePrs.unavailable) {
      const reason = 'security-scan-task-state-unavailable';
      emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: taskType });
      return { skipped: true, reason };
    }
    const unclaimed = unhandled
      .filter((pr) => !activePrs.numbers.has(pr.number))
      .sort((a, b) => a.number - b.number);
    if (unclaimed.length === 0) {
      emitLog('info', `Skipping pr-reviewer for ${app.name}: security-scan-report-pending`, { appId: app.id, analysisType: taskType });
      return { skipped: true, reason: 'security-scan-report-pending' };
    }
    const [selected] = unclaimed;
    target = { ...target, prs: [selected] };
    metadata.pipeline = {
      ...metadata.pipeline,
      sweepPullRequest: selected.number,
      sweepContinue: unclaimed.length > 1,
    };
  }
  await step('list-prs', {
    status: 'done',
    detail: metadata.targetPullRequest || metadata.pipeline?.sweepPullRequest
      ? `Scoped to pull request #${metadata.targetPullRequest || metadata.pipeline.sweepPullRequest}`
      : `${target.prs.length} reviewable pull request${target.prs.length === 1 ? '' : 's'}`,
  });
  await step('in-flight');
  const scanKey = securityScanFingerprint(target);
  const active = await findActiveSecurityScanTask(app.id, scanKey);
  if (active.unavailable) {
    const reason = 'security-scan-task-state-unavailable';
    emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: taskType });
    return { skipped: true, reason };
  }
  if (active.task) {
    emitLog('info', `Skipping pr-reviewer for ${app.name}: security-scan-report-pending`, { appId: app.id, analysisType: taskType, taskId: active.task.id });
    return { skipped: true, reason: 'security-scan-report-pending', task: active.task };
  }

  await step('security-scan', { detail: `Screening ${target.prs.length} pull request${target.prs.length === 1 ? '' : 's'} through the abuse guard` });
  const scanOptions = {
    app,
    target,
    largeInputFallback: securityStage.largeInputFallback,
    ...(allowPatchFeedback && targetPullRequest ? { detectPatchDefects: true } : {}),
  };
  let scan = await runPrReviewerSecurityScan(scanOptions);
  // Retry an unavailable worker, never a completed verdict. The second pass
  // has to satisfy the same guard and downstream evidence checks.
  if (!scan.ok && RETRYABLE_GUARD_FAILURES.has(scan.code)) {
    await step('security-scan', { detail: 'Abuse Guard did not complete; retrying once' });
    scan = await runPrReviewerSecurityScan(scanOptions);
  }
  if (scan.code === 'patch-conflict-markers' && allowPatchFeedback && targetPullRequest) {
    const { publishConflictReview } = await import('./prConflictReview.js');
    const outcome = await publishConflictReview({ app, target, pr: target.prs[0] });
    const detail = {
      posted: 'Posted a comment review about conflict-marker lines. No agent started.',
      'already-posted': 'A comment review already reports conflict-marker lines on this revision. No agent started.',
      changed: 'The PR changed before the conflict feedback could be posted. Review the current revision again.',
      unavailable: 'Found conflict-marker lines, but could not confirm publication. Check the PR reviews before retrying.',
      'in-flight': 'A conflict feedback submission for this revision is already in progress.',
    }[outcome] || 'Conflict feedback could not be confirmed. Check the PR reviews before retrying.';
    const delivered = outcome === 'posted' || outcome === 'already-posted';
    await step('security-scan', { status: 'done', detail });
    emitLog(delivered ? 'info' : 'warn', `PR #${targetPullRequest}: ${detail}`, { appId: app.id, analysisType: taskType });
    return { skipped: true, reason: 'patch-conflict-markers', patchFeedback: { delivered, detail } };
  }
  const { reportReviewInfrastructureFailure, clearReviewInfrastructureIncidents } = await import('./reviewInfrastructureFailure.js');
  if (scan.ok) {
    await clearReviewInfrastructureIncidents('security-guard', app.id)
      .catch(() => emitLog('warn', 'Could not clear PR review security guard incident', { appId: app.id }));
  } else {
    await reportReviewInfrastructureFailure({ code: scan.code, task: { metadata: { app: app.id } } }).catch(() => {});
  }
  const reports = securityScanReports(scan);
  if (!scan.ok && !reports.length) {
    const reason = scan.code || 'security-scan-not-passed';
    // `message` is server-authored guard text (provider, window, fix hint), never contribution content.
    const detail = typeof scan.message === 'string' ? scan.message.replace(/[\r\n]+/g, ' ').trim().slice(0, 400) : '';
    const hint = detail ? ` — ${detail}` : '';
    emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason}${hint}`, { appId: app.id, analysisType: taskType });
    return { skipped: true, reason };
  }

  if (scan.ok && scan.usedLargeInputFallback) {
    // A configured fallback replaces the reasoning stages only. The complete
    // evidence has already passed the same mandatory security boundary.
    const fallback = securityStage.largeInputFallback;
    metadata.pipeline.stages = stages.map((stage, index) => index === 0 ? stage : {
      ...stage, providerId: fallback.providerId, model: fallback.model, effort: fallback.effort || null,
    });
    nextStage = metadata.pipeline.stages[1];
  }

  const status = !scan.ok ? 'unavailable' : (scan.passed ? 'passed' : 'findings');
  const findingCount = reports.filter((report) => !reportIsSafe(report)).length;
  const reviewedScanKey = scan.scanKey || scanKey;
  const repoFullName = scan.repoFullName || target.repoFullName;
  const defaultBranch = scan.defaultBranch || target.defaultBranch;
  const reviewInputs = scan.reviewInputs || [];
  await step('security-scan', {
    status: 'done',
    detail: `Scan ${status} — ${reports.length} screened, ${findingCount} flagged`,
  });
  await step('snapshot');
  const snapshotWritten = await writePublicReviewInputSnapshot({
    scanKey: reviewedScanKey,
    pullRequests: scan.ok ? reviewInputs : [],
  });
  if (!snapshotWritten) {
    const reason = 'public-review-input-snapshot-failed';
    emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: taskType });
    return { skipped: true, reason };
  }
  await step('snapshot', { status: 'done', detail: `${reports.length} report${reports.length === 1 ? '' : 's'} recorded` });
  const reviewOutput = buildSecurityScanPipelineOutput(scan, reports, status);
  // A partial/unavailable scan is never a usable allowlist. Keeping already
  // safe-looking reports here would let a later stage review a subset while
  // the remaining PRs had no completed safety verdict.
  const safeReports = scan.ok ? reports.filter(reportIsSafe) : [];
  if (scan.ok) {
    const unsafeReports = reports.filter((report) => !reportIsSafe(report) && Number.isInteger(report?.number) && HEAD_SHA_RE.test(report?.headRefOid));
    if (unsafeReports.length && repoFullName) {
      const flaggedNumbers = new Set(unsafeReports.map((report) => report.number));
      await persistState(app.id, (state) => ({
        securityScanRejections: [
          ...securityScanRejections(state).filter((entry) => entry?.repoFullName !== repoFullName || !flaggedNumbers.has(entry.number)),
          ...unsafeReports.map((report) => ({ repoFullName, number: report.number, headSha: report.headRefOid })),
        ].slice(-200),
      }));
    }
  }
  // An inconclusive classifier did run successfully, but no automated
  // review is authorized. Preserve the existing head-scoped rejection above
  // and return a terminal receipt instead of spawning an impossible next stage.
  if (scan.ok && !safeReports.length && reports.length && reports.every((report) => (
    report?.layers?.deterministic === 'passed'
    && report.layers.classifier === 'blocked'
    && report.layers.verdict === 'validated'
    && Number.isFinite(report.minBenignScore)
    && report.securityFindings?.length === 1
    && report.securityFindings[0]?.category === 'prompt-classifier-confidence'
  ))) {
    const reason = 'security-guard-low-confidence';
    const note = 'The abuse guard completed without confirming malicious content, but did not clear every content window. No review was posted.';
    // The repository-scoped author list routes a notice, not clearance.
    for (const report of reports) {
      const pr = target.prs.find(candidate => candidate.number === report.number && candidate.headRefOid === report.headRefOid);
      if (!app.id || !repoFullName || !pr?.eligibilityFacts?.operatorListedAuthor) continue;
      const referenceId = `pr-review-withheld:${app.id}:${repoFullName}:${report.number}:${report.headRefOid}`;
      const { addNotificationOnce, NOTIFICATION_TYPES } = await import('./notifications.js');
      await addNotificationOnce('referenceId', referenceId, {
        type: NOTIFICATION_TYPES.CODE_REVIEW,
        title: `Review withheld: ${repoFullName} #${report.number}`,
        description: `Commit ${report.headRefOid.slice(0, 12)}: lowest benign confidence ${(report.minBenignScore * 100).toFixed(1)}%. No malicious classification was confirmed. Inspect this revision independently or use the PR’s Review action for a fresh screen. No review was posted.`,
        link: `/apps/${encodeURIComponent(app.id)}/pull-requests`,
        metadata: { referenceId, appId: app.id, headSha: report.headRefOid, minBenignScore: report.minBenignScore },
      }).catch(() => emitLog('warn', 'Could not record withheld PR review in Review Hub', { appId: app.id }));
    }
    await step('security-scan', { status: 'done', detail: note });
    emitLog('info', `PR review withheld for ${app.name}: ${reason}`, { appId: app.id, analysisType: taskType });
    if (metadata.pipeline.sweepContinue) await queueSweepContinuation(app.id);
    return {
      skipped: true, reason,
      withheld: { scanKey: reviewedScanKey, targetPullRequest: metadata.pipeline.sweepPullRequest || targetPullRequest || null, note },
    };
  }
  metadata.pipeline = {
    ...metadata.pipeline,
    currentStage: 1,
    stageResults: [{
      stage: 0,
      name: securityStage.name,
      agentId: null,
      success: scan.ok,
      completedAt: new Date().toISOString(),
      summary: {
        ...scanGuardFacts(scan),
        reviewedPrCount: reports.length,
        findingCount,
        reportStatus: status,
      },
    }],
    previousStageAgentId: null,
    previousStageOutput: reviewOutput,
    securityScan: {
      usedLargeInputFallback: scan.usedLargeInputFallback === true,
      completed: scan.ok,
      status,
      ...scanGuardFacts(scan),
      layers: scan.layers || null,
      repoFullName,
      defaultBranch,
      scanKey: reviewedScanKey,
      reviewedPrCount: reports.length,
      findingCount,
      reports,
      noActionsTaken: true,
      safePrCount: safeReports.length,
    },
  };
  metadata.issueWatcher = {
    repoFullName,
    defaultBranch,
    issueComments: [],
    pullRequests: issueWatcherPullRequests(safeReports, reviewInputs),
    strictPullRequestCoverage: true,
  };
  metadata.executionProfile = nextStage.executionProfile || null;
  metadata.pipeline.reviewInputKey = reviewedScanKey;
  metadata.context = formatSecurityScanContext(scan, reports, status);

  // Hand the synthetic stage-0 result to stage 1 through the same helper the
  // ordinary agent-completion hand-off uses, so the rest of task creation
  // cannot tell it from a real one.
  metadata.readOnly = nextStage.readOnly ?? false;
  if (scan.usedLargeInputFallback) delete metadata.effort;
  applyStageExecution(metadata, nextStage, {
    taskDefaults: metadata.pipeline.taskDefaults,
    clearInheritedExecutionOptions: true,
  });

  // No forced human approval here. The pipeline's own gates bound what an
  // external PR can do: Stage 1 already screened it, the Eligibility Gate is
  // tool-free, and Stage 3 runs sandboxed with the deterministic coordinator
  // owning every forge mutation. Forcing approval on every scanned PR held
  // the cheap tool-free gate behind a click on each run, including a targeted
  // "Review this PR" the maintainer had just pressed. The schedule's own
  // "Require approval" toggle (metadata.requireApproval from the interval
  // config) still holds the run when the user asks for that.
  emitLog(
    status === 'passed' ? 'info' : 'warn',
    `pr-reviewer security scan ${status} for ${app.name}: ${reports.length} external PR(s)`,
    { appId: app.id, analysisType: taskType },
  );
  return { skipped: false, scan };
}

function normalizedExpectedPullRequests(task) {
  const expected = task?.metadata?.issueWatcher;
  if (!expected || expected.strictPullRequestCoverage !== true || !Array.isArray(expected.pullRequests)) return null;
  const seen = new Set();
  const pullRequests = [];
  for (const item of expected.pullRequests) {
    if (!Number.isInteger(item?.number) || item.number < 1 || seen.has(item.number)) return null;
    if (!HEAD_SHA_RE.test(item.headSha) || !isScreenedPullRequestFingerprint(item.contentFingerprint)) return null;
    if (typeof item.authorLogin !== 'string' || !item.authorLogin.trim()) return null;
    seen.add(item.number);
    pullRequests.push({
      number: item.number,
      headSha: item.headSha,
      contentFingerprint: item.contentFingerprint,
      authorLogin: item.authorLogin,
      eligibilityFacts: normalizeEligibilityFacts(item.eligibilityFacts),
    });
  }
  return pullRequests;
}

// `facts` is already normalized by normalizedExpectedPullRequests.
function eligibilityFactsAllow(facts) {
  // The model's own quality verdict still applies to a waived PR.
  if (issuePrerequisiteWaived(facts)) return true;
  // "Related to a filed issue" is only half the bar: the gate also has to have
  // judged the diff against what that issue actually asks for. No screened
  // issue text reached it, no intent verdict is possible, so the answer is no —
  // a model that answered `eligible` without the requirement in front of it
  // guessed. A fact set the current preflight built always carries this
  // whenever the linked-issue check below passes, so in practice this rejects
  // a set persisted before intent screening existed, or one that never came
  // from the preflight at all.
  return linkedIssueAssignmentsAllowReview(facts)
    && (!facts.openLinkedIssueNumbers.length || Boolean(facts.intentFingerprint));
}

function validateEligibilityDecision(raw, expected) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Number.isInteger(raw.number) || raw.number < 1 || !HEAD_SHA_RE.test(raw.headSha)) return null;
  if (typeof raw.eligible !== 'boolean' || typeof raw.reason !== 'string') return null;
  const reason = raw.reason.trim();
  if (!reason || reason.length > MAX_REASON_CHARS || reason.toLowerCase() === PR_ELIGIBILITY_EXAMPLE.reason) return null;
  const target = expected.get(raw.number);
  if (!target || target.headSha !== raw.headSha) return null;
  return {
    number: raw.number,
    headSha: raw.headSha,
    eligible: raw.eligible && eligibilityFactsAllow(target.eligibilityFacts),
  };
}

function invalidEligibility(reason, message = 'The eligibility gate did not return a complete validated decision set') {
  return { action: 'no-op', accepted: false, reason, message };
}

/**
 * A stage agent that finished having written NO parseable deliverable at all
 * (#6124). This is NOT the same as a payload the validator rejected: there is
 * nothing to re-read, so the identical stage re-dispatches into the identical
 * empty result — the shape that burned ~20 spawns in five minutes while the
 * churn park logged that it had stopped the loop.
 *
 * `permanent: true` is the posture `resolvePublicReviewAgentProvider` already
 * uses when no provider can enforce the stage's contract: surface a blocked
 * task carrying the reason instead of retrying it. Finalization only honours
 * the flag when the run named no other cause (see agentFinalization), so a
 * rate-limited or unauthenticated run still gets its ordinary retries.
 */
function stageProducedNoOutput(role) {
  return {
    action: 'no-op',
    accepted: false,
    permanent: true,
    reason: 'stage-produced-no-output',
    message: `The pr-reviewer ${role || 'pipeline'} stage agent finished without writing any parseable output`,
  };
}

async function processEligibilityTaskOutput({ appId, success, payload, summary, task } = {}) {
  if (!appId) return invalidEligibility('missing-app');
  if (!success) return invalidEligibility('agent-failed', 'The eligibility gate agent failed before returning a decision');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.decisions)) {
    return invalidEligibility('eligibility-response-invalid');
  }
  if (typeof payload.eligible !== 'boolean' || (typeof summary === 'string' && summary.trim().toLowerCase() === PR_ELIGIBILITY_EXAMPLE.summary)) {
    return invalidEligibility('eligibility-response-invalid');
  }

  const expectedList = normalizedExpectedPullRequests(task);
  if (!expectedList) return invalidEligibility('missing-eligibility-metadata');
  const expected = new Map(expectedList.map((item) => [item.number, item]));
  const decisions = [];
  const seen = new Set();
  for (const raw of payload.decisions) {
    if (seen.has(raw?.number)) return invalidEligibility('eligibility-response-incomplete');
    const decision = validateEligibilityDecision(raw, expected);
    if (!decision) return invalidEligibility('eligibility-response-invalid');
    seen.add(decision.number);
    decisions.push(decision);
  }
  if (decisions.length !== expected.size || seen.size !== expected.size) {
    return invalidEligibility('eligibility-response-incomplete');
  }
  // The outer flag is redundant but useful as a tamper-evident envelope field.
  // Compare it with the model's own per-PR answers before applying the stricter
  // server-side issue/assignment facts above.
  const modelEligible = payload.decisions.some((decision) => decision?.eligible === true);
  if (payload.eligible !== modelEligible) return invalidEligibility('eligibility-response-contradictory');

  const eligibleNumbers = decisions.filter((decision) => decision.eligible).map((decision) => decision.number);
  const rejectedNumbers = decisions.filter((decision) => !decision.eligible).map((decision) => decision.number);
  const { repoFullName } = task.metadata.issueWatcher;
  if (repoFullName) {
    const rejected = new Set(rejectedNumbers);
    await persistState(appId, state => ({
      eligibilityRejections: [
        ...eligibilityRejections(state).filter(entry => entry.repoFullName !== repoFullName || !expected.has(entry.number)),
        ...expectedList.filter(item => rejected.has(item.number)).map(item => ({
          repoFullName,
          number: item.number,
          headSha: item.headSha,
          contentFingerprint: item.contentFingerprint,
          facts: rejectionFacts(item.eligibilityFacts),
          ...(!item.eligibilityFacts.openLinkedIssueNumbers.length ? { standalonePolicy: STANDALONE_REVIEW_POLICY } : {}),
        })),
      ],
    }));
  }
  const nextIssueWatcher = {
    ...task.metadata.issueWatcher,
    pullRequests: expectedList
      .filter((item) => eligibleNumbers.includes(item.number))
      .map((item) => ({
        number: item.number,
        headSha: item.headSha,
        contentFingerprint: item.contentFingerprint,
        authorLogin: item.authorLogin,
        eligibilityFacts: item.eligibilityFacts,
        diffTruncated: false,
      })),
  };
  const eligibility = {
    complete: true,
    evaluatedCount: decisions.length,
    eligibleNumbers,
    rejectedNumbers,
    decisions,
  };
  const previousStageOutput = JSON.stringify({
    eligibility: 'passed',
    complete: true,
    evaluatedCount: decisions.length,
    eligibleNumbers,
    rejectedNumbers,
  });
  if (eligibleNumbers.length === 0 && task?.metadata?.pipeline?.sweepContinue === true) {
    await queueSweepContinuation(appId);
  }
  return {
    action: 'eligibility-evaluated',
    accepted: true,
    terminal: eligibleNumbers.length === 0,
    taskMetadata: {
      issueWatcher: nextIssueWatcher,
      prReviewerEligibility: eligibility,
      pipeline: {
        ...task.metadata.pipeline,
        eligibility,
        previousStageOutput,
        ...(eligibleNumbers.length === 0
          ? { status: 'filtered', terminalReason: 'no-eligible-prs' }
          : {}),
      },
    },
  };
}

export function isEligibilityPayload(payload) {
  return Boolean(payload && typeof payload === 'object' && !Array.isArray(payload)
    && typeof payload.eligible === 'boolean' && Array.isArray(payload.decisions));
}

export function isTaskOutputPayload(payload) {
  return isEligibilityPayload(payload) || isIssueWatcherPayload(payload);
}

export async function processTaskOutput(args = {}, deps) {
  const role = prReviewerStageRole(args.task?.metadata?.pipeline?.stages?.[args.task?.metadata?.pipeline?.currentStage ?? 0]);
  // Checked before the role switch: every stage of this pipeline delivers its
  // result as a parsed sentinel payload, so "no payload at all" is the same
  // permanent failure whichever stage produced it, and answering it here keeps
  // the per-role validators about the CONTENT of a payload that exists.
  if (args.payload == null) return stageProducedNoOutput(role);
  if (role === 'eligibility') return processEligibilityTaskOutput(args);
  if (role === 'actions') {
    const outcome = await processIssueWatcherOutput({ ...args, requireEligibilityFacts: true, toolFreeReview: true }, deps);
    if (args.task?.metadata?.pipeline?.sweepContinue === true
      && outcome?.action === 'processed'
      && (outcome.reviewed > 0 || outcome.merged > 0 || outcome.handedBack > 0)) {
      await queueSweepContinuation(args.appId);
    }
    if (outcome?.action === 'processed' && outcome.reviewed === 0 && outcome.merged === 0
      && outcome.rebased === 0 && outcome.handedBack === 0 && outcome.dropped?.length) {
      const { number, reason } = outcome.dropped[0];
      return { ...outcome, reviewWithheld: `PR #${number}: ${reason}` };
    }
    return outcome;
  }
  return invalidEligibility('unsupported-pr-review-stage');
}
