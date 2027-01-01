/**
 * Reads issues, pull requests and their owners in the maintainer role's repositories, as evidence for the
 * Persistent Mind. Starts no work: issue claims start from the claim schedule and from Run now.
 */
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { randomUUID } from 'node:crypto';
import { loadState, saveState, withStateLock } from './cos/cosState.js';
import { normalizePersistentMindMaintainer } from '../lib/persistent/persistentMindMaintainer.js';
import { normalizePersistentMindCapabilities } from '../lib/persistent/persistentMindCapabilities.js';
import { createDevelopmentWorkIndex } from '../lib/developmentWorkIdentity.js';
import { safeJSONParse } from '../lib/jsonIo.js';
import { isUpstreamOwner, UPSTREAM_OWNER } from '../lib/gitRemote.js';
import { execGit } from '../lib/execGit.js';
import { isTruthyMeta } from '../lib/metadataFlags.js';
import { currentTaskTypeName, SELF_IMPROVEMENT_TASK_TYPES } from '../lib/scheduledTaskTypes.js';
import { isRecoveryTask } from './recoveryTasks.js';
import { isDischargeableReviewFollowUp } from './reviewFollowUpCompletion.js';

const queueScan = createFileWriteQueue();
const ACTIVE_AGENT_STATUSES = new Set(['running', 'queued', 'finalizing', 'paused']);
const tasksFrom = data => [...data.user.tasks, ...data.cos.tasks];
const ownershipTask = (app, pr) => ({ metadata: { app: app.id, reviewLoopPRUrl: pr.url } });
const parseGithubJson = value => safeJSONParse(value, null, { allowArray: false });
const forgeAccountFor = (target, app) => isUpstreamOwner(target?.fullName) ? UPSTREAM_OWNER : app.forgeAccount;
// Claude Code sessions (desktop, CLI, cloud) push from `claude/<name>` branches
// and drive their own PR to merge. PortOS never creates that prefix.
const EXTERNAL_AGENT_BRANCH_RE = /^claude\//;
const PR_QUIET_WINDOW_MS = 2 * 60 * 60 * 1000;
// Bound concurrent forge CLI lookups per scan so open PRs and follow-ups do
// not serialize subprocess latency or spawn unbounded child processes.
const FORGE_LOOKUP_BATCH = 8;

async function mapBatched(items, concurrency, fn) {
  const results = [];
  for (let i = 0; i < items.length; i += concurrency) {
    results.push(...await Promise.all(items.slice(i, i + concurrency).map(fn)));
  }
  return results;
}

function withActiveAgentOwnership(tasks, peerTasks, agents) {
  const allTasks = [...tasks, ...peerTasks];
  if (!agents.length) return allTasks;
  const taskById = new Map();
  for (const task of tasks) {
    if (!taskById.has(task.id)) taskById.set(task.id, task);
  }
  for (const agent of agents) {
    const task = taskById.get(agent.taskId);
    if (task) allTasks.push({ ...task, status: 'running' });
    else if (agent.metadata) allTasks.push({ ...agent, status: 'running' });
    // Registration retains a review target even if the task is gone or stale.
    // Project only that target: other agent metadata can omit a pinned claim
    // and would otherwise turn it into ownership of every issue in the app.
    if (agent.metadata?.reviewLoopMergeTarget?.url) allTasks.push({
      id: agent.taskId || agent.id,
      status: 'running',
      metadata: { app: agent.metadata.taskApp, reviewLoopPRUrl: agent.metadata.reviewLoopMergeTarget.url },
    });
  }
  return allTasks;
}

function reviewFollowUpPrUrl(task) {
  const metadata = task?.metadata || {};
  return String(metadata.reviewLoopPRUrl || metadata.prUrl);
}

function reviewFollowUpPrNumber(task, target) {
  const metadata = task?.metadata || {};
  if (!isTruthyMeta(metadata.reviewLoopFollowUp)) return null;
  let url;
  try { url = new URL(metadata.reviewLoopPRUrl || metadata.prUrl); } catch { return null; }
  const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/);
  if (!match || !['https:', 'http:'].includes(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  const expectedHost = String(target.webHost || target.apiHost || '').toLowerCase();
  if (expectedHost && host !== expectedHost) return null;
  if (metadata.reviewLoopPRHost && String(metadata.reviewLoopPRHost).toLowerCase() !== host) return null;
  const fullName = `${match[1]}/${match[2]}`.toLowerCase();
  const expectedName = String(target.fullName || '').toLowerCase();
  if (expectedName && fullName !== expectedName) return null;
  const urlNumber = Number(match[3]);
  const metadataNumber = Number(metadata.reviewLoopPRNumber);
  if (metadata.reviewLoopPRNumber != null && metadata.reviewLoopPRNumber !== ''
      && (!Number.isSafeInteger(metadataNumber) || metadataNumber !== urlNumber)) return null;
  return Number.isSafeInteger(urlNumber) && urlNumber > 0 ? urlNumber : null;
}

function mayReadApp(state, appId) {
  const role = normalizePersistentMindMaintainer(state.config?.persistentMindMaintainer);
  const caps = normalizePersistentMindCapabilities(state.config?.persistentMindCapabilities);
  return role.enabled && caps.readPortos
    && role.appIds.includes(appId) && (!caps.allowedAppIds || caps.allowedAppIds.includes(appId));
}

function mayCreateTasksForApp(state, appId) {
  const caps = normalizePersistentMindCapabilities(state.config?.persistentMindCapabilities);
  return mayReadApp(state, appId) && caps.createTasks;
}

/** The latest saved receipt, without a new scan. */
export async function readDevelopmentWatchdogSnapshot() {
  return (await loadState()).developmentWatchdog?.latest || null;
}

async function participatingPeerTasks() {
  const { getPeers } = await import('./instances.js');
  const { peerFetch } = await import('../lib/peer/peerHttpClient.js');
  const { peerBaseUrl } = await import('../lib/peer/peerUrl.js');
  const { peerCosTasksSchema } = await import('../lib/peer/peerSyncValidation.js');
  const { PLATFORM_SCHEMA_VERSIONS } = await import('../lib/schemaVersions/platform.js');
  let peers;
  try { peers = (await getPeers()).filter(p => p.enabled !== false && p.fullSync === true); }
  catch { return { tasks: [], blockers: [{ source: 'peer-ownership', reason: 'peer-registry-unavailable' }] }; }
  const outcomes = await Promise.all(peers.map(async peer => {
    try {
      const response = await peerFetch(`${peerBaseUrl(peer)}/api/peer-sync/cos-tasks`, {
        signal: AbortSignal.timeout(10000), maxBytes: 8 * 1024 * 1024,
      }, peer);
      if (!response.ok) throw new Error('unavailable');
      const parsed = peerCosTasksSchema.safeParse(await response.json());
      if (!parsed.success || parsed.data.schemaVersion > PLATFORM_SCHEMA_VERSIONS.cosTasks
        || parsed.data.tasks.length >= 50000) throw new Error('incomplete');
      return { tasks: parsed.data.tasks, blocker: null };
    } catch {
      return { tasks: [], blocker: { source: 'peer-ownership', reason: 'participating-peer-unavailable-or-incomplete', peerId: peer.id } };
    }
  }));
  const tasks = [];
  const blockers = [];
  for (const outcome of outcomes) {
    if (outcome.blocker) blockers.push(outcome.blocker);
    else tasks.push(...outcome.tasks);
  }
  return { tasks, blockers };
}

// Per-scan GitHub state: `gh api user` runs once per credential, and a handled
// wait (quota pause or shutdown) short-circuits every sibling app on that
// credential instead of re-issuing doomed calls and logging each one.
const createGhScan = () => ({ logins: new Map(), limited: new Map(), keys: new Map(), aborted: null, noted: new Set() });
const isQuotaWait = err => err?.code === 'GITHUB_QUOTA_WAIT';
const isAbort = err => err?.name === 'AbortError';
const ghCredentialKey = (target, account, exec) => `${target.apiHost}\0${account || ''}\0${exec.customEnv ? 'custom' : 'ambient'}`;

async function inspectApp(app, tasks, localReviewTasks = [], activeAgentTaskIds = new Set(), ghScan = createGhScan(), ownershipIndex = null) {
  if (ghScan.aborted) throw ghScan.aborted;
  const { resolveAppForgeTarget } = await import('../lib/workTracker.js');
  const { listAppPullRequests } = await import('./appPullRequests.js');
  const { detectActionableWork, listConfiguredForgeIssues, issueNumberFromRef } = await import('./perpetualWork.js');
  const { resolveClaimWorkMetadata } = await import('./cos/cosTaskClaimWork.js');
  const { execGh } = await import('./github/github.js');
  const { resolveForgeExecOptions } = await import('./forgeExecOptions.js');
  const { createGithubActorTrust } = await import('./forgeActorTrust.js');
  // The owner watchdog assumes permission to manage issues/PRs on its own
  // repositories; contribution apps instead use the scoped claim scheduler.
  if (app.contributionMode === 'upstream') return {
    appId: app.id, repository: null, complete: false, blockers: ['upstream-contribution-use-claim-scheduler'],
    pullRequests: [], issues: [], terminalReviewFollowUps: [], retiredReviewFollowUps: [], eligibleCount: 0,
  };
  const { tracker, target } = await resolveAppForgeTarget(app);
  const row = {
    appId: app.id, repository: target?.fullName || null, complete: false, blockers: [],
    pullRequests: [], issues: [], terminalReviewFollowUps: [], retiredReviewFollowUps: [], eligibleCount: 0,
  };
  // Other forge support remains explicit rather than silently using GitHub semantics.
  if (tracker !== 'github' || !target?.repoSpec) { row.blockers.push('unsupported-forge'); return row; }
  const account = forgeAccountFor(target, app);
  if (account === UPSTREAM_OWNER && app.forgeAccount && app.forgeAccount !== UPSTREAM_OWNER) { row.blockers.push('conflicting-forge-account-pin'); return row; }
  const exec = await resolveForgeExecOptions(app.repoPath, { forgeAccount: account });
  const credentialKey = ghCredentialKey(target, account, exec);
  ghScan.keys.set(app.id, credentialKey);
  const waiting = ghScan.limited.get(credentialKey);
  if (waiting) throw waiting;
  let login = ghScan.logins.get(credentialKey);
  if (login === undefined) {
    login = (await execGh(['api', 'user', '--hostname', target.apiHost, '--jq', '.login'], undefined, exec)).trim();
    ghScan.logins.set(credentialKey, login);
  }
  if (account === UPSTREAM_OWNER && login !== UPSTREAM_OWNER) { row.blockers.push('required-forge-account-unavailable'); return row; }
  // Every downstream resolver receives the same explicit account pin.
  const pinned = { ...app, forgeAccount: account };
  const { metadata: preview } = await resolveClaimWorkMetadata(pinned, 'claim-issue');
  const [prs, branches, issues] = await Promise.all([
    listAppPullRequests(pinned),
    execGit(['ls-remote', '--heads', 'origin'], app.repoPath),
    listConfiguredForgeIssues('gh', pinned, { issueAuthorFilter: preview.issueAuthorFilter, issueExcludeLabels: preview.issueExcludeLabels }, exec.env),
  ]);
  if (!issues.ok || issues.truncated || issues.issues.some(issue => !Number.isInteger(issue.number) || !Array.isArray(issue.labels) || !Array.isArray(issue.assignees))) { row.blockers.push('issue-source-incomplete'); return row; }
  if (prs.transient) { row.blockers.push(prs.reason); return row; }
  // Reuse the already-fetched issue listing so claim detection skips a duplicate
  // `gh issue list` + actor-trust pass on every app inspection.
  const backlog = await detectActionableWork('claim-issue', pinned, {
    issueAuthorFilter: preview.issueAuthorFilter,
    issueExcludeLabels: preview.issueExcludeLabels,
    issueMinAgeMinutes: preview.issueMinAgeMinutes,
    requireComplete: true,
    prefetchedIssues: issues,
  });
  if (backlog.transient) { row.blockers.push(backlog.reason); return row; }
  const trust = await createGithubActorTrust({ runGh: (args, timeout) => execGh(args, timeout, exec), host: target.apiHost, repoFullName: target.fullName });
  const workIndex = ownershipIndex || createDevelopmentWorkIndex(tasks);
  row.pullRequests = await mapBatched(prs.pullRequests, FORGE_LOOKUP_BATCH, async pr => {
    const owner = workIndex.findOwner(ownershipTask(app, pr));
    let disposition = 'eligible';
    let unknownReason = 'external-claim-owner-unverified';
    if (owner) disposition = owner.status === 'blocked' ? 'blocked' : 'actively-owned';
    else if (!pr.headSha) disposition = 'unknown';
    else if (pr.isDraft) disposition = 'draft';
    else if (EXTERNAL_AGENT_BRANCH_RE.test(pr.headBranch || '')) disposition = 'externally-managed';
    else if (!await trust.isTrusted(pr.author)) disposition = 'untrusted-excluded';
    else if (pr.labels.some(label => ['blocked', 'do-not-merge', 'hold'].includes(label.toLowerCase()))) disposition = 'blocked';
    else if (pr.checks.some(check => ['PENDING', 'QUEUED', 'IN_PROGRESS', 'EXPECTED', 'WAITING'].includes(check.status))) disposition = 'waiting-for-ci-review';
    // A live external claim branch is not proof of an orphan. Leave its owner
    // accountable until the existing claim/reconcile flow establishes otherwise.
    // `next/` covers the slashdo `/do:next` branch convention (#8161) alongside
    // this install's own `claim/` prefix — either one is a live external claim.
    else if (issueNumberFromRef(pr.headBranch) || /^(claim|next)\//.test(pr.headBranch)) {
      const number = issueNumberFromRef(pr.headBranch);
      if (!number) disposition = 'unknown';
      else {
        const claim = await execGh(['issue', 'view', String(number), '--repo', target.repoSpec, '--json', 'state,labels'], undefined, exec)
          .then(parseGithubJson).catch(() => null);
        if (!claim || typeof claim !== 'object' || typeof claim.state !== 'string' || !Array.isArray(claim.labels)
          || (claim.state === 'OPEN' && claim.labels.some(label => label.name === 'in-progress'))) disposition = 'unknown';
      }
    }
    if (disposition === 'eligible') {
      const updatedAt = typeof pr.updatedAt === 'string' ? Date.parse(pr.updatedAt) : NaN;
      if (!Number.isFinite(updatedAt)) { disposition = 'unknown'; unknownReason = 'activity-time-unverified'; }
      else disposition = Date.now() - updatedAt < PR_QUIET_WINDOW_MS ? 'recently-active' : 'idle';
    }
    return { number: pr.number, headSha: pr.headSha, fingerprint: JSON.stringify([pr.headSha, pr.reviewDecision, pr.mergeStateStatus, pr.checks, pr.labels]), disposition, taskId: owner?.id || null,
      reason: owner?.metadata?.blockedCategory || (disposition === 'unknown' ? unknownReason : null), url: pr.url, headBranch: pr.headBranch, forkHead: pr.forkHead };
  });
  if (localReviewTasks.length) {
    const { getPullRequestState } = await import('./github/github.js');
    const openNumbers = new Set(row.pullRequests.map(pr => Number(pr.number)));
    const candidates = localReviewTasks.filter(task => ['pending', 'blocked'].includes(task.status)
      && task.metadata?.app === app.id && !activeAgentTaskIds.has(task.id) && isDischargeableReviewFollowUp(task))
      .map(task => ({ task, number: reviewFollowUpPrNumber(task, target), url: reviewFollowUpPrUrl(task) }))
      .filter(candidate => candidate.number && !openNumbers.has(candidate.number));
    // Look the PR up by its repo-qualified URL (already matched to this app's origin): a bare
    // number lets gh resolve against an `upstream` remote and read another repo's PR.
    const uniqueUrls = [...new Set(candidates.map(candidate => candidate.url))];
    const fetchedStates = await mapBatched(uniqueUrls, FORGE_LOOKUP_BATCH, async url => [
      url,
      await getPullRequestState(url, { cwd: app.repoPath, env: exec.env }).catch(() => null),
    ]);
    const states = new Map(fetchedStates);
    for (const candidate of candidates) {
      const state = states.get(candidate.url);
      if (state?.status === 'known' && ['MERGED', 'CLOSED'].includes(state.state)) {
        row.terminalReviewFollowUps.push({ taskId: candidate.task.id, prNumber: candidate.number, prState: state.state, status: candidate.task.status });
      }
    }
  }
  row.eligibleCount = backlog.count || 0;
  const externalClaims = new Set([
    ...branches.stdout.split('\n').map(line => line.trim().split(/\s+/).at(-1)?.replace(/^refs\/heads\//, '')),
    ...prs.pullRequests.map(pr => pr.headBranch),
  ].map(issueNumberFromRef).filter(Number.isInteger));
  const candidates = new Set((backlog.items || []).map(item => item.ref));
  row.candidateSelectionLimited = (backlog.count || 0) > candidates.size;
  for (const issue of issues.issues) {
    const item = { ref: String(issue.number) };
    const labels = issue.labels.map(label => typeof label === 'string' ? label : label.name);
    const candidate = { metadata: { app: app.id, claimFlow: true, claimTarget: item.ref } };
    const owner = workIndex.findOwner(candidate);
    const hasBranch = externalClaims.has(issue.number);
    row.issues.push({ number: Number(item.ref), disposition: owner ? 'actively-owned' : hasBranch || labels.includes('in-progress') ? 'external-claim' : labels.includes('blocked') ? 'blocked' : candidates.has(item.ref) ? 'eligible' : 'excluded-or-unselected', taskId: owner?.id || null });
  }
  row.complete = true;
  return row;
}

async function retireTerminalReviewFollowUps(app, row) {
  if (!row.terminalReviewFollowUps?.length) return;
  const { updateTask, getTaskById } = await import('./cos/cosTaskStore.js');
  const { withClaimOwnershipLock } = await import('./cos/cosClaimOwnershipState.js');
  for (const followUp of row.terminalReviewFollowUps) {
    const current = await loadState();
    if (!mayCreateTasksForApp(current, app.id)) return;
    const hasAgent = Object.values(current.agents || {}).some(agent => agent.taskId === followUp.taskId
      && ACTIVE_AGENT_STATUSES.has(agent.status));
    if (hasAgent) continue;
    const reason = followUp.prState === 'MERGED' ? 'pull-request-merged-before-follow-up' : 'pull-request-closed-before-follow-up';
    // Re-read under the claim-ownership fence the spawn-time settlement uses: a writer may have
    // attached a resume/cleanup target since the scan, and the write is guarded on the fresh task.
    const result = await withClaimOwnershipLock(async () => {
      const fresh = await getTaskById(followUp.taskId);
      if (!fresh || fresh.status !== followUp.status || fresh.metadata?.app !== app.id
        || !isDischargeableReviewFollowUp(fresh)) return null;
      const expectedTask = structuredClone({ description: fresh.description, priority: fresh.priority, metadata: fresh.metadata });
      return updateTask(followUp.taskId, {
        status: 'completed', metadata: { reviewLoopRetiredReason: reason, taskOutcome: { status: 'no-action-needed', reason: `The assigned review target pull request was ${followUp.prState.toLowerCase()}.` } },
      }, 'internal', { expectedStatus: followUp.status, expectedTask, suppressDequeue: true });
    });
    if (result?.status === 'completed') {
      row.retiredReviewFollowUps.push({
        taskId: followUp.taskId,
        prNumber: followUp.prNumber,
        prState: followUp.prState,
        reason,
      });
    }
  }
}

/** The previous receipt while it is still within the cadence of an unchanged policy. */
function freshCachedReceipt(state, policyKey, role) {
  const prior = state.developmentWatchdog?.latest;
  if (!prior || state.developmentWatchdog?.policyKey !== policyKey) return null;
  return Date.now() - Date.parse(prior.checkedAt) < role.intervalMinutes * 60000 ? prior : null;
}

/** Local, participating-peer and live-agent ownership that dispositions are measured against. */
async function collectActiveWork(state) {
  const { getAllTasks } = await import('./cos/cosTaskStore.js');
  const taskSources = await getAllTasks();
  const tasks = tasksFrom(taskSources);
  const peers = await participatingPeerTasks();
  // Include finalization and queued ownership, not only live subprocesses.
  const activeAgents = Object.values(state.agents || {}).filter(agent => ACTIVE_AGENT_STATUSES.has(agent.status));
  const allTasks = withActiveAgentOwnership(tasks, peers.tasks, activeAgents);
  const ownershipIndex = createDevelopmentWorkIndex(allTasks);
  const activeAgentTaskIds = new Set([
    ...activeAgents.map(agent => agent.taskId),
    ...allTasks.filter(task => ['queued', 'running', 'in_progress', 'finalizing', 'paused'].includes(task.status)).map(task => task.id),
  ].filter(Boolean));
  return { tasks, allTasks, ownershipIndex, peers, activeAgentTaskIds, localReviewTasks: taskSources.cos?.tasks || [] };
}

function recoveryKind(task, metadata) {
  if (isTruthyMeta(metadata.reviewLoopFollowUp)) return 'review-follow-up';
  if (isTruthyMeta(metadata.isInvestigation)) return 'investigation';
  if (isRecoveryTask(task)) return 'recovery';
  return null;
}

function collectRecoveryEvidence(state, tasks, receipt) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const seen = new Set();
  const rows = [];
  const byApp = new Map();
  for (const task of tasks) {
    const metadata = task.metadata || {};
    const appId = metadata.app || metadata.taskApp;
    const kind = recoveryKind(task, metadata);
    if (!kind || !mayReadApp(state, appId) || seen.has(task.id)) continue;
    seen.add(task.id);
    const origin = metadata.recoveryOrigin;
    const affected = metadata.affectedTasks;
    const sourceTaskId = metadata.sourceTaskId || origin?.parentTaskId
      || (Array.isArray(affected) && affected.length === 1 && affected[0]) || null;
    const parent = byId.get(sourceTaskId)?.metadata;
    const parentType = parent?.analysisType || parent?.selfImprovementType;
    const type = (parent?.app || parent?.taskApp) === appId && typeof parentType === 'string' ? currentTaskTypeName(parentType) : null;
    const jobType = SELF_IMPROVEMENT_TASK_TYPES.includes(type) ? type : 'unknown';
    rows.push({ appId, taskId: task.id, status: task.status, kind, jobType, sourceTaskId,
      sourceAgentId: metadata.sourceAgentId || origin?.parentAgentId || null,
      blockedReason: metadata.blockedCategory || null });
    const summary = byApp.get(appId) || { total: 0, byKind: {}, byJobType: {}, completed: 0 };
    summary.total++;
    summary.byKind[kind] = (summary.byKind[kind] || 0) + 1;
    summary.byJobType[jobType] = (summary.byJobType[jobType] || 0) + 1;
    if (task.status === 'completed') summary.completed++;
    byApp.set(appId, summary);
  }
  receipt.recovery = rows.slice(-30);
  receipt.recoveryByApp = Object.fromEntries(byApp);
  receipt.recoveryRowsTruncated = rows.length > receipt.recovery.length;
}

const unavailableAppRow = appId => ({ appId, complete: false, blockers: ['app-unavailable-or-not-granted'], pullRequests: [], issues: [] });

// A handled wait is expected degradation, not an error: note it once per
// credential on stdout and mark the row so the next scan retries it.
function recordHandledWait(app, err, ghScan) {
  const aborted = isAbort(err);
  const credentialKey = aborted ? 'abort' : ghScan.keys.get(app.id) ?? '';
  if (aborted) ghScan.aborted = err;
  else ghScan.limited.set(credentialKey, err);
  if (!ghScan.noted.has(credentialKey)) {
    ghScan.noted.add(credentialKey);
    if (aborted) console.log(`🛑 Development watchdog scan cancelled at app ${app.id}; remaining apps skipped`);
    else console.log(`⏳ Development watchdog deferred apps sharing app ${app.id}'s GitHub credential until ${err.retryAt ? new Date(err.retryAt).toISOString() : 'the quota resets'}`);
  }
  if (aborted) return { appId: app.id, complete: false, blockers: ['source-unavailable'], detail: 'scan cancelled', pullRequests: [], issues: [] };
  return { appId: app.id, complete: false, blockers: ['gh-rate-limited'], retryAt: err.retryAt ?? null, pullRequests: [], issues: [] };
}

async function inspectAppOrRecordFailure(app, work, ghScan) {
  try { return await inspectApp(app, work.allTasks, work.localReviewTasks, work.activeAgentTaskIds, ghScan, work.ownershipIndex); }
  catch (err) {
    if (isQuotaWait(err) || isAbort(err)) return recordHandledWait(app, err, ghScan);
    const { redactCliDetail } = await import('./perpetualWork.js');
    const detail = redactCliDetail(String(err?.message || '').split('\n')[0]);
    console.error(`❌ Development watchdog could not inspect app ${app.id}: ${detail ?? 'no error message'}`);
    return { appId: app.id, complete: false, blockers: ['source-unavailable'], detail, pullRequests: [], issues: [] };
  }
}

async function scanApp({ state, appId, apps, work, receipt, dryRun, ghScan }) {
  const app = apps.find(item => item.id === appId);
  if (!app || !mayReadApp(state, appId)) { receipt.apps.push(unavailableAppRow(appId)); return; }
  const row = await inspectAppOrRecordFailure(app, work, ghScan);
  if (row.complete && !dryRun && !work.peers.blockers.length && mayCreateTasksForApp(state, appId)) {
    await retireTerminalReviewFollowUps(app, row).catch(err => {
      console.error(`❌ Development watchdog could not retire a completed PR follow-up: ${err.message}`);
    });
  }
  receipt.apps.push(row);
}

async function scanMaintainedApps({ state, role, receipt, dryRun }) {
  const work = await collectActiveWork(state);
  collectRecoveryEvidence(state, work.tasks, receipt);
  receipt.blockers.push(...work.peers.blockers);
  const { getActiveApps } = await import('./apps.js');
  const apps = await getActiveApps();
  const ghScan = createGhScan();
  for (const appId of role.appIds) await scanApp({ state, appId, apps, work, receipt, dryRun, ghScan });
  receipt.complete = !work.peers.blockers.length && receipt.apps.every(app => app.complete);
}

function stampFirstObserved(receipt, prior) {
  const firstSeen = new Map((prior?.apps || []).flatMap(app => (app.pullRequests || []).map(pr => [`${app.appId}:${pr.number}`, pr.firstObservedAt || prior.checkedAt])));
  for (const app of receipt.apps) for (const pr of app.pullRequests) pr.firstObservedAt = firstSeen.get(`${app.appId}:${pr.number}`) || receipt.checkedAt;
}

function persistReceipt(receipt, policyKey) {
  return withStateLock(async () => {
    const current = await loadState();
    current.developmentWatchdog = { policyKey, latest: receipt };
    await saveState(current);
  }, 'persistReceipt');
}

async function scan({ dryRun = false } = {}) {
  const state = await loadState();
  const role = normalizePersistentMindMaintainer(state.config?.persistentMindMaintainer);
  const prior = state.developmentWatchdog?.latest;
  const policyKey = JSON.stringify([role, normalizePersistentMindCapabilities(state.config?.persistentMindCapabilities)]);
  const cached = dryRun ? null : freshCachedReceipt(state, policyKey, role);
  if (cached) return cached;
  const receipt = { schemaVersion: 1, id: randomUUID(), checkedAt: new Date().toISOString(), dryRun,
    complete: true, blockers: [], apps: [], recovery: [] };
  // Rehearsal may inspect the saved scope with the live role off. This view
  // is never written, and dryRun still bypasses all retirement.
  const previewState = dryRun && !role.enabled
    ? { ...state, config: { ...state.config, persistentMindMaintainer: { ...role, enabled: true } } }
    : state;
  if (!role.appIds.some(id => mayReadApp(previewState, id))) {
    receipt.complete = false;
    receipt.blockers.push('no-readable-maintainer-scope');
    receipt.apps = role.appIds.map(unavailableAppRow);
  } else await scanMaintainedApps({ state: previewState, role, receipt, dryRun });
  stampFirstObserved(receipt, prior);
  if (!dryRun && role.enabled) await persistReceipt(receipt, policyKey);
  return receipt;
}

/** The saved receipt while it is within the role's interval, otherwise a new scan. A dry run always scans and never saves. */
export function runDevelopmentWatchdog(options = {}) {
  return queueScan(() => scan(options));
}
