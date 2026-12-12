/** Agent-free maintenance scans. Receipts live with the existing CoS runtime state. */
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { randomUUID } from 'node:crypto';
import { loadState, saveState, withStateLock, isImprovementEnabled } from './cos/cosState.js';
import { normalizePersistentMindMaintainer } from '../lib/persistent/persistentMindMaintainer.js';
import { normalizePersistentMindCapabilities } from '../lib/persistent/persistentMindCapabilities.js';
import { getDomainMode } from '../lib/domainAutonomy.js';
import { DEVELOPMENT_ACTIVE_STATUSES, sameDevelopmentWork } from '../lib/developmentWorkIdentity.js';
import { safeJSONParse } from '../lib/jsonIo.js';
import { isUpstreamOwner, UPSTREAM_OWNER } from '../lib/gitRemote.js';
import { cosEvents } from './cos/cosEvents.js';
import { execGit } from '../lib/execGit.js';
import { isTruthyMeta } from '../lib/metadataFlags.js';
import { currentTaskTypeName, SELF_IMPROVEMENT_TASK_TYPES } from '../lib/scheduledTaskTypes.js';
import { isRecoveryTask } from './recoveryTasks.js';

const queueScan = createFileWriteQueue();
const ACTIVE_AGENT_STATUSES = new Set(['running', 'queued', 'finalizing', 'paused']);
const tasksFrom = data => [...data.user.tasks, ...data.cos.tasks];
const ownershipTask = (app, pr) => ({ metadata: { app: app.id, reviewLoopPRUrl: pr.url } });
const parseGithubJson = value => safeJSONParse(value, null, { allowArray: false });
const forgeAccountFor = (target, app) => isUpstreamOwner(target?.fullName) ? UPSTREAM_OWNER : app.forgeAccount;
// Claude Code sessions (desktop, CLI, cloud) push from `claude/<name>` branches
// and drive their own PR to merge. PortOS never creates that prefix, so a
// watchdog coordinator there would only race the live session.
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
  for (const agent of agents) {
    const task = tasks.find(item => item.id === agent.taskId);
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

/** True when the grant, pause flag or CoS execute mode no longer permits queuing work for the app. */
const authorityLost = (state, appId) =>
  !mayCreateTasksForApp(state, appId) || state.paused || getDomainMode(state.config, 'cos') !== 'execute';

/** Latest bounded receipt; this read never refreshes, queues or invokes a model. */
export async function readDevelopmentWatchdogSnapshot() {
  return (await loadState()).developmentWatchdog?.latest || null;
}

async function participatingPeerTasks() {
  const { getPeers } = await import('./instances.js');
  const { peerFetch } = await import('../lib/peerHttpClient.js');
  const { peerBaseUrl } = await import('../lib/peerUrl.js');
  const { peerCosTasksSchema } = await import('../lib/peerSyncValidation.js');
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

async function inspectApp(app, tasks, localReviewTasks = [], activeAgentTaskIds = new Set()) {
  const { resolveAppForgeTarget } = await import('../lib/workTracker.js');
  const { listAppPullRequests } = await import('./appPullRequests.js');
  const { detectActionableWork, listConfiguredForgeIssues, issueNumberFromRef } = await import('./perpetualWork.js');
  const { resolveClaimWorkMetadata } = await import('./cos/cosTaskClaimWork.js');
  const { execGh } = await import('./github/github.js');
  const { resolveForgeExecOptions } = await import('./forgeExecOptions.js');
  const { createGithubActorTrust } = await import('./forgeActorTrust.js');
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
  const login = (await execGh(['api', 'user', '--hostname', target.apiHost, '--jq', '.login'], undefined, exec)).trim();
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
  const active = tasks.filter(task => DEVELOPMENT_ACTIVE_STATUSES.has(task.status));
  row.pullRequests = await mapBatched(prs.pullRequests, FORGE_LOOKUP_BATCH, async pr => {
    const owner = active.find(task => sameDevelopmentWork(task, ownershipTask(app, pr)));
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
      else if (Date.now() - updatedAt < PR_QUIET_WINDOW_MS) disposition = 'recently-active';
    }
    return { number: pr.number, headSha: pr.headSha, fingerprint: JSON.stringify([pr.headSha, pr.reviewDecision, pr.mergeStateStatus, pr.checks, pr.labels]), disposition, taskId: owner?.id || null,
      reason: owner?.metadata?.blockedCategory || (disposition === 'unknown' ? unknownReason : null), url: pr.url, headBranch: pr.headBranch, forkHead: pr.forkHead };
  });
  if (localReviewTasks.length) {
    const { getPullRequestState } = await import('./github/github.js');
    const openNumbers = new Set(row.pullRequests.map(pr => Number(pr.number)));
    const candidates = localReviewTasks.filter(task => ['pending', 'blocked'].includes(task.status)
      && task.metadata?.app === app.id && !activeAgentTaskIds.has(task.id))
      .map(task => ({ task, number: reviewFollowUpPrNumber(task, target) }))
      .filter(candidate => candidate.number && !openNumbers.has(candidate.number));
    const uniqueNumbers = [...new Set(candidates.map(candidate => candidate.number))];
    const fetchedStates = await mapBatched(uniqueNumbers, FORGE_LOOKUP_BATCH, async number => [
      number,
      await getPullRequestState(String(number), { cwd: app.repoPath, env: exec.env }).catch(() => null),
    ]);
    const states = new Map(fetchedStates);
    for (const candidate of candidates) {
      const state = states.get(candidate.number);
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
    const owner = active.find(task => sameDevelopmentWork(task, candidate));
    const hasBranch = externalClaims.has(issue.number);
    row.issues.push({ number: Number(item.ref), disposition: owner ? 'actively-owned' : hasBranch || labels.includes('in-progress') ? 'external-claim' : labels.includes('blocked') ? 'blocked' : candidates.has(item.ref) ? 'eligible' : 'excluded-or-unselected', taskId: owner?.id || null });
  }
  row.complete = true;
  return row;
}

async function retireTerminalReviewFollowUps(app, row) {
  if (!row.terminalReviewFollowUps?.length) return;
  const { updateTask } = await import('./cos/cosTaskStore.js');
  for (const followUp of row.terminalReviewFollowUps) {
    const current = await loadState();
    if (!mayCreateTasksForApp(current, app.id)) return;
    const hasAgent = Object.values(current.agents || {}).some(agent => agent.taskId === followUp.taskId
      && ACTIVE_AGENT_STATUSES.has(agent.status));
    if (hasAgent) continue;
    const reason = followUp.prState === 'MERGED' ? 'pull-request-merged-before-follow-up' : 'pull-request-closed-before-follow-up';
    const result = await updateTask(followUp.taskId, {
      status: 'completed', metadata: { reviewLoopRetiredReason: reason },
    }, 'internal', { expectedStatus: followUp.status, suppressDequeue: true });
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

async function dispatch(app, decision) {
  // Refresh grant, pause and ownership through the durable queue immediately
  // before a write. The queue's shared work-key admission is authoritative.
  const current = await loadState();
  if (authorityLost(current, app.id)) return { reason: 'authority-changed' };
  const { resolveAutonomyBudget } = await import('./cos/cosTaskGenerator.js');
  const budget = await resolveAutonomyBudget(current, Object.values(current.agents || {}).filter(a => a.status === 'running'));
  if (budget.cosAutonomyMode !== 'execute' || budget.autonomousActionsRemaining <= 0) return { reason: 'autonomy-budget' };
  const { getAllTasks, addTask } = await import('./cos/cosTaskStore.js');
  const peers = await participatingPeerTasks();
  if (peers.blockers.length) return { reason: 'peer-ownership-unknown' };
  const agents = Object.values(current.agents || {}).filter(a => ACTIVE_AGENT_STATUSES.has(a.status));
  const liveTasks = withActiveAgentOwnership(tasksFrom(await getAllTasks()), peers.tasks, agents);
  const queued = liveTasks.filter(t => t.status === 'pending');
  const project = a => (a.metadata?.app || a.metadata?.taskApp) === app.id;
  if (agents.length + queued.length >= (current.config.maxConcurrentAgents || 1)
    || agents.filter(project).length + queued.filter(project).length >= (current.config.maxConcurrentAgentsPerProject || current.config.maxConcurrentAgents || 1)) return { reason: 'capacity-changed' };
  const fresh = await inspectApp(app, liveTasks);
  const item = decision.kind === 'pr'
    ? fresh.pullRequests.find(row => row.number === decision.number)
    : fresh.issues.find(row => row.disposition === 'eligible');
  if (!fresh.complete || item?.disposition !== 'eligible' || (decision.kind === 'pr' && item.headSha !== decision.headSha)) return { reason: 'evidence-changed' };
  if (decision.kind === 'issue') {
    if (!isImprovementEnabled(current)) return { reason: 'improvement-disabled' };
    const taskSchedule = await import('./taskSchedule.js');
    // The opt-in maintainer supplies the initiation cadence, including for a
    // manual-start perpetual drain. Reuse its continuation gate to preserve
    // enablement, parks, failure backoff and run-after dependencies without
    // clearing brakes or changing the operator's autoStart setting.
    const readiness = await taskSchedule.shouldContinuePerpetualDrain('claim-issue', app.id);
    if (!readiness.shouldRun) return { reason: readiness.reason };
    const requests = await taskSchedule.getOnDemandRequests();
    if (requests.some(request => request.appId === app.id && ['claim-issue', 'claim-work'].includes(request.taskType))) return { reason: 'claim-already-requested' };
    const candidate = { metadata: { app: app.id, claimFlow: true } };
    const owner = liveTasks.find(task => DEVELOPMENT_ACTIVE_STATUSES.has(task.status) && sameDevelopmentWork(task, candidate));
    if (owner) return { taskId: owner.id, duplicate: true };
    const { prepareManagedAppImprovementTask, recordDeferredPerpetualDispatch } = await import('./cos/cosImprovementTasks.js');
    const prepared = await prepareManagedAppImprovementTask('claim-issue', app, current);
    if (!prepared.task) return { reason: 'claim-schedule-no-work' };
    const finalState = await loadState();
    if (authorityLost(finalState, app.id) || !isImprovementEnabled(finalState)) return { reason: 'authority-changed' };
    const task = await addTask({ ...prepared.task, metadata: { ...prepared.task.metadata,
      developmentWatchdog: true, dispatchProvenance: 'development-watchdog' } }, 'internal', { raw: true, suppressDequeue: true });
    if (!task.duplicate) {
      await recordDeferredPerpetualDispatch(prepared.pendingPerpetualDispatch, taskSchedule);
      await taskSchedule.recordExecution('task:claim-issue', app.id);
      cosEvents.emit('cos:dequeue-requested');
    }
    return { taskId: task.id, duplicate: !!task.duplicate };
  }
  const { resolveAppForgeTarget } = await import('../lib/workTracker.js');
  const { target } = await resolveAppForgeTarget(app);
  const { resolveForgeExecOptions } = await import('./forgeExecOptions.js');
  const exec = await resolveForgeExecOptions(app.repoPath, { forgeAccount: forgeAccountFor(target, app) });
  const { execGh } = await import('./github/github.js');
  const { parseBlockingIssueNumbers } = await import('./blockedIssueReconcile.js');
  const body = await execGh([decision.kind === 'pr' ? 'pr' : 'issue', 'view', String(item.number), '--repo', target.repoSpec, '--json', 'body'], undefined, exec)
    .then(parseGithubJson).catch(() => null);
  if (!body || typeof body.body !== 'string') return { reason: 'forge-read-failed' };
  const blockingNumbers = parseBlockingIssueNumbers(body.body);
  const dependencies = await mapBatched(blockingNumbers, FORGE_LOOKUP_BATCH, number =>
    execGh(['issue', 'view', String(number), '--repo', target.repoSpec, '--json', 'state'], undefined, exec)
      .then(parseGithubJson).catch(() => null),
  );
  for (const dependency of dependencies) {
    if (!dependency || typeof dependency.state !== 'string') return { reason: 'dependency-read-failed' };
    if (dependency.state !== 'CLOSED') return { reason: 'open-dependency' };
  }
  const finalState = await loadState();
  if (authorityLost(finalState, app.id)) return { reason: 'authority-changed' };
  const { resolveReviewLoopOptions } = await import('./codeReview.js');
  const { claimSafeReviewers } = await import('../lib/reviewerConfig.js');
  const options = await resolveReviewLoopOptions({});
  const reviewers = claimSafeReviewers(options.reviewers, options.usernames);
  const { spawnReviewLoopFollowUp } = await import('./agent/agentWorktreeCleanup.js');
  const task = await spawnReviewLoopFollowUp({ originalAgentId: null,
    originalTask: { id: `watchdog-${randomUUID()}`, description: `Resolve PR #${item.number}`, metadata: { app: app.id } },
    prUrl: item.url, prBranch: item.headBranch, forkHead: item.forkHead, sourceWorkspace: app.repoPath,
    prCompletion: 'review-then-merge', ...options, reviewers, optionalReviewers: (options.optionalReviewers || []).filter(r => r !== 'copilot'), dispatch: 'queue' });
  return task ? { taskId: task.id, duplicate: !!task.duplicate } : { reason: 'queue-unavailable' };
}

/** The previous receipt while it is still within the cadence of an unchanged policy. */
function freshCachedReceipt(state, policyKey, role, { dryRun, force }) {
  const prior = state.developmentWatchdog?.latest;
  if (dryRun || force || !prior || state.developmentWatchdog?.policyKey !== policyKey) return null;
  return Date.now() - Date.parse(prior.checkedAt) < role.intervalMinutes * 60000 ? prior : null;
}

/** Local, participating-peer and live-agent ownership that capacity and dispositions are measured against. */
async function collectActiveWork(state) {
  const { getAllTasks } = await import('./cos/cosTaskStore.js');
  const taskSources = await getAllTasks();
  const tasks = tasksFrom(taskSources);
  const peers = await participatingPeerTasks();
  // Include finalization and queued ownership, not only live subprocesses.
  const activeAgents = Object.values(state.agents || {}).filter(agent => ACTIVE_AGENT_STATUSES.has(agent.status));
  const allTasks = withActiveAgentOwnership(tasks, peers.tasks, activeAgents);
  const activeAgentTaskIds = new Set([
    ...activeAgents.map(agent => agent.taskId),
    ...allTasks.filter(task => ['queued', 'running', 'in_progress', 'finalizing', 'paused'].includes(task.status)).map(task => task.id),
  ].filter(Boolean));
  return {
    tasks, allTasks, peers, activeAgents, activeAgentTaskIds,
    localReviewTasks: taskSources.cos?.tasks || [],
    queued: tasks.filter(task => ['pending', 'in_progress'].includes(task.status)),
  };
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

async function inspectAppOrRecordFailure(app, work) {
  try { return await inspectApp(app, work.allTasks, work.localReviewTasks, work.activeAgentTaskIds); }
  catch (err) {
    const { redactCliDetail } = await import('./perpetualWork.js');
    const detail = redactCliDetail(String(err?.message || '').split('\n')[0]);
    console.error(`❌ Development watchdog could not inspect app ${app.id}: ${detail ?? 'no error message'}`);
    return { appId: app.id, complete: false, blockers: ['source-unavailable'], detail, pullRequests: [], issues: [] };
  }
}

/** A PR already dispatched for this exact evidence waits for the evidence to change. */
function withholdUnchangedDispatches(dispatches, appId, row) {
  for (const pr of row.pullRequests) {
    const previous = dispatches?.[`${appId}:pr:${pr.number}`];
    if (pr.disposition === 'eligible' && previous?.fingerprint === pr.fingerprint) {
      pr.disposition = 'blocked'; pr.reason = 'unchanged-after-dispatch'; pr.taskId = previous.taskId;
    }
  }
}

function projectCapacity(state, appId, work, availableSlots) {
  const projectCount = work.activeAgents.filter(a => (a.metadata?.app || a.metadata?.taskApp) === appId).length
    + work.queued.filter(t => t.metadata?.app === appId && t.status === 'pending').length;
  return Math.min(availableSlots, Math.max(0, (state.config.maxConcurrentAgentsPerProject || state.config.maxConcurrentAgents || 1) - projectCount));
}

/**
 * Eligible PRs plus at most one unpinned issue batch: issue selection belongs
 * to the scheduled claim coordinator, one batch per repository with its
 * configured swarm/model routing.
 */
function dispatchCandidates(row) {
  const prs = row.pullRequests.filter(pr => pr.disposition === 'eligible').map(pr => ({ ...pr, kind: 'pr' }));
  const issueBatch = row.issues.some(issue => issue.disposition === 'eligible')
    ? [{ kind: 'issue', number: null, disposition: 'eligible' }] : [];
  return [...prs, ...issueBatch];
}

const dispatchOutcome = outcome => !outcome.taskId ? 'deferred' : outcome.duplicate ? 'already-owned' : 'queued';

async function decideDispatch(app, item, capacity, dryRun) {
  const decision = { appId: app.id, kind: item.kind, number: item.number, headSha: item.headSha || null, fingerprint: item.fingerprint || null,
    outcome: capacity <= 0 ? 'capacity-full' : dryRun ? 'would-queue' : 'pending' };
  if (capacity <= 0 || dryRun) return decision;
  let outcome;
  try { outcome = await dispatch(app, item); } catch (err) { console.error(`❌ Development watchdog dispatch failed: ${err.message}`); outcome = { reason: 'dispatch-source-unavailable' }; }
  return Object.assign(decision, outcome, { outcome: dispatchOutcome(outcome) });
}

async function dispatchEligibleItems({ app, row, capacity, dryRun, receipt, previewBlocked }) {
  for (const item of dispatchCandidates(row)) {
    const decision = previewBlocked
      ? { appId: app.id, kind: item.kind, number: item.number, outcome: 'deferred', reason: 'task-grant-or-execution-unavailable' }
      : await decideDispatch(app, item, capacity, dryRun);
    receipt.decisions.push(decision);
    if (decision.taskId && item.kind === 'pr') {
      const record = row.pullRequests.find(record => record.number === item.number);
      record.disposition = 'queued-for-resolution'; record.taskId = decision.taskId;
    }
    if (capacity > 0 && ['would-queue', 'queued'].includes(decision.outcome)) { capacity--; receipt.availableSlots--; }
  }
}

async function scanApp({ state, appId, apps, work, receipt, dryRun }) {
  const app = apps.find(item => item.id === appId);
  if (!app || !mayReadApp(state, appId)) { receipt.apps.push(unavailableAppRow(appId)); return; }
  const row = await inspectAppOrRecordFailure(app, work);
  const peerOwnershipKnown = !work.peers.blockers.length;
  if (row.complete && !dryRun && peerOwnershipKnown && mayCreateTasksForApp(state, appId)) {
    await retireTerminalReviewFollowUps(app, row).catch(err => {
      console.error(`❌ Development watchdog could not retire a completed PR follow-up: ${err.message}`);
    });
  }
  withholdUnchangedDispatches(state.developmentWatchdog?.dispatches, appId, row);
  receipt.apps.push(row);
  if (!row.complete || !peerOwnershipKnown) return;
  await dispatchEligibleItems({ app, row, capacity: projectCapacity(state, appId, work, receipt.availableSlots), dryRun, receipt, previewBlocked: dryRun && authorityLost(state, appId) });
}

async function scanMaintainedApps({ state, role, receipt, dryRun }) {
  const work = await collectActiveWork(state);
  const pending = work.queued.filter(t => t.status === 'pending').length;
  receipt.availableSlots = Math.max(0, (state.config.maxConcurrentAgents || 1) - work.activeAgents.length - pending);
  collectRecoveryEvidence(state, work.tasks, receipt);
  receipt.blockers.push(...work.peers.blockers);
  const { getActiveApps } = await import('./apps.js');
  const apps = await getActiveApps();
  for (const appId of role.appIds) await scanApp({ state, appId, apps, work, receipt, dryRun });
  receipt.complete = !work.peers.blockers.length && receipt.apps.every(app => app.complete);
}

function stampFirstObserved(receipt, prior) {
  const firstSeen = new Map((prior?.apps || []).flatMap(app => (app.pullRequests || []).map(pr => [`${app.appId}:${pr.number}`, pr.firstObservedAt || prior.checkedAt])));
  for (const app of receipt.apps) for (const pr of app.pullRequests) pr.firstObservedAt = firstSeen.get(`${app.appId}:${pr.number}`) || receipt.checkedAt;
}

function receiptCounts(receipt) {
  return {
    dispatched: receipt.decisions.filter(d => d.outcome === 'queued').length,
    ownedSkips: receipt.apps.reduce((n, app) => n + [...app.pullRequests, ...app.issues].filter(item => ['actively-owned', 'external-claim'].includes(item.disposition)).length, 0),
    duplicateAdmissionsPrevented: receipt.decisions.filter(d => d.duplicate).length,
    deferred: receipt.decisions.filter(d => ['deferred', 'capacity-full'].includes(d.outcome)).length + receipt.apps.reduce((n, app) => n + app.pullRequests.filter(pr => pr.disposition === 'recently-active').length, 0),
    deterministicActions: 0,
    modelCalls: 0,
  };
}

function persistReceipt(receipt, policyKey) {
  return withStateLock(async () => {
    const current = await loadState();
    const dispatches = { ...current.developmentWatchdog?.dispatches };
    for (const decision of receipt.decisions) if (decision.kind === 'pr' && decision.outcome === 'queued') {
      dispatches[`${decision.appId}:pr:${decision.number}`] = { fingerprint: decision.fingerprint, taskId: decision.taskId };
    }
    // Retain only still-open scoped work; an incomplete scan cannot erase the
    // previous hold. Bound the ledger independently from the receipt history.
    for (const app of receipt.apps) if (app.complete) {
      for (const key of Object.keys(dispatches)) if (key.startsWith(`${app.appId}:pr:`)
        && !app.pullRequests.some(pr => key === `${app.appId}:pr:${pr.number}`)) delete dispatches[key];
    }
    current.developmentWatchdog = { policyKey, dispatches: Object.fromEntries(Object.entries(dispatches).slice(-1000)), latest: receipt, history: [...(current.developmentWatchdog?.history || []), receipt].slice(-24) };
    await saveState(current);
  }, 'persistReceipt');
}

async function scan({ dryRun = false, force = false, source = 'scheduled' } = {}) {
  const state = await loadState();
  const role = normalizePersistentMindMaintainer(state.config?.persistentMindMaintainer);
  const prior = state.developmentWatchdog?.latest;
  const policyKey = JSON.stringify([role, normalizePersistentMindCapabilities(state.config?.persistentMindCapabilities), state.paused, getDomainMode(state.config, 'cos')]);
  const cached = freshCachedReceipt(state, policyKey, role, { dryRun, force });
  if (cached) return cached;
  const receipt = { schemaVersion: 1, id: randomUUID(), checkedAt: new Date().toISOString(), source, dryRun,
    complete: true, availableSlots: 0, blockers: [], apps: [], decisions: [], recovery: [] };
  // Rehearsal may inspect the saved scope with the live role off. This view
  // is never written, and dryRun still bypasses all dispatch/retirement.
  const previewState = dryRun && !role.enabled
    ? { ...state, config: { ...state.config, persistentMindMaintainer: { ...role, enabled: true } } }
    : state;
  if (!role.enabled && !dryRun) receipt.blockers.push('maintainer-disabled');
  else if (!role.appIds.some(id => mayReadApp(previewState, id))) {
    receipt.complete = false;
    receipt.blockers.push('no-readable-maintainer-scope');
    receipt.apps = role.appIds.map(unavailableAppRow);
  } else await scanMaintainedApps({ state: previewState, role, receipt, dryRun });
  stampFirstObserved(receipt, prior);
  receipt.counts = receiptCounts(receipt);
  if (!dryRun && (role.enabled || prior)) await persistReceipt(receipt, policyKey);
  return receipt;
}

/** All invocation paths share one scan; queue admission survives restart. Dry runs never persist. */
export function runDevelopmentWatchdog(options = {}) {
  return queueScan(() => scan(options));
}
