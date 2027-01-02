/** Resolve deterministic CoS preflight outcomes and render their task prompts. */

import { claimReviewTiming, prStaysOpen } from '../../lib/prDisposition.js';
import { hasClaimFlowContract } from '../../lib/claimFlowTaskTypes.js';
import { reviewerConfigMetadata } from '../../lib/cos/cosTaskMetadata.js';
import { resolveClaimReviewerConfig } from '../../lib/reviewerConfig.js';
import { getCodeReviewDefaults } from '../codeReview.js';
import { preflightClaimReviewers } from '../claimReviewerPreflight.js';
import { applyAppPlaceholders } from '../../lib/appPromptPlaceholders.js';
import { appendReviewerEffortBlock, appendReviewerMaxRoundsBlock, buildLocalReviewerInstructions } from './cosTaskPrompts.js';
import { listProviders } from '../provider/providers.js';
import { resolveIssueAuthorFilterBlock, resolveIssueCandidateListBlock, resolveIssueExcludeLabelsBlock, resolveIssueMinAgeRuleBlock, resolveSwarmBlock } from './cosForgeClaimTemplates.js';
import { PORTOS_DELEGATION_RULE } from '../taskPromptDefaults/catalog/guidance.js';
import { resolveAppForgeTarget } from '../managedAppWorkTracker.js';
import { UPSTREAM_FULL_NAME } from '../../lib/gitRemote.js';
import { PORTOS_APP_ID } from '../../lib/appIdentity.js';

export {
  resolveIssueAuthorFilterBlock, resolveIssueCandidateListBlock, resolveIssueExcludeLabelsBlock,
  resolveIssueMinAgeRuleBlock, resolveSwarmBlock,
};

/**
 * Apply the two PortOS-only claim rules, which answer different questions. The
 * delegation rule is about the PortOS codebase: it is dropped from `template`
 * only for an app other than PortOS itself whose forge target is not upstream,
 * so a PortOS fork keeps it. The CI issue exception is about the upstream
 * tracker: `upstreamTarget` is handed to the author-filter block. An unreadable
 * target (null) keeps both. `forgeRepo` is the `owner/name` a preflight resolved.
 */
export async function applyPortosOnlyRules(template, app, forgeRepo = null) {
  if (!template.includes(PORTOS_DELEGATION_RULE) && !template.includes('{issueAuthorFilter}')) {
    return { template, upstreamTarget: null };
  }
  const fullName = forgeRepo
    || await resolveAppForgeTarget(app, { purpose: 'issue' }).then(({ target }) => target?.fullName).catch(() => null);
  const upstreamTarget = fullName ? fullName.toLowerCase() === UPSTREAM_FULL_NAME.toLowerCase() : null;
  const dropDelegationRule = app?.id !== PORTOS_APP_ID && upstreamTarget === false;
  return {
    template: dropDelegationRule ? template.replaceAll(`\n${PORTOS_DELEGATION_RULE}`, '') : template,
    upstreamTarget,
  };
}

export { applyReleaseOptions, buildPlanConstraintBlock } from './cosForgeClaimTemplates.js';
export { applyPerpetualDrainCap, resolveReconcileDrainGate } from './cosPerpetualDrainGates.js';
export { resolveBranchReconcileBlock } from './cosBranchReconcilePreflight.js';
export { resolveRepoSyncBlock, resolveIssueReconcileBlock, resolveReferenceWatchBlock } from './cosPreflightResolvers.js';

/**
 * Prompt resolution: resolve the `{reviewers}` / `{issueAuthorFilter}` /
 * `{swarm}` directives from task metadata + the user's Code Review Defaults,
 * then render every token in the prompt template. `blocks` carries the
 * dynamically-assembled Markdown chunks produced by the deterministic
 * pre-steps above (reference-watch, branch-/issue-reconcile, PLAN gating). String work plus ONE mutation: a template that drives its own
 * reviewers stamps the resolved bundle back onto `metadata` (see below), the
 * same way `applyPlanIdMetadata` writes `planId`.
 */
export async function buildImprovementTaskDescription({ promptTemplate, app, promptTaskType, metadata, blocks, reviewerTaskType = promptTaskType, reviewerOverrideMetadata = {}, commentsClear = false, forgeRepo = null }) {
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
  const { template, upstreamTarget } = await applyPortosOnlyRules(promptTemplate, app, forgeRepo);
  const issueAuthorFilterBlock = resolveIssueAuthorFilterBlock(promptTaskType, metadata.issueAuthorFilter || 'self', { upstreamTarget });
  // {issueExcludeLabels} directive — merged + normalized by sanitizeTaskMetadata
  // the same way, so read it straight from `metadata`.
  const issueExcludeLabelsBlock = resolveIssueExcludeLabelsBlock(metadata.issueExcludeLabels);
  // {defaultBranch} — read only for a template that names it.
  const defaultBranch = /\{defaultBranch\}/.test(promptTemplate)
    ? await import('../git/status.js').then(({ getDefaultBranch }) => getDefaultBranch(app.repoPath, { allowRemote: false })).catch(() => null)
    : null;
  // Swarm directive — prepended (see buildClaimWorkTask note). swarmCount was
  // merged (global → per-app override) + value-constrained by
  // sanitizeTaskMetadata, so read it from `metadata`. Empty for non-issue
  // trackers and when swarm is off.
  const reviewAfterMerge = hasClaimFlowContract({ metadata }) && claimReviewTiming(metadata.prCompletion) === 'after';
  const swarmBlock = resolveSwarmBlock(promptTaskType, metadata.swarmCount, {
    leaveOpen: prStaysOpen({ metadata }), singlePr: metadata.swarmSinglePr === true, reviewAfterMerge,
  });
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
  const withBlocks = `${swarmBlock}${template}`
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
    // the {referenceData} comment below for why this form is needed.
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
    .replace(/\{inFlightBranches\}/g, () => blocks.inFlightBranches)
    .replace(/\{zombieIssues\}/g, () => blocks.zombieIssues)
    .replace(/\{repoSyncReport\}/g, () => blocks.repoSyncReport || '')
    .replace(/\{defaultBranch\}/g, () => defaultBranch || 'unknown')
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
          + (reviewAfterMerge ? '' : appendReviewerMaxRoundsBlock(promptReviewers, promptReviewerMaxRounds, claimReviewers.usernames))
          + buildLocalReviewerInstructions(promptReviewers, promptReviewerModels, promptReviewerEfforts, {
            claimCommentGate: promptTaskType === 'claim-issue' && !commentsClear,
            enforceIsolation: promptTaskType.startsWith('claim-issue'),
            afterMerge: reviewAfterMerge,
          })
        : '');
}
