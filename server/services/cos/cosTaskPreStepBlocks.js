/** Resolve deterministic CoS preflight outcomes and render their task prompts. */

import { prStaysOpen } from '../../lib/prDisposition.js';
import { FORGE_MAINTENANCE_VERSION } from '../../lib/forgeMaintenanceTasks.js';
import { reviewerConfigMetadata } from '../../lib/cos/cosTaskMetadata.js';
import { resolveClaimReviewerConfig } from '../../lib/reviewerConfig.js';
import { emitLog } from './cosEvents.js';
import { getActiveApps } from '../apps.js';
import { getCodeReviewDefaults } from '../codeReview.js';
import { preflightClaimReviewers } from '../claimReviewerPreflight.js';
import { applyAppPlaceholders } from '../../lib/appPromptPlaceholders.js';
import { prWatcherTargetsMetadata } from '../prWatcherCompletion.js';
import { appendReviewerEffortBlock, appendReviewerMaxRoundsBlock, buildLocalReviewerInstructions } from './cosTaskPrompts.js';
import { resolveAppWorkTracker, githubApiHost } from '../../lib/workTracker.js';
import { getOriginInfo } from '../../lib/gitRemote.js';
import { listProviders } from '../provider/providers.js';
import {
  resolveIssueAuthorFilterBlock, resolveIssueCandidateListBlock, resolveIssueExcludeLabelsBlock,
  resolveIssueMinAgeRuleBlock, resolveSwarmBlock,
} from './cosForgeClaimTemplates.js';
import { resolveReconcileDrainGate } from './cosPerpetualDrainGates.js';

export {
  resolveIssueAuthorFilterBlock, resolveIssueCandidateListBlock, resolveIssueExcludeLabelsBlock,
  resolveIssueMinAgeRuleBlock, resolveReconcileDrainGate, resolveSwarmBlock,
};
export { applyReleaseOptions, buildPlanConstraintBlock } from './cosForgeClaimTemplates.js';
export { applyPerpetualDrainCap } from './cosPerpetualDrainGates.js';
export { resolveBranchReconcileBlock } from './cosBranchReconcilePreflight.js';

// Preflight services import CoS orchestration. Load them at the point of use to avoid cycles.

/**
 * repo-sync deterministic pre-step: run the Tier-1 sync sweep (services/repoSync.js)
 * over every managed app's checkout — or, in the per-app lane, over just that
 * app's — and decide whether the coordinator agent is needed at all.
 *
 * This is the whole point of the task type: the sweep is what actually gets the
 * machine back in sync (push/fast-forward/return-to-default/prune/drop-redundant
 * -stashes), and it runs with NO provider call. The agent is dispatched only for
 * what the sweep refused to do — a mid-flight merge or rebase, uncommitted work,
 * a diverged branch, unpushed commits with no PR, a stash it could not prove
 * redundant — or, under `verifyMode: 'when-changed'` (the default), to
 * double-check a run that actually mutated something. A sweep that finds every
 * repo already in the target state dispatches nothing.
 *
 * Returns `{ skip: true }` for every no-dispatch path (the sweep still ran and is
 * logged), or `{ skip: false, block }` carrying `{repoSyncReport}`. Empty block
 * for every non-repo-sync type.
 */
export async function resolveRepoSyncBlock(app, taskType, metadata) {
  if (taskType !== 'repo-sync') return { skip: false, block: '' };
  const {
    REPO_SYNC_ACTION_KEYS, syncRepos, resolveSyncTargets, summarizeSync,
    shouldDispatchVerifier, formatRepoSyncReport, formatWithheldSweepReport
  } = await import('../repoSync.js');
  const { getActiveAgentIds, isTruthyMeta } = await import('../agent/agentState.js');

  // Action toggles were merged (global → per-app override) + value-constrained by
  // sanitizeTaskMetadata into `metadata`. Only keys actually present are carried,
  // so an absent one keeps repoSync's own opt-out default rather than becoming
  // `undefined` (which `actionOn` reads as ON — right answer, wrong reason).
  const actions = Object.fromEntries(
    REPO_SYNC_ACTION_KEYS.filter((key) => metadata[key] !== undefined).map((key) => [key, metadata[key]])
  );

  // `null` means the registry read FAILED, which is not "no apps" — sweeping
  // nothing and reporting a clean machine would be a lie. Skip and let the next
  // run retry (same treatment the on-demand engine gives an unreadable registry).
  const apps = app ? [app] : await getActiveApps().catch(() => null);
  if (!apps) {
    emitLog('warn', `🔄 repo-sync skipped — the app registry could not be read`, { analysisType: taskType });
    return { skip: true };
  }
  // Both lanes resolve through the same helper, so a repo-less app, an opt-out,
  // and the per-app action overrides behave identically whether the run named an
  // app or swept the install.
  const targets = resolveSyncTargets(apps, actions);
  if (!targets.length) {
    emitLog('info', `🔄 repo-sync: no managed repositories to sweep`, { analysisType: taskType });
    return { skip: true };
  }

  // `requireApproval` means "no unattended action until a human says go" — and
  // this sweep IS action: it pushes, checks out, fast-forwards, drops stashes,
  // and deletes worktrees. Running it here to build the agent's report would
  // perform every one of those BEFORE the approval gate downstream ever sees the
  // task. So withhold it and hand the agent the job instead; it runs only once
  // the task has been approved and dispatched.
  if (isTruthyMeta(metadata.requireApproval)) {
    emitLog('info', `🔄 repo-sync: deterministic sweep withheld — this task requires approval`, { analysisType: taskType });
    return { skip: false, block: formatWithheldSweepReport(targets) };
  }

  const results = await syncRepos(targets, { activeAgentIds: new Set(getActiveAgentIds()) })
    .catch((err) => {
      emitLog('warn', `repo-sync sweep failed: ${err.message}`, { analysisType: taskType });
      return null;
    });
  // A sweep that threw outright is transient (a git/gh blip) — skip so the next
  // run retries, rather than dispatching an agent against a report we don't have.
  if (!results) return { skip: true };

  const summary = summarizeSync(results);
  emitLog('info', `🔄 repo-sync swept ${summary.repos} repo(s): ${summary.actionCount} action(s) applied, ${summary.escalationCount} item(s) need judgment`, { analysisType: taskType });

  const verdict = shouldDispatchVerifier(summary, metadata.verifyMode);
  if (!verdict.dispatch) {
    emitLog('info', `🔄 repo-sync: ${verdict.reason} — no agent dispatched`, { analysisType: taskType });
    return { skip: true };
  }
  emitLog('info', `🔄 repo-sync dispatching coordinator: ${verdict.reason}`, { analysisType: taskType });
  return { skip: false, block: formatRepoSyncReport(results, { verifyReason: verdict.reason }) };
}

/**
 * issue-reconcile deterministic pre-step — scan the app's forge repo (GitHub via
 * `gh`, GitLab via `glab`, or JIRA when explicitly configured) for ZOMBIE issues
 * (open + in-progress yet PR/MR merged with no live claim) and hand the set to
 * the coordinator. Same perpetual-drain shape as branch-reconcile. Returns
 * `{ skip }` for every no-dispatch path, or `{ skip: false, block }` with
 * `{zombieIssues}`. Empty block for every non-issue-reconcile type.
 */
export async function resolveIssueReconcileBlock(app, taskType, metadata, taskSchedule) {
  if (taskType !== 'issue-reconcile') return { skip: false, block: '' };
  const { reconcile, releaseAbandonedClaims, releaseClosedClaims, zombieSignature, formatZombiesForPrompt } = await import('../issueReconcile.js');
  const autoClose = metadata.autoClose !== false;
  // Routing mirrors resolveAppWorkTracker: JIRA is NEVER auto-selected from the
  // git host — it needs explicit per-app config.
  const wt = await resolveAppWorkTracker(app).catch(() => null);
  const jira = (wt?.resolved === 'jira' && app.jira?.enabled && app.jira?.instanceId && app.jira?.projectKey)
    ? { instanceId: app.jira.instanceId, projectKey: app.jira.projectKey }
    : null;
  // Pass the app itself, not just `jira`: the forge scan needs its `workTracker`
  // pin to reach a self-hosted github/gitlab whose hostname matches neither
  // auto-detection pattern (issue #3767).
  const result = await reconcile(app.repoPath, { jira, app }).catch((err) => {
    emitLog('warn', `issue-reconcile pre-step failed for ${app.name}: ${err.message}`, { appId: app.id });
    return null;
  });
  // null = unsupported remote OR transient failure → skip WITHOUT parking.
  if (!result) return { skip: true };
  // An abandoned volunteer claim needs no model to resolve — release it here and
  // now, before the zombie gate, so the `in-progress` marker the claim prompt and
  // the issue-watcher stamp always has a releaser (issue #6112). Failures are
  // logged inside and simply retried next pass.
  const releasedCount = await releaseAbandonedClaims(result.abandoned, {
    forge: result.forge, repoSpec: result.repoSpec, fullName: result.fullName, repoPath: app.repoPath,
  }).catch((err) => {
    emitLog('warn', `issue-reconcile could not release abandoned claims for ${app.name}: ${err.message}`, { appId: app.id });
    return 0;
  });
  if (releasedCount) {
    emitLog('info', `🔓 issue-reconcile ${app.name}: released ${releasedCount} abandoned claim(s) back to the queue`, { appId: app.id, analysisType: taskType });
  }
  // Closed issues still labeled `in-progress` (their claim PR merged) would be skipped by the
  // claim queue if reopened, so drop the marker. Label only; failures retry next pass.
  const releasedClosed = await releaseClosedClaims(result.closed, {
    forge: result.forge, repoSpec: result.repoSpec, fullName: result.fullName, repoPath: app.repoPath,
  }).catch((err) => {
    emitLog('warn', `issue-reconcile could not release closed claims for ${app.name}: ${err.message}`, { appId: app.id });
    return 0;
  });
  if (releasedClosed) {
    emitLog('info', `🔓 issue-reconcile ${app.name}: removed \`in-progress\` from ${releasedClosed} closed issue(s)`, { appId: app.id, analysisType: taskType });
  }
  // Also deterministic, also no model needed: an issue labeled `blocked` on a
  // genuine dependency (`Blocked by #N` convention — portos-file-issue skill)
  // whose blocker(s) have all since closed is unlabeled here, not gated behind
  // the zombie coordinator. gatherBlockedIssueState resolves its own forge
  // target and returns null for anything but GitHub/GitLab (JIRA included —
  // it has no equivalent scan), so no forge pre-check is needed here.
  const { gatherBlockedIssueState, unblockIssues } = await import('../blockedIssueReconcile.js');
  const blockedState = await gatherBlockedIssueState(app.repoPath, { app }).catch((err) => {
    emitLog('warn', `issue-reconcile could not scan blocked issues for ${app.name}: ${err.message}`, { appId: app.id });
    return null;
  });
  if (blockedState?.ready.length) {
    const unblockedCount = await unblockIssues(blockedState.ready, {
      forge: blockedState.forge, repoSpec: blockedState.repoSpec, fullName: blockedState.fullName, repoPath: app.repoPath,
    }).catch((err) => {
      emitLog('warn', `issue-reconcile could not unblock issues for ${app.name}: ${err.message}`, { appId: app.id });
      return 0;
    });
    if (unblockedCount) {
      emitLog('info', `🔓 issue-reconcile ${app.name}: removed the \`blocked\` label from ${unblockedCount} issue(s) whose dependency closed`, { appId: app.id, analysisType: taskType });
    }
  }
  if (result.stalled.length) {
    // In-progress issues with NO merged PR and NO live claim — a different stuck
    // state issue-reconcile deliberately does NOT auto-heal. Surface them.
    emitLog('info', `🧟 issue-reconcile ${app.name}: ${result.stalled.length} stalled in-progress issue(s) with no merged PR (left for human/branch-reconcile)`, { appId: app.id, analysisType: taskType });
  }
  if (result.reserved.length) {
    emitLog('info', `⏭️ issue-reconcile ${app.name}: ${result.reserved.length} reserved in-progress issue(s) with no assignee (a batch run's reservation — left alone until stale)`, { appId: app.id, analysisType: taskType });
  }
  if (result.zombies.length === 0) {
    await taskSchedule.parkPerpetual(taskType, app.id, { reason: 'no-zombie-issues', actionableCount: 0, signature: null });
    emitLog('info', `🧟 issue-reconcile parked for ${app.name}: no zombie issues`, { appId: app.id });
    return { skip: true };
  }
  if (result.forge === 'github') {
    const { screenForgeMaintenance } = await import('../forgeMaintenanceEvidence.js');
    const { execGh } = await import('../github/github.js');
    const { resolveForgeExecOptions } = await import('../forgeExecOptions.js');
    // The screening `gh api` reads hit the SAME private repo the poll just read,
    // so they need the same per-repo credential — ambient gh 404s on a repo owned
    // by another account and the whole dispatch is held every tick (#7540).
    const { cwd, env } = await resolveForgeExecOptions(app.repoPath, { forgeAccount: app.forgeAccount });
    const runGh = (args, timeoutMs) => execGh(args, timeoutMs, { cwd, env });
    const screened = await screenForgeMaintenance({
      records: result.zombies, kind: 'issue', host: result.repoSpec.split('/')[0],
      repoFullName: result.fullName, runGh,
    });
    if (!screened.ok) {
      emitLog(screened.code === 'maintenance-discussion-deferred' ? 'info' : 'warn', `issue-reconcile held: ${screened.code}`, { appId: app.id });
      return { skip: true };
    }
    const accepted = new Map(screened.records.map(record => [record.number, record]));
    result.zombies = result.zombies.filter(record => accepted.has(record.number)).map(record => ({ ...record, maintenanceEvidence: accepted.get(record.number).maintenanceEvidence }));
    if (screened.withheld?.length) emitLog('warn', `issue-reconcile held ${screened.withheld.length} discussion(s) while proceeding with screened issues`, { appId: app.id });
  }
  // Convergence guards — identical to branch-reconcile's (shared helper).
  const dispatch = await resolveReconcileDrainGate(taskSchedule, taskType, app, {
    signature: zombieSignature(result.zombies),
    actionableCount: result.zombies.length,
    label: '🧟 issue-reconcile',
    unit: 'zombie issue(s)'
  });
  if (!dispatch) return { skip: true };
  metadata.perpetual = true;
  metadata.forgeMaintenanceVersion = FORGE_MAINTENANCE_VERSION;
  const block = formatZombiesForPrompt(result.zombies, {
    fullName: result.fullName, forge: result.forge, autoClose,
    projectKey: jira?.projectKey, instanceId: jira?.instanceId,
  });
  emitLog('info', `🧟 issue-reconcile dispatching for ${app.name}: ${result.zombies.length} zombie issue(s) on ${result.forge}`, { appId: app.id, analysisType: taskType });
  return { skip: false, block };
}

/**
 * reference-watch: dynamically build {referenceData} — a Markdown chunk per ref
 * configured on the app + commits since lastReviewedSha. The check persists
 * status/lastError so a bad URL surfaces in the UI even when dispatch is
 * skipped. (The {trackerInstructions} half is shared with the other
 * tracker-filing types — see `resolveTrackerFilingBlock` in lib/workTracker.js,
 * applied by the caller in cosTaskGenerator.js.)
 *
 * Returns `{ skip }` when no ref produced reviewable commits, else
 * `{ skip: false, block }`. Empty block for every non-reference-watch type.
 */
export async function resolveReferenceWatchBlock(app, taskType) {
  if (taskType !== 'reference-watch') return { skip: false, block: '' };
  const refs = Array.isArray(app.referenceRepos) ? app.referenceRepos : [];
  if (refs.length === 0) {
    emitLog('info', `Skipping reference-watch for ${app.name}: no reference repos configured`, { appId: app.id });
    return { skip: true };
  }
  const referenceRepos = await import('../referenceRepos.js');
  const blocks = [];
  let anySuccessWithCommits = false;
  for (const ref of refs) {
    try {
      const snapshot = await referenceRepos.checkReferenceRepo(app.id, ref.id);
      if (snapshot.commitCount > 0) {
        blocks.push(referenceRepos.formatReferenceForPrompt(ref, snapshot));
        anySuccessWithCommits = true;
      }
    } catch (err) {
      emitLog('warn', `Reference check failed for ${ref.name}: ${err.message}`, { appId: app.id, refId: ref.id });
      blocks.push(`## Reference: ${ref.name}\n\n_Check failed: ${err.message}_`);
    }
  }
  // Don't burn an agent dispatch when there's nothing actionable — either every
  // ref is up-to-date OR every ref errored (its lastError already surfaced).
  if (!anySuccessWithCommits) {
    emitLog('info', `Skipping reference-watch for ${app.name}: no refs produced reviewable commits`, { appId: app.id });
    return { skip: true };
  }
  return { skip: false, block: blocks.join('\n\n---\n\n') };
}

/**
 * pr-watcher: poll the app's GitHub repo for newly actionable PRs against the
 * default branch, gated on authorship. The gh poll IS the cadence-bearing work,
 * so every no-dispatch path records execution before returning `{ skip }`.
 * Returns `{ skip: false, block, repoFullName, defaultBranch }` on dispatch
 * (injects {prData}/{repoFullName}/{defaultBranch}). Empty for other types.
 */
export async function resolvePrWatcherBlock(app, taskType, metadata, taskSchedule) {
  if (taskType !== 'pr-watcher') return { skip: false, block: '', repoFullName: '', defaultBranch: '' };
  const prWatcher = await import('../prWatcher.js');
  // Merge-only PRs are NOT drained here — `evaluateTasks` sweeps them every
  // cycle instead, so a disabled `pr-watcher` task can't strand them (see
  // `sweepPendingMergePrs`). This function owns only PR *discovery*.
  // prAuthorFilter was already merged + value-constrained into `metadata`.
  const authorFilter = metadata.prAuthorFilter === 'self' ? 'self' : 'trusted';
  const check = await prWatcher.checkPullRequests(app, {
    authorFilter,
    selfManagedPrAuthors: metadata.selfManagedPrAuthors,
    selfManagedPrStaleMinutes: metadata.selfManagedPrStaleMinutes,
  });
  const checkedAt = new Date().toISOString();
  // The gh poll IS the cadence-bearing work — a poll that dispatches nothing
  // still has to advance the interval, else a CUSTOM task re-polls every tick.
  const recordPoll = () => taskSchedule.recordExecution(taskType, app.id);

  if (!check.ok) {
    await prWatcher.persistPrWatcherState(app.id, { lastCheckedAt: checkedAt, lastError: check.reason });
    await recordPoll();
    emitLog('info', `Skipping pr-watcher for ${app.name}: ${check.reason}`, { appId: app.id });
    return { skip: true };
  }

  let screeningError = null;
  if (!check.firstRun && check.newPrs.length) {
    const origin = await getOriginInfo(app.repoPath);
    const { screenForgeMaintenance } = await import('../forgeMaintenanceEvidence.js');
    const { execGh } = await import('../github/github.js');
    const { resolveForgeExecOptions } = await import('../forgeExecOptions.js');
    // The screening `gh api` reads hit the SAME private repo the poll just read,
    // so they need the same per-repo credential — ambient gh 404s on a repo owned
    // by another account and the whole dispatch is held every tick (#7540).
    const { cwd, env } = await resolveForgeExecOptions(app.repoPath, { forgeAccount: app.forgeAccount });
    const runGh = (args, timeoutMs) => execGh(args, timeoutMs, { cwd, env });
    const screened = await screenForgeMaintenance({
      records: check.newPrs, kind: 'pr', host: githubApiHost(origin.host),
      repoFullName: check.repoFullName, runGh,
    });
    if (!screened.ok) {
      await prWatcher.persistPrWatcherState(app.id, { lastCheckedAt: checkedAt, lastError: screened.code });
      await recordPoll();
      emitLog('warn', `pr-watcher held: ${screened.code}`, { appId: app.id });
      return { skip: true };
    }
    const accepted = new Set(screened.records.map(record => record.number));
    check.newPrs = check.newPrs.filter(record => accepted.has(record.number));
    const priorActivity = prWatcher.readPrWatcherState(app).activityByPr || {};
    for (const held of screened.withheld || []) {
      if (priorActivity[held.number]) check.activityByPr[held.number] = priorActivity[held.number];
      else delete check.activityByPr[held.number];
    }
    screeningError = screened.code || null;
  }

  // Always advance the high-water mark + clear any prior error.
  await prWatcher.persistPrWatcherState(app.id, {
    lastSeenPrNumber: check.newLastSeen,
    activityByPr: check.activityByPr,
    lastCheckedAt: checkedAt,
    lastError: screeningError
  });

  const waiting = check.waitingPrs?.length
    ? `; waiting PRs: ${check.waitingPrs.map(({ number, reason }) => `#${number} (${reason})`).join(', ')}`
    : '';
  if (check.firstRun) {
    await recordPoll();
    emitLog('info', `pr-watcher baselined ${app.name} at PR #${check.newLastSeen} — no dispatch on first run${waiting}`, { appId: app.id });
    return { skip: true };
  }
  const held = check.selfManagedHeld?.length
    ? `; leaving ${check.selfManagedHeld.length} self-managed PR(s) to their author until stale (#${check.selfManagedHeld.join(', #')})`
    : '';
  const external = check.externalPrs?.length
    ? `; ${check.externalPrs.length} external contributor PR(s) belong to pr-reviewer (#${check.externalPrs.join(', #')})`
    : '';
  if (check.newPrs.length === 0) {
    await recordPoll();
    emitLog('info', `Skipping pr-watcher for ${app.name}: no new actionable PRs (author filter: ${authorFilter})${held}${external}${waiting}`, { appId: app.id });
    return { skip: true };
  }

  metadata.forgeMaintenanceVersion = FORGE_MAINTENANCE_VERSION;
  // Finalize checks this selection on the forge when the watcher reports
  // delivery or a stale selection.
  const targets = prWatcherTargetsMetadata(check.newPrs, check.repoFullName, check.repoHost);
  if (targets) metadata.prWatcherTargets = targets;
  const block = prWatcher.formatPullRequestsForPrompt(check.newPrs, {
    repoFullName: check.repoFullName, defaultBranch: check.defaultBranch
  });
  emitLog('info', `pr-watcher dispatching for ${app.name}: ${check.newPrs.length} new PR(s)${held}`, { appId: app.id, analysisType: taskType });
  return { skip: false, block, repoFullName: check.repoFullName, defaultBranch: check.defaultBranch };
}

/**
 * Prompt resolution: resolve the `{reviewers}` / `{issueAuthorFilter}` /
 * `{swarm}` directives from task metadata + the user's Code Review Defaults,
 * then render every token in the prompt template. `blocks` carries the
 * dynamically-assembled Markdown chunks produced by the deterministic
 * pre-steps above (reference-watch, pr-watcher, branch-/issue-reconcile,
 * PLAN gating). String work plus ONE mutation: a template that drives its own
 * reviewers stamps the resolved bundle back onto `metadata` (see below), the
 * same way `applyPlanIdMetadata` writes `planId`.
 */
export async function buildImprovementTaskDescription({ promptTemplate, app, promptTaskType, metadata, blocks, reviewerTaskType = promptTaskType, reviewerOverrideMetadata = {}, commentsClear = false }) {
  // Resolve the `{reviewers}` the agent is told to run. When the task itself
  // didn't pin reviewers, fall back to the user's PortOS Code Review Defaults
  // (Settings → Code Reviewers) rather than a hardcoded reviewer —
  // otherwise scheduled tasks like claim-issue, whose prompt drives the review
  // loop directly, would otherwise ignore the user's configured reviewers.
  // Settings I/O failures leave the reviewer list empty, so a read error never
  // silently enables a review.
  //
  // One resolver for the whole bundle (list + usernames + `~opt` set + the three
  // keyed pins). Local-LLM reviewers stay in the operative list; their service
  // invocation contract is appended after rendering so customized legacy prompts
  // receive it without needing a new placeholder.
  const [codeReviewDefaults, providers] = await Promise.all([
    getCodeReviewDefaults().catch(() => null),
    Promise.resolve().then(() => listProviders()).catch(() => [])
  ]);
  const claimReviewers = resolveClaimReviewerConfig(metadata, codeReviewDefaults, codeReviewDefaults?.reviewers, providers);
  const rendersReviewers = /\{reviewers\}/.test(promptTemplate);
  const reviewerIdentityNotice = rendersReviewers
    ? await preflightClaimReviewers(app, claimReviewers, { metadata, appOverrideMetadata: reviewerOverrideMetadata, taskType: reviewerTaskType, promptTaskType })
    : '';
  const {
    reviewers: promptReviewers,
    reviewerModels: promptReviewerModels,
    reviewerEfforts: promptReviewerEfforts,
    reviewerMaxRounds: promptReviewerMaxRounds,
    csv: reviewersCsv
  } = claimReviewers;
  // {issueAuthorFilter} directive — the filter was already merged (global →
  // per-app override) and value-constrained by sanitizeTaskMetadata, so read it
  // from `metadata` (default 'self', the slashdo `/do:next --self` security
  // boundary — only claim issues you filed).
  const issueAuthorFilterBlock = resolveIssueAuthorFilterBlock(promptTaskType, metadata.issueAuthorFilter || 'self');
  // {issueExcludeLabels} directive — merged + normalized by sanitizeTaskMetadata
  // the same way, so read it straight from `metadata`.
  const issueExcludeLabelsBlock = resolveIssueExcludeLabelsBlock(metadata.issueExcludeLabels);
  // Swarm directive — prepended (see buildClaimWorkTask note). swarmCount was
  // merged (global → per-app override) + value-constrained by
  // sanitizeTaskMetadata, so read it from `metadata`. Empty for non-issue
  // trackers and when swarm is off.
  const swarmBlock = resolveSwarmBlock(promptTaskType, metadata.swarmCount, { leaveOpen: prStaysOpen({ metadata }) });
  // Persist what the prompt just named, so `resolveReviewerConfig(task.metadata, …)`
  // at spawn time reads back THIS list instead of re-deriving the install-wide
  // Code Review Defaults — that is what lets the reviewer pin be emitted once,
  // from the completion section, for every claim task type (#4770).
  if (rendersReviewers) Object.assign(metadata, reviewerConfigMetadata(claimReviewers));

  // {modeInstructions} before {trackerInstructions}: the file-issues mode
  // contract itself carries {trackerInstructions}. Then tracker before the app
  // placeholders — the injected block carries those too. This ordering is
  // load-bearing (mirrors triggerReferenceAnalysis).
  let trackerInstructionsInserted = false;
  const withBlocks = `${swarmBlock}${promptTemplate}`
    .replace(/\{modeInstructions\}/g, () => blocks.modeInstructions || '')
    .replace(/\{trackerInstructions\}/g, () => {
      if (trackerInstructionsInserted) return '';
      trackerInstructionsInserted = true;
      return blocks.trackerInstructions;
    })
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n');

  const claimPolicyFirst = promptTaskType === 'claim-issue' || promptTaskType === 'claim-issue-gitlab';
  const renderedCore = (claimPolicyFirst ? '' : reviewerIdentityNotice) + applyAppPlaceholders(withBlocks, app)
    // Function form — reviewersCsv can carry a user-set reviewerModels pin,
    // and normalizeReviewerModel allows `$` in that free text (only `[`, `]`,
    // `,`, and line breaks/tabs are forbidden), so a string replacement would
    // read a pin containing `$&`/`$1`/`` $` `` as a backreference token. See
    // the {referenceData}/{prData} comment below for why this form is needed.
    .replace(/\{reviewers\}/g, () => reviewersCsv || 'none')
    .replace(/\{issueAuthorFilter\}/g, () => issueAuthorFilterBlock)
    .replace(/\{issueCandidateList\}/g, () => resolveIssueCandidateListBlock(promptTaskType, metadata.issueAuthorFilter))
    .replace(/\{issueExcludeLabels\}/g, () => issueExcludeLabelsBlock)
    .replace(/\{issueMinAgeRule\}/g, () => resolveIssueMinAgeRuleBlock(metadata.issueMinAgeMinutes, { gitlab: promptTaskType === 'claim-issue-gitlab' }))
    // Use a replacer function — String.replace with a replacement STRING
    // interprets `$&`, `$1`, etc. as backreferences. Commit subjects/authors
    // legitimately contain `$` (env-var docs, prices, awk snippets) and
    // would get mangled. The function form passes the value verbatim.
    .replace(/\{referenceData\}/g, () => blocks.referenceData)
    .replace(/\{prData\}/g, () => blocks.prData)
    .replace(/\{inFlightBranches\}/g, () => blocks.inFlightBranches)
    .replace(/\{zombieIssues\}/g, () => blocks.zombieIssues)
    .replace(/\{repoSyncReport\}/g, () => blocks.repoSyncReport || '')
    .replace(/\{repoFullName\}/g, () => blocks.repoFullName)
    .replace(/\{defaultBranch\}/g, () => blocks.defaultBranch)
    .replace(/\{planConstraint\}/g, () => blocks.planConstraint);
  const prefetchedIssue = blocks?.prefetchedIssue || '';
  const selectionMarker = '\n\n## Selection exit';
  const withPrefetchedIssue = prefetchedIssue
    ? (renderedCore.includes(selectionMarker)
      ? renderedCore.replace(selectionMarker, () => `${prefetchedIssue}${selectionMarker}`)
      : `${renderedCore}${prefetchedIssue}`)
    : renderedCore;
  return withPrefetchedIssue
    + (claimPolicyFirst ? reviewerIdentityNotice : '')
    // The effort note and the local-reviewer procedure accompany the reviewer
    // CSV, so they are appended only when this template actually carries one. A
    // task type whose prompt does NOT drive its own reviewers gets its PR
    // reviewed by the completion workflow instead, and `buildCliCompletionSection`
    // already emits `--review-with` (and states the effort) next to that
    // `/do:pr` step — appending here too would print the same instruction twice
    // and give it two owners to drift apart.
    + (rendersReviewers
        ? appendReviewerEffortBlock(promptReviewers, promptReviewerEfforts, promptReviewerModels, claimReviewers.reviewerCatalogs)
          + appendReviewerMaxRoundsBlock(promptReviewers, promptReviewerMaxRounds, claimReviewers.usernames)
          + buildLocalReviewerInstructions(promptReviewers, promptReviewerModels, promptReviewerEfforts, {
            claimCommentGate: promptTaskType === 'claim-issue' && !commentsClear,
            enforceIsolation: promptTaskType.startsWith('claim-issue'),
          })
        : '');
}
