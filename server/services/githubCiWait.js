/**
 * A published claim awaiting GitHub is not a failed agent attempt. Keep the
 * original task and pinned PRs, then release only delivery. A verified
 * runner-capacity failure can request one bounded rerun, and a head GitHub
 * never started a workflow run for gets a bounded retrigger: first update the
 * PR branch from its base, and only then close and reopen the PR.
 */
import { CI_GATE_NAMES, classifyRunJobs, isCapacityOnly } from '../../scripts/lib/githubActionsApi.js';
import { githubCiCheckpoint } from '../lib/agent/agentOutcome.js';
import { hasClaimFlowContract } from '../lib/claimFlowTaskTypes.js';
import { ownsClaimBranch } from '../lib/claimContinuation.js';
import { execGit } from '../lib/execGit.js';
import { parsePullRequestUrl } from '../lib/gitForge.js';
import { getOriginInfo } from '../lib/gitRemote.js';
import { safeJSONParse } from '../lib/jsonIo.js';
import { expandHome } from '../lib/paths.js';
import { neutralizePromptTags } from '../lib/promptFencing.js';
import { awaitsRequiredHumanReview, checkName, classifyChecks } from '../lib/pullRequestReadiness.js';
import { TASK_BLOCKED_WAIT_CATEGORY } from '../lib/taskBlockCategories.js';
import { clearedRetryHoldMetadata } from '../lib/taskRetryHold.js';
import { singleLineTo } from '../lib/textUtils.js';
import { githubRepoSpec } from '../lib/workTracker.js';
import { getAgentRecord } from './cos/cosAgentRecord.js';
import { updateTask } from './cos/cosTaskStore.js';
import { resolveForgeExecOptions } from './forgeExecOptions.js';
import { ensureInstanceId } from './instanceIdentity.js';
import { readPullRequest, readRequiredCheckNames } from './prView.js';

const POLL_MS = 5 * 60_000;
const MAX_WAIT_MS = 6 * 60 * 60_000;
// The agent already waited out GitHub's registration window before parking.
// Give a dropped event this much more time before touching the PR, and give
// each retrigger step this long to start a run before trying the next one.
const MISSING_RUN_GRACE_MS = 15 * 60_000;
const RETRIGGER_SETTLE_MS = 15 * 60_000;
const MAX_NAMED_CHECKS = 5;
const MAX_CHECK_NAME_CHARS = 80;
const iso = time => new Date(time).toISOString();

function belongsToRepo(target, repoSpec) {
  const pr = parsePullRequestUrl(target.prUrl);
  return pr && `${pr.host}/${pr.owner}/${pr.repo}`.toLowerCase() === repoSpec?.toLowerCase();
}

async function ownedLocalHead(sourceWorkspace, agent, { branch, head }) {
  if (!ownsClaimBranch(agent, branch)) return false;
  const local = await execGit(['rev-parse', '--verify', `refs/heads/${branch}`], sourceWorkspace).catch(() => null);
  return local?.exitCode === 0 && local.stdout?.trim().toLowerCase() === head;
}

/**
 * Only an exact locally registered branch may enter this wait. An unreadable
 * forge may delay a read but can never establish delivery or merge authority.
 */
export async function prepareGithubCiWait(task, outcome, agentId, now = Date.now()) {
  const checkpoint = githubCiCheckpoint(outcome?.recovery);
  if (!checkpoint || outcome.status !== 'blocked' || !hasClaimFlowContract(task)) return null;
  const agent = await getAgentRecord(agentId).catch(() => null);
  const sourceWorkspace = agent?.metadata?.sourceWorkspace || agent?.metadata?.workspacePath;
  if (agent?.taskId !== task.id || !agent.startedAt || !sourceWorkspace) return null;
  const repoSpec = githubRepoSpec(await getOriginInfo(sourceWorkspace).catch(() => null));
  if (!repoSpec || checkpoint.targets.some(target => !belongsToRepo(target, repoSpec))) return null;
  for (const target of checkpoint.targets) {
    if (!await ownedLocalHead(sourceWorkspace, agent, target)) return null;
  }
  const instanceId = await ensureInstanceId().catch(() => null);
  if (!instanceId) return null;
  const prior = task.metadata?.githubCiWait;
  // Renewing a report is not a new budget: heads that this task already waited
  // on keep their window. A new head (a fix, or the next slice) has its own CI
  // run, so it gets a full window. Every wait costs a run, so the spawn cap
  // still stops a task that loops on repeated outage signals.
  const heads = checkpoint.targets.map(target => target.head);
  const hasNewHead = Array.isArray(prior?.heads) && heads.some(head => !prior.heads.includes(head));
  const expiresAt = Number.isFinite(Date.parse(prior?.expiresAt)) && !hasNewHead ? prior.expiresAt : iso(now + MAX_WAIT_MS);
  return { status: 'blocked', metadata: {
    ...task.metadata, ...clearedRetryHoldMetadata(),
    deliveryDecisionAgentId: agentId, deliveryRecovery: undefined, deliveryRecoveryAgentId: undefined,
    taskOutcome: { ...outcome, recovery: checkpoint },
    githubCiWait: { sourceAgentId: agentId, sourceStartedAt: agent.startedAt, instanceId, expiresAt,
      heads: [...new Set([...(prior?.heads || []), ...heads])],
      ...(prior?.capacityReruns && { capacityReruns: prior.capacityReruns }),
      ...(prior?.missingRunRetriggers && { missingRunRetriggers: prior.missingRunRetriggers }),
    },
    blockedCategory: TASK_BLOCKED_WAIT_CATEGORY, blockedAt: iso(now),
    blockedReason: 'Waiting for GitHub checks on published PRs. No agent retries are spent while waiting.',
    cooldownUntil: iso(now + POLL_MS),
  } };
}

/** Derive IDs from the required check; no remote URL is used as a request target. */
function actionsGateJob(check, repoSpec) {
  if (!CI_GATE_NAMES.has(checkName(check)) || check.conclusion !== 'FAILURE') return null;
  const match = /^https:\/\/([^/]+\/[^/]+\/[^/]+)\/actions\/runs\/([1-9]\d*)\/job\/([1-9]\d*)$/i.exec(check.detailsUrl || '');
  return match?.[1].toLowerCase() === repoSpec.toLowerCase()
    ? { runId: match[2], jobId: match[3], name: check.name } : null;
}

async function inspectCapacityFailure(failedChecks, { branch, head }, opts, prior) {
  const gates = failedChecks.map(check => actionsGateJob(check, opts.repoSpec));
  const runId = gates[0]?.runId;
  if (!runId || gates.some(gate => gate?.runId !== runId)) return { state: 'actionable' };

  const [host, owner, repo] = opts.repoSpec.split('/');
  const { cwd, env } = await resolveForgeExecOptions(opts.repoPath, opts);
  const { execGh } = await import('./github/github.js');
  const api = (path = '', args = []) => execGh(
    ['api', '--hostname', host, `repos/${owner}/${repo}/actions/runs/${runId}${path}`, ...args],
    opts.timeoutMs, { cwd, env, backoffKey: opts.repoSpec },
  );
  const run = safeJSONParse(await api(), null);
  if (String(run?.id) !== runId || run?.head_sha?.toLowerCase() !== head || run.head_branch !== branch
    || run.event !== 'pull_request' || run.path !== '.github/workflows/ci.yml'
    || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return { state: 'actionable' };
  if (run.status !== 'completed' || run.conclusion === 'success') return { state: 'waiting' };
  if (run.conclusion !== 'failure') return { state: 'actionable' };

  const jobs = safeJSONParse(await api(`/attempts/${run.run_attempt}/jobs?per_page=100`), null);
  if (!Array.isArray(jobs?.jobs) || jobs.total_count !== jobs.jobs.length) return { state: 'actionable' };
  if (!gates.every(({ jobId, name }) => jobs.jobs.some(job => String(job?.id) === jobId
    && job.name === name && job.conclusion === 'failure'))) {
    // The required-check rollup can still point at a prior attempt's job.
    return { state: prior?.runId === runId && prior.attempt < run.run_attempt ? 'waiting' : 'actionable' };
  }
  const outcomes = classifyRunJobs(jobs, { excludeGates: true });
  if (!isCapacityOnly(outcomes)) return { state: 'actionable' };

  const reason = `GitHub CI: no runner was acquired (run #${runId}).`;
  if (prior?.runId === runId && prior.attempt === run.run_attempt) return { state: 'waiting' };
  if (prior) return { state: 'actionable', reason };
  return { state: 'waiting', reason, retry: {
    head, marker: { runId, attempt: run.run_attempt },
    request: async () => {
      const latest = safeJSONParse(await api(), null);
      if (latest?.id !== run.id || latest.run_attempt !== run.run_attempt
        || latest.status !== 'completed' || latest.conclusion !== 'failure') return false;
      await api('/rerun-failed-jobs', ['--method', 'POST']);
      return true;
    },
  } };
}

/**
 * GitHub can drop a `pull_request` event (an Actions incident), leaving a head
 * with no workflow run and nothing to rerun. Escalate one step per head:
 * update the branch from its base (a new head fires `synchronize`), and only if
 * that is impossible or still starts nothing, close and reopen the PR (fires
 * `reopened` without changing the head). Each step runs at most once per head.
 */
async function inspectMissingRuns({ number, head }, opts, { prior, waitStartedAt, now }) {
  if (now - waitStartedAt < MISSING_RUN_GRACE_MS || prior?.step === 'reopen') return { state: 'waiting' };
  if (prior && prior.ok !== false && now - Date.parse(prior.at) < RETRIGGER_SETTLE_MS) return { state: 'waiting' };
  const [host, owner, repo] = opts.repoSpec.split('/');
  const { cwd, env } = await resolveForgeExecOptions(opts.repoPath, opts);
  const { execGh } = await import('./github/github.js');
  const api = (path, args = []) => execGh(['api', '--hostname', host, `repos/${owner}/${repo}/${path}`, ...args],
    opts.timeoutMs, { cwd, env, backoffKey: opts.repoSpec });
  const runs = safeJSONParse(await api(`actions/runs?head_sha=${head}&per_page=1`), null);
  // An unreadable answer or any run at all (queued included) is not a dropped event.
  if (!Number.isSafeInteger(runs?.total_count) || runs.total_count !== 0) return { state: 'waiting' };
  const step = prior ? 'reopen' : 'update-branch';
  const reason = `GitHub never started a workflow run for PR #${number} at ${head.slice(0, 12)}.`;
  const request = step === 'update-branch'
    ? () => api(`pulls/${number}/update-branch`, ['--method', 'PUT', '-f', `expected_head_sha=${head}`])
    : async () => {
      await api(`pulls/${number}`, ['--method', 'PATCH', '-f', 'state=closed']);
      await api(`pulls/${number}`, ['--method', 'PATCH', '-f', 'state=open']);
    };
  return { state: 'waiting', reason, retrigger: { head, step, request } };
}

/**
 * Workflow files and status reporters choose these names, and the reason that
 * holds them goes into the prompt of the resumed run: keep each one short, on
 * one line and in quotes.
 */
function quotedCheckNames(checks) {
  const names = checks.slice(0, MAX_NAMED_CHECKS).map(check => JSON.stringify(
    neutralizePromptTags(singleLineTo(String(checkName(check)).replace(/\p{C}+/gu, ' '), MAX_CHECK_NAME_CHARS))));
  const more = checks.length - names.length;
  return names.join(', ') + (more > 0 ? ` and ${more} more` : '');
}

/** A result only wakes delivery; the normal claim merge and cleanup gates still apply. */
async function observeDelivery({ prUrl, head, branch }, { repoPath, repoSpec, forgeAccount }, prior, missing) {
  const opts = { repoPath, repoSpec, forgeAccount, timeoutMs: 8000 };
  const view = await readPullRequest(prUrl,
    'number,state,headRefOid,headRefName,isCrossRepository,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup',
    opts).catch(() => null);
  if (!view || view.isCrossRepository !== false || view.headRefName !== branch) return { state: 'waiting' };
  if (!['OPEN', 'MERGED', 'CLOSED'].includes(view.state) || !/^[a-f0-9]{40}$/i.test(view.headRefOid || '')) return { state: 'waiting' };
  if (view.headRefOid.toLowerCase() !== head || view.state !== 'OPEN') return { state: 'settled' };
  if (view.isDraft !== false) return { state: 'waiting' };
  if (view.mergeable === 'CONFLICTING' || view.reviewDecision === 'CHANGES_REQUESTED') return { state: 'actionable' };
  // GitHub can finish a check with STARTUP_FAILURE before reaching any job.
  // Do not wake a coding retry for that infrastructure-only verdict.
  const rollup = Array.isArray(view.statusCheckRollup) ? view.statusCheckRollup : [];
  const observed = rollup.map(check => ['STARTUP_FAILURE', 'STALE'].includes(check?.conclusion) ? { ...check, conclusion: 'PENDING' } : check);
  const checks = classifyChecks(observed);
  // UNSTABLE: nothing required blocks the merge, but an optional check failed or
  // still runs.
  const clean = ['CLEAN', 'UNSTABLE'].includes(view.mergeStateStatus);
  // The base requires up-to-date branches and has moved: no CI run ends this.
  const behind = view.mergeStateStatus === 'BEHIND';
  // An advisory run can finish before required CI attaches. Require a
  // forge-identified required check even when the merge state is CLEAN.
  if (rollup.length === 0) {
    return missing ? inspectMissingRuns({ number: view.number, head }, opts, missing).catch(() => ({ state: 'waiting' }))
      : { state: 'waiting' };
  }
  if (checks !== 'failed' && !clean && !behind && view.reviewDecision !== 'REVIEW_REQUIRED') return { state: 'waiting' };
  const required = await readRequiredCheckNames(view.number, head, opts).catch(() => null);
  // A missing required check makes the merge state BLOCKED. When a required check
  // had time to attach and nothing blocks the merge, the repository requires
  // none, so every check counts and has to finish.
  const requiresNone = required?.size === 0 && clean
    && missing?.now - missing?.waitStartedAt >= MISSING_RUN_GRACE_MS
    && observed.every(check => classifyChecks([check]) !== 'pending');
  if (!required?.size && !requiresNone) return { state: 'waiting' };
  const decidingChecks = requiresNone ? observed : observed.filter(check => required.has(checkName(check)));
  const verdict = classifyChecks(decidingChecks);
  if (verdict === 'failed') {
    const failedChecks = decidingChecks.filter(check => classifyChecks([check]) === 'failed');
    const reason = `GitHub CI failed on PR #${view.number}: ${quotedCheckNames(failedChecks)}`;
    const observation = await inspectCapacityFailure(failedChecks, { branch, head }, opts, prior).catch(() => ({ state: 'actionable' }));
    return { ...(observation.state === 'actionable' && { reason }), ...observation };
  }
  if (!requiresNone && new Set(decidingChecks.map(checkName)).size !== required.size || verdict !== 'green') return { state: 'waiting' };
  if (behind) return { state: 'actionable', reason: `PR #${view.number} passed CI but is behind its base, which requires up-to-date branches.` };
  const ready = clean || awaitsRequiredHumanReview({ ...view, statusCheckRollup: decidingChecks });
  return { state: ready ? 'settled' : 'waiting' };
}

async function checkDelivery(task, checkpoint, wait, now) {
  const agent = await getAgentRecord(wait.sourceAgentId).catch(() => null);
  const sourceWorkspace = agent?.metadata?.sourceWorkspace || agent?.metadata?.workspacePath;
  if (agent?.taskId !== task.id || agent.startedAt !== wait.sourceStartedAt || !sourceWorkspace) return { state: 'waiting' };
  const repoSpec = githubRepoSpec(await getOriginInfo(sourceWorkspace).catch(() => null));
  if (!repoSpec || checkpoint.targets.some(target => !ownsClaimBranch(agent, target.branch) || !belongsToRepo(target, repoSpec))) return { state: 'waiting' };
  const appId = task.metadata.app;
  const app = appId ? await import('./agent/agentAppWorkspace.js').then(({ getAppDataForTask }) => getAppDataForTask(task)).catch(() => null) : null;
  const repoPath = app?.repoPath ? expandHome(app.repoPath) : sourceWorkspace;
  const appOrigin = app?.repoPath && githubRepoSpec(await getOriginInfo(repoPath).catch(() => null));
  // Preserve the assigned account if one is configured; do not silently fall
  // back to another login if its app or repository can no longer be resolved.
  if (appId && (!appOrigin || appOrigin.toLowerCase() !== repoSpec.toLowerCase())) return { state: 'waiting' };
  const opts = { repoPath, repoSpec, forgeAccount: app?.forgeAccount || null };
  const waitStartedAt = Date.parse(wait.expiresAt) - MAX_WAIT_MS;
  let waiting = null;
  for (const target of checkpoint.targets) {
    const observation = await observeDelivery(target, opts, wait.capacityReruns?.[target.head],
      { prior: wait.missingRunRetriggers?.[target.head], waitStartedAt, now });
    if (observation.state === 'actionable') return observation;
    if (observation.state === 'waiting' && (!waiting || observation.retry || (observation.retrigger && !waiting.retry))) waiting = observation;
  }
  return waiting || { state: 'settled' };
}

/** Called from the existing task cooldown pass; no separate queue or timer. */
export async function advanceGithubCiWait(task, taskType, now = Date.now()) {
  const meta = task.metadata;
  const wait = meta.githubCiWait;
  const instanceId = await ensureInstanceId().catch(() => null);
  if (!instanceId || wait?.instanceId !== instanceId) return false;
  const checkpoint = githubCiCheckpoint(meta.taskOutcome?.recovery);
  const expiry = Date.parse(wait?.expiresAt);
  const observation = checkpoint && Number.isFinite(expiry)
    ? await checkDelivery(task, checkpoint, wait, now) : { state: 'waiting' };
  const save = (state, metadata) => updateTask(task.id, { metadata }, taskType, {
    expectedStatus: 'blocked',
    expectedTask: { metadata: state },
    recoveryOwner: { requireInactive: true }, suppressDequeue: true,
  });
  if (observation.state !== 'waiting') {
    if (!observation.reason) return true;
    const updated = await save(meta, {
      blockedReason: observation.reason,
      taskOutcome: { ...meta.taskOutcome, reason: observation.reason },
    });
    if (updated?.status !== 'blocked') return false;
    // The cooldown pass uses this same row's metadata for the guarded resume.
    task.metadata = updated.metadata;
    return true;
  }
  const expired = !checkpoint || !Number.isFinite(expiry) || now >= expiry;
  if (expired) {
    await save(meta, {
      blockedCategory: 'task-recovery-exhausted', cooldownUntil: undefined,
      blockedReason: `GitHub checks did not settle in the recovery window. ${wait.capacityReruns || wait.missingRunRetriggers ? `${meta.blockedReason} ` : ''}The published PRs and worktrees are retained; verify GitHub CI before resuming delivery.`,
    });
    return false;
  }

  const cooldownUntil = iso(Math.min(expiry, now + POLL_MS));
  const { retry, retrigger, reason } = observation;
  if (retrigger) return requestRetrigger({ save, meta, wait, cooldownUntil, now, reason }, retrigger);
  if (!retry) {
    await save(meta, { cooldownUntil });
    return false;
  }
  // Claim the one rerun before calling GitHub. Even a lost response must not
  // allow a concurrent cooldown pass or a restart to post a second request.
  const reserved = await save(meta, { cooldownUntil, blockedReason: reason,
    githubCiWait: { ...wait, capacityReruns: { ...wait.capacityReruns, [retry.head]: retry.marker } },
  });
  if (reserved?.status !== 'blocked') return false;
  const requested = await retry.request().catch(() => false);
  await save(reserved.metadata, { blockedReason: `${reason} ${requested
    ? 'Requested a failed-job rerun.' : 'The assigned GitHub account could not request a failed-job rerun.'}` });
  return false;
}

/** Reserve the step before calling GitHub, exactly as the capacity rerun does. */
async function requestRetrigger({ save, meta, wait, cooldownUntil, now, reason }, { head, step, request }) {
  const marker = { step, at: iso(now) };
  const reserved = await save(meta, { cooldownUntil, blockedReason: reason,
    githubCiWait: { ...wait, missingRunRetriggers: { ...wait.missingRunRetriggers, [head]: marker } },
  });
  if (reserved?.status !== 'blocked') return false;
  const ok = await request().then(() => true, () => false);
  const action = step === 'update-branch' ? 'updating the PR branch from its base' : 'closing and reopening the PR';
  const latest = reserved.metadata.githubCiWait;
  await save(reserved.metadata, {
    blockedReason: `${reason} ${ok ? `Retriggered CI by ${action}.` : `Could not retrigger CI by ${action}.`}`,
    ...(!ok && { githubCiWait: { ...latest, missingRunRetriggers: { ...latest.missingRunRetriggers, [head]: { ...marker, ok: false } } } }),
  });
  return false;
}
