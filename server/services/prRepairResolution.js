/** Durable, operator-authorized outside-PR repair. The model only proposes
 * screened text replacements; trusted PortOS code owns every forge operation.
 * Persist intent before a write, and never replay an ambiguous publication. */
import { randomUUID } from 'node:crypto';
import { ServerError } from '../lib/errorHandler.js';
import { parsePullRequestUrl } from '../lib/gitForge.js';
import { getInstanceId } from './instanceIdentity.js';
import { getAppById, getActiveApps } from './apps.js';
import { readState, persistState, approvalEntries } from './prReviewer/state.js';
import { repairResolutionEntries as entries, repairResolutionFor, ACTIVE_REPAIR_STATUSES as ACTIVE, REPAIR_MAX_AGE_MS, combineRepairCheckNames } from './prRepairResolutionState.js';
export { publicRepairResolution } from './prRepairResolutionState.js';
import { needsPrRepair, repairBlockerFingerprint, applyPrRepairProposal } from './prRepairPublication.js';
import { proposePrRepair } from './prRepairProposal.js';
import { readGithubPullRequest } from './appPullRequests.js';
import { resolveForgeExecOptions } from './forgeExecOptions.js';
import { queueTargetedPrReview, readActiveTasks, readPendingOnDemandRequests, reviewActionFor, ACTIVE_TASK_STATUSES } from './prReviewerTargetedRun.js';

const MAX_ATTEMPTS = 3;
const REVIEW_GRACE_MS = 5 * 60_000;
const CONFLICT = new Set(['DIRTY', 'CONFLICTING', 'CANNOT_BE_MERGED', 'BEHIND']);
const MAX_CONCURRENT_REPAIRS = 2;
const running = new Set();
const defaults = { getAppById, getInstanceId, persistState, proposePrRepair, applyPrRepairProposal, readGithubPullRequest,
  resolveForgeExecOptions, queueTargetedPrReview, readActiveTasks, readPendingOnDemandRequests,
  resolveConflict: async args => (await import('./prRepairConflict.js')).resolvePrRepairConflict(args),
};
const scope = app => JSON.stringify([app.repoPath, app.forgeAccount ?? null, app.contributionMode ?? 'origin']);
const requestIdentity = row => JSON.stringify([row.url, row.headBranch, row.baseBranch, row.isCrossRepository, row.forkHead?.remoteUrl ?? null, row.forkHead?.ownerLogin ?? null]);
const keyOf = (appId, number) => `${appId}:${number}`;
const checkNames = row => (row.checks || []).map(check => check.name).filter(name => typeof name === 'string' && name);
const now = () => new Date().toISOString();

async function update(d, appId, record, patch) {
  let changed = false;
  await d.persistState(appId, state => {
    const rows = entries(state);
    const current = rows.find(row => row.number === record.number);
    if (!current || current.id !== record.id || current.status !== record.status || current.head !== record.head) return {};
    changed = true;
    return { repairResolutions: rows.map(row => row.number === record.number ? { ...row, ...patch, updatedAt: now() } : row) };
  });
  if (!changed) throw new ServerError('The repair run changed. Refresh the request.', { status: 409, code: 'PR_REPAIR_RESOLUTION_CHANGED' });
  return { ...record, ...patch, updatedAt: now() };
}

export async function startPrRepairResolution({ app, result, pullRequest, expectedHeadSha, provider, model, effort }, deps = {}) {
  const d = { ...defaults, ...deps };
  const parsed = parsePullRequestUrl(pullRequest.url);
  if (!parsed || parsed.number !== pullRequest.number || `${parsed.owner}/${parsed.repo}`.toLowerCase() !== result.fullName?.toLowerCase()
    || result.forge !== 'github' || pullRequest.headSha !== expectedHeadSha || !/^[a-f0-9]{40}$/.test(expectedHeadSha)
    || app.contributionMode && !['origin', 'collaborator', 'upstream'].includes(app.contributionMode) || !needsPrRepair(pullRequest)) {
    throw new ServerError('The repair target or head changed. Refresh the request.', { status: 409, code: 'PR_REPAIR_RESOLUTION_CHANGED' });
  }
  // The app's PRs/MRs actions target only its origin. A contribution app may
  // explicitly repair a fork PR after a fresh repository identity check.
  let forkAuthority;
  if (app.contributionMode === 'upstream') {
    const { pinAppForkOperation } = await import('./managedAppRepositories.js');
    forkAuthority = await pinAppForkOperation(app);
    if (forkAuthority.contributionTargetAtQueue.originRepo.toLowerCase() !== `${parsed.host}/${parsed.owner}/${parsed.repo}`.toLowerCase()) {
      throw new ServerError('The verified fork changed. Refresh the request.', { status: 409, code: 'PR_REPAIR_RESOLUTION_CHANGED' });
    }
  }
  const ownerInstanceId = await d.getInstanceId();
  if (!ownerInstanceId) throw new ServerError('The local instance identity is unavailable.', { status: 503, code: 'PR_REPAIR_UNAVAILABLE' });
  const record = { id: randomUUID(), ownerInstanceId, number: pullRequest.number, repo: result.fullName, host: parsed.host,
    head: expectedHeadSha, identity: requestIdentity(pullRequest), scope: scope(app), ...(forkAuthority ? { forkAuthority } : {}),
    provider, model, effort, status: 'queued', attempts: 0, expectedChecks: checkNames(pullRequest), createdAt: now(), updatedAt: now(),
    message: 'Queued screened repair of the exact PR head.' };
  let selected = record;
  let saved = false;
  await d.persistState(app.id, state => {
    saved = true;
    const rows = entries(state);
    const previous = rows.find(row => row.number === record.number);
    if (previous && ACTIVE.has(previous.status)) { selected = previous; return {}; }
    // Retain active work and a bounded recent terminal history.
    return { repairResolutions: [...rows.filter(row => row.number !== record.number && ACTIVE.has(row.status)),
      ...rows.filter(row => row.number !== record.number && !ACTIVE.has(row.status)).slice(-39), record] };
  });
  if (!saved) throw new ServerError('The repair intent could not be saved.', { status: 503, code: 'PR_REPAIR_UNAVAILABLE' });
  if (selected.id === record.id && deps.runImmediately !== false) {
    // First pass begins now after the durable intent exists. Later passes are
    // driven by the CoS approval sweep. Errors stay on the run, not the HTTP request.
    void advancePrRepairResolution(app.id, record.number, deps).catch(() => {});
  }
  return { id: selected.id, head: selected.head, status: selected.status, attempts: selected.attempts,
    message: selected.message, active: ACTIVE.has(selected.status) };
}

async function currentRow(d, app, record) {
  const { cwd, env } = await d.resolveForgeExecOptions(app.repoPath, { forgeAccount: app.forgeAccount });
  const row = await d.readGithubPullRequest({ repoSpec: `${record.host}/${record.repo}`, number: record.number, cwd, env });
  if (!row || row.number !== record.number || row.headSha !== record.head) return null;
  // A merged/closed fork may no longer expose its branch repository. The
  // exact PR URL and head still prove a terminal read, never a write target.
  if (['merged', 'closed'].includes(row.state) && row.url === JSON.parse(record.identity)[0]) return row;
  return requestIdentity(row) === record.identity ? row : null;
}

function safeError(error) {
  // The evidence service exposes fixed operator messages. Unknown raw forge or
  // model errors may contain secrets or attacker-controlled content.
  return error instanceof ServerError && typeof error.message === 'string' && /^(?:PR_REPAIR_.*|PULL_REQUEST_HEAD_CHANGED|PR_REVIEWER_UNAVAILABLE|PULL_REQUEST_NOT_REVIEWABLE|FORGE_UNAVAILABLE|AGENT_ACTION_UNAVAILABLE)$/.test(error.code)
    ? error.message : 'The repair could not verify its next step. Inspect forge access and the current PR before retrying.';
}

export async function advancePrRepairResolution(appId, number, deps = {}) {
  const d = { ...defaults, ...deps };
  const key = keyOf(appId, number);
  if (running.has(key) || running.size >= MAX_CONCURRENT_REPAIRS) return;
  running.add(key);
  let record;
  const save = async patch => { record = await update(d, appId, record, patch); };
  const hold = message => save({ status: 'held', message });
  try {
    const app = await d.getAppById(appId);
    record = repairResolutionFor(app, number);
    if (!record || !ACTIVE.has(record.status) || record.ownerInstanceId !== await d.getInstanceId()) return;
    if (record.scope !== scope(app)) return await hold('The managed repository or forge account changed. Start a fresh resolution.');
    if (app.contributionMode === 'upstream') {
      if (!record.forkAuthority) return await hold('Fork repair authority is missing. Start a fresh resolution.');
      const { resolvePinnedForkOperationApp } = await import('./managedAppRepositories.js');
      if (!(await resolvePinnedForkOperationApp(app, record.forkAuthority).catch(() => null))) {
        return await hold('The verified fork changed. Start a fresh resolution.');
      }
    }
    if (record.status === 'publishing') return await hold('A previous publication may have completed. Refresh and verify the PR before starting a new resolution; nothing was retried.');
    if (Date.now() - Date.parse(record.createdAt) > REPAIR_MAX_AGE_MS) return await hold('The repair authorization expired while waiting for the forge. Start a fresh resolution.');
    const row = await currentRow(d, app, record);
    if (!row) return await hold('The exact PR head or branch changed outside this resolution. Refresh and start again.');
    if (row.state === 'merged' || row.state === 'closed') return await save({ status: row.state, message: `GitHub confirms the PR is ${row.state}.` });
    if (row.state !== 'open' || row.isDraft) return await hold('The PR is no longer open and ready for review.');

    // The approval sweep must revoke a previously armed forge auto-merge
    // before this new run changes the branch; do not discard its receipt.
    if (approvalEntries(readState(app)).some(entry => entry.number === number && entry.autoMergeEnabled === true)) return;
    const result = { forge: 'github', fullName: record.repo };
    if (record.status === 'review-pending') {
      const queued = await d.queueTargetedPrReview(app, number, { expectedHeadSha: record.head, provider: record.provider, model: record.model, effort: record.effort });
      if (queued.duplicate) return; // wait for the earlier task; do not treat its old verdict as ours
      return await save({ status: 'awaiting-review', reviewAt: now(), message: 'Fresh untrusted review queued. Waiting for exact-head review and required hosted CI; no local contributor code will run.' });
    }
    if (record.status === 'awaiting-review') {
      const [tasks, requests] = await Promise.all([d.readActiveTasks(), d.readPendingOnDemandRequests()]);
      if (!tasks || !requests) return; // transient; no mutation or close
      const action = reviewActionFor({ number }, tasks, requests, appId);
      if (ACTIVE_TASK_STATUSES.has(action?.status)) return;
      if (Date.now() - Date.parse(record.reviewAt) < REVIEW_GRACE_MS) return;
      if (approvalEntries(readState(app)).some(entry => entry.number === number && entry.headSha === record.head
        && entry.repairRunId === record.id && Number.isFinite(Date.parse(entry.reviewedAt)) && Date.parse(entry.reviewedAt) >= Date.parse(record.createdAt))) return;
      if (['failed', 'withheld', 'feedback'].includes(action?.status)) return await hold('The fresh untrusted review was withheld or could not finish. Inspect its task before retrying.');
      if (!needsPrRepair(row)) return await hold('Fresh review did not produce a merge-ready approval. Check the review task and hosted CI.');
      if (record.lastBlockers === repairBlockerFingerprint(row) && record.lastHead === row.headSha) return await hold('The same repair blockers remain after review; no duplicate edit was attempted.');
    }
    if (!needsPrRepair(row) && !record.refreshBaseSha) return await save({ status: 'review-pending', message: 'Repair blockers cleared; queueing a fresh untrusted review.' });
    if (record.attempts >= MAX_ATTEMPTS) return await hold('The bounded repair attempts are exhausted. Inspect the latest CI and review findings.');
    await save({ status: 'planning', attempts: record.attempts + 1, lastHead: row.headSha,
      lastBlockers: repairBlockerFingerprint(row), expectedChecks: combineRepairCheckNames(record.expectedChecks, checkNames(row)), message: 'Reading exact-head checks and review evidence, and screening the contribution.' });
    const args = { app, result, pullRequest: row, expectedHeadSha: record.head, provider: record.provider, model: record.model, effort: record.effort };
    let applied;
    if (record.refreshBaseSha || CONFLICT.has(row.mergeStateStatus?.toUpperCase()) || CONFLICT.has(row.mergeable?.toUpperCase())) {
      await save({ status: 'publishing', message: record.refreshBaseSha ? 'Refreshing the contributor branch against the exact current target before fresh CI and review.' : 'Verifying a conflict-specific disposition against the exact head and base.' });
      const outcome = await d.resolveConflict({ ...args, allowSupersededClosure: true });
      if (outcome.status === 'closed') return await save({ status: 'closed', message: outcome.diagnosis || 'The verified superseded contribution was closed with a reason.' });
      if (outcome.status !== 'published') {
        const evidence = outcome.disposition === 'possible-supersession' && /^[a-f0-9]{40}$/.test(outcome.evidence?.baseSha || '') && outcome.evidence?.headSha === record.head
          ? { baseSha: outcome.evidence.baseSha, headSha: outcome.evidence.headSha, paths: (outcome.evidence.paths || []).slice(0, 20) } : null;
        return await save({ status: 'held', message: outcome.diagnosis || 'Conflict resolution could not be safely verified.',
          ...(evidence ? { disposition: 'possible-supersession', evidence } : {}) });
      }
      applied = { applied: true, commit: outcome.commit, pullRequestCurrent: outcome.pullRequestCurrent };
    } else {
      const proposal = await d.proposePrRepair({ ...args, fullReviewEvidence: true });
      if (!proposal?.applyProposal || proposal.rejected?.length) return await hold(proposal?.applyUnavailable || 'No complete, writable screened repair could be verified.');
      await save({ status: 'publishing', message: 'Publishing the screened exact-head patch through the forge compare-and-swap gate.' });
      applied = await d.applyPrRepairProposal({ app, number, proposalId: proposal.applyProposal.id,
        digest: proposal.applyProposal.digest, expectedHeadSha: record.head });
    }
    if (applied?.applied !== true || applied.pullRequestCurrent !== true || !/^[a-f0-9]{40}$/.test(applied.commit || '') || applied.commit === record.head) {
      return await hold('The forge did not confirm the exact updated PR head. Refresh before taking further action.');
    }
    await save({ head: applied.commit, refreshBaseSha: null, status: 'review-pending', message: 'Published a verified patch. Queueing fresh security and quality review on its new commit.' });
  } catch (error) {
    if (record && ACTIVE.has(record.status)) await hold(safeError(error)).catch(() => {});
  } finally { running.delete(key); }
}

let sweep = null;
export function sweepPrRepairResolutions() {
  sweep ??= (async () => {
    const [apps, instanceId] = await Promise.all([getActiveApps(), getInstanceId()]);
    // One expensive repair pass per sweep; keep the ordinary CI/merge sweep free
    // from unbounded concurrent model calls or public forge requests.
    const work = apps.flatMap(app => entries(readState(app)).filter(row => row.ownerInstanceId === instanceId && ACTIVE.has(row.status) && !running.has(keyOf(app.id, row.number))).map(row => ({ appId: app.id, row })))
      .sort((a, b) => a.row.updatedAt.localeCompare(b.row.updatedAt))[0];
    if (work) await advancePrRepairResolution(work.appId, work.row.number);
  })().finally(() => { sweep = null; });
  return sweep;
}
