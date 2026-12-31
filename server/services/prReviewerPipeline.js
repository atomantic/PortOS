/**
 * Server-side contract for the pr-reviewer pipeline.
 *
 * Three stages, two of them owned here in full. Security Scan (stage 0) is a
 * server-side preflight, not an agent: `runPrReviewerSecurityPreflight` lists
 * the external open PRs, runs the model-abuse scan through the direct no-tools
 * path, and writes a synthetic stage-0 result into the task metadata so the
 * rest of task creation cannot tell it from a real agent hand-off. The
 * Eligibility Gate is a reasoning-only, tool-free stage whose only durable
 * result is a boolean allowlist. The Actions stage reuses the reviewer output processor's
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

import { sameGithubPullRequestUrl } from '../lib/gitForge.js';
import { repairResolutionFor } from './prRepairResolutionState.js';
import { isDeepStrictEqual } from 'node:util';
import { MODEL_ABUSE_GUARD_ID, issuePrerequisiteWaived, linkedIssueAssignmentsAllowReview, normalizeEligibilityFacts } from '../lib/modelAbuseGuard.js';
import { isScreenedPullRequestFingerprint } from '../lib/prReviewContent.js';
import { PUBLIC_REVIEW_GATE_EXECUTION_PROFILE } from '../lib/agent/agentExecutionProfiles.js';
import { PR_ELIGIBILITY_EXAMPLE } from '../lib/prReviewReport.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { createPrReviewerDefaultStages } from './taskScheduleRegistry.js';
import { getCosTasks } from './cos/cosTaskStore.js';
import { emitLog } from './cos/cosEvents.js';
import {
  isTaskOutputPayload as isReviewPayload,
  processTaskOutput as processReviewOutput,
} from './prReviewer/processOutput.js';
import { recoverModelAbuseGuard } from './modelAbuseGuard.js';
import { persistState, readState } from './prReviewer/state.js';
import { handlePreflightDisposition, HEAD_SHA_RE, notePassedPullRequest, queueSweepContinuation, securityScanRejections } from './prReviewer/scanDisposition.js';
export { buildSecurityScanPipelineOutput } from './prReviewer/scanDisposition.js';

const RETRYABLE_GUARD_FAILURES = new Set(['security-guard-timeout', 'security-guard-process-failed']);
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

/** The one-request targets this run may screen, in order. A run reviews the first one it can read. */
async function selectTargetPrs({ app, metadata, targetPullRequest, expectedHeadSha, expectedReviewTarget, allowPatchFeedback, step, security }) {
  const { listExternalOpenPullRequests, eligibilityRejectionContentMatches } = security;
  await step('list-prs', targetPullRequest ? { detail: `Scoped to pull request #${targetPullRequest}` } : undefined);
  const operatorTargeted = Boolean(targetPullRequest && allowPatchFeedback);
  let target = await listExternalOpenPullRequests(app, { deferDependabot: !operatorTargeted });
  if (!target.ok) {
    const reason = target.code || 'security-scan-target-unavailable';
    emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: 'pr-reviewer' });
    return { skipped: true, reason };
  }
  if (expectedReviewTarget) {
    const matching = target.prs.filter(pr => pr.number === targetPullRequest && sameGithubPullRequestUrl(pr.url, expectedReviewTarget.url)
      && pr.headRefOid === expectedReviewTarget.headSha);
    if (matching.length !== 1) return { skipped: true, reason: 'security-scan-target-repository-or-head-changed' };
    if (expectedReviewTarget.forkAuthority) {
      const { resolvePinnedForkOperationApp } = await import('./managedAppRepositories.js');
      if (!await resolvePinnedForkOperationApp(app, expectedReviewTarget.forkAuthority).catch(() => null)) {
        return { skipped: true, reason: 'security-scan-target-repository-or-head-changed' };
      }
    }
    metadata.expectedReviewTarget = expectedReviewTarget;
  }
  if (app.contributionMode === 'upstream') {
    const { pinAppForkOperation } = await import('./managedAppRepositories.js');
    const forkAuthority = expectedReviewTarget?.forkAuthority || await pinAppForkOperation(app).catch(() => null);
    if (forkAuthority?.contributionModeAtQueue !== 'origin' || forkAuthority.contributionTargetAtQueue?.originRepo?.toLowerCase() !== target.repoSpec?.toLowerCase()) {
      return { skipped: true, reason: 'security-scan-target-repository-or-head-changed' };
    }
    metadata.forkReviewAuthority = forkAuthority;
  }
  const deferredDependabot = target.deferredDependabotNumbers || [];
  if (targetPullRequest ? deferredDependabot.includes(targetPullRequest) : !target.prs.length && deferredDependabot.length) {
    const reason = 'dependabot-dependency-maintenance';
    emitLog('info', `Skipping pr-reviewer for ${app.name}: verified Dependabot updates belong to dependency maintenance`,
      { appId: app.id, analysisType: 'pr-reviewer' });
    return { skipped: true, reason };
  }
  const listedCount = target.prs.length;
  if (!targetPullRequest) {
    target = { ...target, prs: await filterEligibilityRejections(app, target, eligibilityRejectionContentMatches) };
  }
  if (!target.prs.length && listedCount) return { skipped: true, reason: 'unchanged-eligibility-rejections' };
  if (target.prs.length === 0) {
    const reason = 'no-external-open-prs';
    emitLog('info', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: 'pr-reviewer' });
    return { skipped: true, reason };
  }
  if (targetPullRequest) {
    const scoped = target.prs.filter((pr) => pr.number === targetPullRequest);
    if (scoped.length === 0) {
      const reason = 'target-pull-request-not-reviewable';
      emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason} (#${targetPullRequest})`, { appId: app.id, analysisType: 'pr-reviewer' });
      return { skipped: true, reason };
    }
    if (expectedHeadSha && (scoped.length !== 1 || scoped[0].headRefOid !== expectedHeadSha)) return { skipped: true, reason: 'security-scan-target-head-changed' };
    if (expectedHeadSha) {
      const repair = repairResolutionFor(app, targetPullRequest);
      if (!repair || repair.head !== expectedHeadSha || repair.repo?.toLowerCase() !== target.repoFullName?.toLowerCase() || repair.host !== target.hostname
        || !['review-pending', 'awaiting-review'].includes(repair.status)) return { skipped: true, reason: 'security-scan-repair-authorization-unavailable' };
      metadata.repairResolutionId = repair.id;
      metadata.repairExpectedHeadSha = expectedHeadSha;
    }
    // The maintainer explicitly targeted this PR. Preserve the existing
    // server-stamped assignment waiver, bound to the screened input.
    metadata.targetPullRequest = targetPullRequest;
    return { targets: [{
      ...target,
      prs: scoped.map((pr) => ({ ...pr, eligibilityFacts: { ...normalizeEligibilityFacts(pr.eligibilityFacts), maintainerTargeted: true } })),
    }] };
  }
  const unhandled = target.prs.filter((pr) => !isSweepPullRequestAlreadyHandled(app, target.repoFullName, pr));
  if (unhandled.length === 0) {
    const reason = 'no-unreviewed-external-prs';
    emitLog('info', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: 'pr-reviewer' });
    return { skipped: true, reason };
  }
  const activePrs = await activePrReviewerPullRequestNumbers(app.id);
  if (activePrs.unavailable) {
    const reason = 'security-scan-task-state-unavailable';
    emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: 'pr-reviewer' });
    return { skipped: true, reason };
  }
  const unclaimed = unhandled
    .filter((pr) => !activePrs.numbers.has(pr.number))
    .sort((a, b) => a.number - b.number);
  if (unclaimed.length === 0) {
    emitLog('info', `Skipping pr-reviewer for ${app.name}: security-scan-report-pending`, { appId: app.id, analysisType: 'pr-reviewer' });
    return { skipped: true, reason: 'security-scan-report-pending' };
  }
  return { targets: unclaimed.map((pr) => ({ ...target, prs: [pr] })) };
}

/**
 * Scope the run to one target, unless a task already carries its scan. A sweep
 * reviews one PR per run so local reasoning models stay within a fast
 * prompt/output budget and each PR lands independently, without sharing a batch
 * verdict with unrelated PRs. `passed` numbers the ones it already went past.
 */
async function scopeRunToTarget({ app, metadata, target, hasLater, passed, step, security }) {
  const [{ number }] = target.prs;
  if (!metadata.targetPullRequest) {
    metadata.pipeline = { ...metadata.pipeline, sweepPullRequest: number, sweepContinue: hasLater };
  }
  const passedNote = [['Could not read', passed.unreadable], ['Screening uncertain for', passed.uncertain]]
    .map(([label, numbers]) => (numbers.length ? `. ${label} #${numbers.join(', #')}` : ''))
    .join('');
  await step('list-prs', { status: 'done', detail: `Scoped to pull request #${number}${passedNote}` });
  await step('in-flight');
  const scanKey = security.securityScanFingerprint(target);
  const active = await findActiveSecurityScanTask(app.id, scanKey);
  if (active.unavailable) {
    const reason = 'security-scan-task-state-unavailable';
    emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason}`, { appId: app.id, analysisType: 'pr-reviewer' });
    return { skipped: true, reason };
  }
  if (active.task) {
    emitLog('info', `Skipping pr-reviewer for ${app.name}: security-scan-report-pending`, { appId: app.id, analysisType: 'pr-reviewer', taskId: active.task.id });
    return { skipped: true, reason: 'security-scan-report-pending', task: active.task };
  }
  return { scanKey };
}

async function runAbuseGuardWithRetry({ app, target, securityStage, allowPatchFeedback, targetPullRequest, step, security }) {
  await step('security-scan', { detail: `Screening ${target.prs.length} pull request${target.prs.length === 1 ? '' : 's'} through the abuse guard` });
  const scanOptions = {
    app,
    target,
    largeInputFallback: securityStage.largeInputFallback,
    ...(allowPatchFeedback && targetPullRequest ? { detectPatchDefects: true } : {}),
  };
  let scan = await security.runPrReviewerSecurityScan(scanOptions);
  // Retry an unavailable worker, never a completed verdict. The second pass
  // has to satisfy the same guard and downstream evidence checks.
  if (!scan.ok && RETRYABLE_GUARD_FAILURES.has(scan.code)) {
    await step('security-scan', { detail: 'Abuse Guard did not complete; retrying once' });
    // A crashed worker closes the guard for a cooldown this retry cannot outlast.
    await recoverModelAbuseGuard();
    scan = await security.runPrReviewerSecurityScan(scanOptions);
  }
  return scan;
}

/**
 * Scope the target before fingerprinting or scanning it. Only screened metadata
 * can reach the tool-free eligibility stage. A targeted manual run may publish
 * fixed conflict-marker feedback without checking out the contribution.
 */
export async function runPrReviewerSecurityPreflight(taskType, app, metadata, targetPullRequest = null, taskSchedule = null, { progress = null, allowPatchFeedback = false, expectedHeadSha = null, expectedReviewTarget = null } = {}) {
  if (taskType !== 'pr-reviewer') return { skipped: false };
  const step = async (key, options) => {
    if (!progress) return;
    // A progress reporter may return synchronously.
    await Promise.resolve(progress(key, options))
      .catch((err) => console.error(`❌ Preflight progress for '${key}' could not be recorded: ${err.message}`));
  };
  await step('cadence');

  // On-demand intervals do not otherwise honor churn parks. Check before paying for the scan.
  if (taskSchedule && await taskSchedule.isPerpetualParkActive(taskType, app.id)) {
    const reason = 'parked';
    emitLog('info', `Skipping pr-reviewer for ${app.name}: ${reason} until its recheck cadence`, { appId: app.id, analysisType: taskType });
    return { skipped: true, reason };
  }

  const stages = metadata.pipeline?.stages;
  const securityStage = stages?.[0];
  const nextStage = stages?.[1];
  if (!securityStage || !nextStage) {
    const reason = 'pipeline-misconfigured';
    emitLog('warn', `Skipping pr-reviewer for ${app.name}: ${reason} — security pipeline requires an eligibility gate`, { appId: app.id, analysisType: taskType });
    return { skipped: true, reason };
  }

  const security = await import('./prReviewerSecurity.js');
  const selected = await selectTargetPrs({ app, metadata, targetPullRequest, expectedHeadSha, expectedReviewTarget, allowPatchFeedback, step, security });
  if (selected.skipped) return selected;
  const passed = { unreadable: [], uncertain: [] };
  for (const [index, target] of selected.targets.entries()) {
    const hasLater = index < selected.targets.length - 1;
    const scoped = await scopeRunToTarget({ app, metadata, target, hasLater, passed, step, security });
    if (scoped.skipped) return scoped;
    const scan = await runAbuseGuardWithRetry({ app, target, securityStage, allowPatchFeedback, targetPullRequest, step, security });
    // An uncertain verdict is about this request's content, so it says nothing about the next one.
    // Neither kind is recorded as reviewed: the next run tries it again.
    const uncertain = scan.code === 'security-model-uncertain';
    if ((scan.unreadable || uncertain) && !targetPullRequest) {
      await notePassedPullRequest({ app, target, scan });
      const [{ number }] = target.prs;
      passed[uncertain ? 'uncertain' : 'unreadable'].push(number);
      if (hasLater) {
        const cause = uncertain ? `The security screening of pull request #${number} was uncertain.` : scan.message;
        emitLog('warn', `${cause} Going on with the next one.`, { appId: app.id, analysisType: taskType });
        continue;
      }
    }
    return handlePreflightDisposition({
      app, metadata, target, targetPullRequest, allowPatchFeedback, scanKey: scoped.scanKey, scan, stages, securityStage, nextStage, step,
    });
  }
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
  return isEligibilityPayload(payload) || isReviewPayload(payload);
}

export async function processTaskOutput(args = {}, deps) {
  const role = prReviewerStageRole(args.task?.metadata?.pipeline?.stages?.[args.task?.metadata?.pipeline?.currentStage ?? 0]);
  // Checked before the role switch: every stage of this pipeline delivers its
  // result as a parsed sentinel payload, so "no payload at all" is the same
  // permanent failure whichever stage produced it, and answering it here keeps
  // the per-role validators about the CONTENT of a payload that exists.
  if (args.payload == null) {
    const pipeline = args.task?.metadata?.pipeline;
    const expected = normalizedExpectedPullRequests(args.task);
    // An exit-zero scoped sweep can fail on one PR's model output. Keep its
    // blocked task (which activePrReviewerPullRequestNumbers excludes on the
    // next sweep) and continue with the other requests. Do not refill on a
    // provider failure or a manually targeted run; neither signifies progress
    // through a multi-PR sweep. Never synthesize a verdict from malformed text.
    if (args.success && args.appId && ['eligibility', 'actions'].includes(role)
      && pipeline?.sweepContinue === true && !args.task.metadata.targetPullRequest
      && expected?.length === 1 && expected[0].number === pipeline.sweepPullRequest) {
      await queueSweepContinuation(args.appId);
    }
    return stageProducedNoOutput(role);
  }
  if (role === 'eligibility') return processEligibilityTaskOutput(args);
  if (role === 'actions') {
    const outcome = await processReviewOutput({ ...args, requireEligibilityFacts: true, toolFreeReview: true }, deps);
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
