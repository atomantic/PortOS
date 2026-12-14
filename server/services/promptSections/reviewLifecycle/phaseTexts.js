import { REVIEW_UNAVAILABLE_REPORTING_NOTE } from '../../../lib/reviewerConfig.js';
import { shellQuote } from '../../../lib/shellQuote.js';
import { LOCAL_REVIEW_LIFECYCLE_GUIDE } from '../../../lib/localReviewBridge.js';
import { prepareLocalReviewLoopBody } from './sanitizeRecipe.js';
import { buildCiMergeGateSteps } from './mergeGate.js';
import { localReviewBlockedMergeGuard, remoteReviewBaseRef } from './localReviewGuard.js';

/**
 * The cross-phase stop-mode gate an INLINE loop emits when a pre-PR local phase
 * already ran reviewers for this branch. Cross-phase short-circuiting is safe
 * only when the user's original ordered reviewer list already placed every local
 * reviewer before every PR-side one. If the list was interleaved, a PR-side
 * reviewer can add fixes after the local trigger; skipping a later PR-side
 * reviewer would then leave those fixes unreviewed. This mirrors
 * lib/slashdo/commands/do/pr.md's fail-closed gate.
 */
function buildCrossPhaseStopModeNote({ localPhaseReviewers, prSideReviewerNames, configuredReviewerPositions, reviewerPositionLabel }) {
  const localPhaseReviewerNames = [...new Set(localPhaseReviewers)];
  const reviewerPositionMap = new Map(configuredReviewerPositions.map(({ reviewer, position }) => [reviewer, position]));
  const localPhasePositions = localPhaseReviewerNames.map(reviewer => reviewerPositionMap.get(reviewer));
  const prSidePositions = prSideReviewerNames.map(reviewer => reviewerPositionMap.get(reviewer));
  const allowsSkip = localPhaseReviewerNames.length > 0
    && prSideReviewerNames.length > 0
    && localPhasePositions.every(Number.isInteger)
    && prSidePositions.every(Number.isInteger)
    && Math.max(...localPhasePositions) < Math.min(...prSidePositions);
  return [
    '**Cross-phase stop-mode gate:** the local reviewers ran before this PR-side phase, so decide the configured stop mode across both phases before requesting any reviewer listed here.',
    'The local phase persisted `LOCAL_PHASE_START_SHA`, `LOCAL_OVERALL_STATUS`, `LOCAL_STOP_TRIGGERED`, `LOCAL_STOP_INDEX`, `LOCAL_STOP_REVIEW_COMMITS`, `LOCAL_PHASE_COMMITS=$(git rev-list "$LOCAL_PHASE_START_SHA..HEAD" --count)`, `LOCAL_REVIEWED_HEAD_SHA` (actual inspection), and `LOCAL_REMEDIATED_HEAD_SHA` (phase completion) in the worktree-private Git state file. Shell variables do not survive between agent commands, so at the start of this phase, in the same shell call that makes the skip decision, run `LOCAL_REVIEW_STATE_FILE="$(git rev-parse --git-path portos-local-review-state)"`, fail closed if `[ ! -s "$LOCAL_REVIEW_STATE_FILE" ]`, then load it with `. "$LOCAL_REVIEW_STATE_FILE"`. If `LOCAL_REMEDIATED_HEAD_SHA` does not equal `$(git rev-parse HEAD)`, do not skip any PR-side reviewer. Use the loaded values rather than treating the PR-side list as a fresh stop-mode scope.',
    allowsSkip
      ? (reviewerPositionLabel
        ? `Configured reviewer positions are zero-based: ${reviewerPositionLabel}. The original order places every local reviewer before every PR-side reviewer.`
        : 'The original order places every local reviewer before every PR-side reviewer.')
      : '**Cross-phase stop-mode skip disabled:** the configured reviewer order is interleaved, or its positions are unavailable. Always run every PR-side reviewer so fixes made after a local trigger receive review.',
    '`all` always runs the PR-side reviewers.',
    allowsSkip
      ? '`on-clean` skips the PR-side reviewers only when the local phase actually satisfied that stop condition: `LOCAL_OVERALL_STATUS=partial` from a stop-mode short-circuit, or `LOCAL_OVERALL_STATUS=clean` with `LOCAL_STOP_REVIEW_COMMITS=0` and `LOCAL_STOP_TRIGGERED=true`.'
      : '`on-clean` always runs every PR-side reviewer here because cross-phase skipping is disabled for this order.',
    allowsSkip
      ? '`on-findings` skips the PR-side reviewers only when the local phase actually satisfied that stop condition: `LOCAL_OVERALL_STATUS=partial` from a stop-mode short-circuit, or `LOCAL_OVERALL_STATUS=clean` with `LOCAL_STOP_REVIEW_COMMITS>0` and `LOCAL_STOP_TRIGGERED=true`.'
      : '`on-findings` always runs every PR-side reviewer here because cross-phase skipping is disabled for this order.',
    'An inconclusive or dirty local result does not satisfy a stop condition; a required unavailable local result is `review-blocked` (it permits publication but blocks merging), while an optional inconclusive result may continue but must never trigger this skip.',
    allowsSkip
      ? 'When the local phase satisfies the stop condition, skip the PR-side phase and record the configured stop-mode short-circuit as `partial`; otherwise run this PR-side list normally. If the stop index or triggering reviewer commit count is missing or invalid, run every PR-side reviewer.'
      : 'Even when the local phase satisfies the stop condition, run every PR-side reviewer in this phase, then record the configured stop-mode result; do not skip reviewers across an interleaved phase boundary.',
  ].join('\n');
}

/**
 * Steps 4-8 for both PR-side phases. A `leaveOpen` run reviews and comments;
 * every other run merges and verifies the MERGED state. Identical for the
 * inline and standalone follow-up phases apart from the exit step and the
 * inline-only local-review merge guard, which is why both read this one builder.
 */
function leaveOpenReason(humanLandsPr) {
  return humanLandsPr ? 'A human lands the change and transitions its JIRA ticket.' : 'The configured completion policy leaves it open.';
}

function buildPrSideClosingSteps({ leaveOpen, humanLandsPr, exitStep, mergeGuard = '', forge, reviewRecheckReviewers = [], localReviewers = [], localReviewRequired = false, mergeHandoff = false }) {
  if (leaveOpen) {
    return [
      `4. When the reviewer list is exhausted (or the stop mode triggers), **leave the ${forge.noun} open**. Do NOT merge it or delete the branch. ${leaveOpenReason(humanLandsPr)}`,
      // Forge-aware: `gh pr comment` fails outright on a GitLab MR URL.
      `5. Post a short comment on the ${forge.noun} summarising what the reviewers raised and what you fixed, so its owner knows the state: ${forge.commentCmd}.`,
      exitStep,
    ];
  }
  const gate = buildCiMergeGateSteps(4, {
    prRef: forge.ciPrRef,
    mrRef: forge.ciMrRef,
    forge: forge.mergeGateForge,
    alreadyMergedHint: '',
    reviewRecheckReviewers,
    mergeHandoff,
    mergeEquivalentLine: forge.mergeEquivalentLine,
    // `mergeGuard` is the inline phase's existing local-review state check. It
    // has the same fail-closed predicate but the handoff text must return to
    // the enclosing completion workflow, so avoid rendering the generic guard
    // twice here.
    localReviewers,
    localReviewRequired: Boolean(localReviewRequired && !mergeGuard),
  });
  const numberedExitStep = exitStep.replace(/^\d+\./, `${gate.nextStep}.`);
  return [
    mergeGuard,
    ...gate.lines,
    numberedExitStep,
  ].filter(Boolean);
}

/**
 * Everything the two PR-side phases say identically. Kept in one place so the
 * inline loop and the standalone follow-up cannot drift on what a phase may do
 * (push, merge, comment) — the class of regression #5106 fixed twice.
 */
const prSidePhaseTexts = (prNumber) => ({
  supportsVerbose: true,
  supportsUsernameReviewers: true,
  prepareLoopBody: body => body,
  diffCommand: forge => forge.diffCmd,
  prDiffHint: forge => forge.mergeGateForge === 'gitlab' ? '' : `; on GitHub \`gh pr diff ${prNumber || ''}\` also works`,
  applyNote: "**Reviewer applies (off):** read each CLI reviewer's findings and apply the fixes yourself (default).",
  // Reviewer unavailability is an operator problem, not PR content: name the
  // missing command in the run summary rather than commenting on the PR/MR.
  missingRequiredCliText: () => `do NOT substitute your own self-review and do NOT merge; name the missing command and exit. ${REVIEW_UNAVAILABLE_REPORTING_NOTE}`,
  missingOptionalCliBlocks: 'the merge',
  challengeBlockedText: forge => `post a ${forge.noun} comment and stop`,
  challengeContinueText: 'merge',
  requiredReviewNote: '',
  rebaseNote: '',
  statePersistenceNote: '',
  procedureNote: '',
  hardStopAction: (forge, { verbose = false } = {}) => `post a ${forge.noun} comment summarising ${verbose ? 'the unresolved ' : ''}blockers and exit`,
  crossPhaseNote: () => '',
  fixStep: () => '2. Fix EVERY finding from the review in this worktree, including non-blocking findings and nits; run tests, commit (`feat:`/`fix:` prefix, no Co-Authored-By), push, and resolve ALL review threads from that review, including non-blocking findings and nits.',
});

/**
 * The pre-PR local-review phase: reviewers that can read the worktree run
 * BEFORE the branch is pushed, so every sentence here has to keep fixes local.
 * It never merges, never comments on a PR and never emits the verbose variant.
 */
function buildLocalPhaseTexts({ baseBranch, prBranch, localPhaseReviewRequired }) {
  // `origin/HEAD` resolves the repository's actual default branch for adopted
  // worktrees whose metadata deliberately has no base branch.
  const renderedBaseBranch = shellQuote(remoteReviewBaseRef(baseBranch));
  const renderedLocalBranch = shellQuote(prBranch || '<branch>');
  const hasExplicitLocalBase = typeof baseBranch === 'string' && baseBranch && baseBranch !== '<base-branch>';
  const localBasePreparation = hasExplicitLocalBase
    ? '`git fetch origin`'
    : '`git fetch origin`, then run `git remote set-head origin --auto` to resolve the repository default branch';
  const initialReviewState = [
    `**Resume gate:** Before dispatch/reset, follow \`${LOCAL_REVIEW_LIFECYCLE_GUIDE}\` in this worktree: resolve the base and existing PR, restore completed phase evidence, and skip completed local reviewers on resume/feedback pushes. It also governs incomplete/legacy evidence, new deliveries and explicit re-review.`,
    `Before the first local reviewer, run ${localBasePreparation}. Set \`BRANCH=${renderedLocalBranch}\`; resolve \`LOCAL_PRE_REBASE_REMOTE\` from \`branch.$BRANCH.pushRemote\`, then \`remote.pushDefault\`, then \`branch.$BRANCH.remote\`, using \`origin\` if empty or \`.\`. Capture \`LOCAL_PRE_REBASE_HEAD_SHA=$(git rev-parse HEAD)\` and \`LOCAL_PRE_REBASE_REMOTE_SHA=$(git ls-remote --exit-code --heads "$LOCAL_PRE_REBASE_REMOTE" "$BRANCH" 2>/dev/null | awk 'NR == 1 {print $1}')\`. Immediately write all three to \`LOCAL_REVIEW_BASELINE_FILE="$(git rev-parse --git-path portos-local-review-baseline)"\` with \`printf 'LOCAL_PRE_REBASE_REMOTE=%s\\nLOCAL_PRE_REBASE_HEAD_SHA=%s\\nLOCAL_PRE_REBASE_REMOTE_SHA=%s\\n' "$LOCAL_PRE_REBASE_REMOTE" "$LOCAL_PRE_REBASE_HEAD_SHA" "$LOCAL_PRE_REBASE_REMOTE_SHA" > "$LOCAL_REVIEW_BASELINE_FILE"\`; abort if the write fails.`,
    `Use the fetched remote base for the review diff; a branch being behind alone does not require a rebase. Inspect changes on both sides for semantic overlap. Rebase only for actual conflicts, an enforced up-to-date branch policy, or evidenced integration risk, using \`git rebase ${renderedBaseBranch}\`. A fetch or base-resolution failure blocks publication. Resolve ordinary rebase conflicts in this same session: inspect every unmerged path, preserve both sides' intent, stage only the resolved files with \`git add <file> ...\`, and run \`git rebase --continue\` until the rebase completes. Abort and stop only when a conflict requires a product decision or cannot be resolved safely; before stopping, run \`git rebase --abort 2>/dev/null || true\`.`,
    `After base preparation, use the guide’s checkout- and branch-checked writer to initialize a fresh phase, persist each reviewer’s progress and update status. Resume existing state. Stop on write failure.`,
    `Before each call capture HEAD; only a validated clean/findings result records that captured SHA as \`LOCAL_REVIEWED_HEAD_SHA\`. Unavailable attempts never update it. Before each local reviewer, record \`LOCAL_REVIEWER_START_SHA=$(git rev-parse HEAD)\`; after its loop compute \`LOCAL_REVIEWER_COMMITS=$(git rev-list "$LOCAL_REVIEWER_START_SHA..HEAD" --count)\`. On a qualifying stop, set \`LOCAL_STOP_REVIEW_COMMITS=$LOCAL_REVIEWER_COMMITS\`. Run every local reviewer before publication, then persist the aggregate and stop result.`
  ].join(' ');
  const opening = () => `This runs as **step 3 of the Completion Workflow above**, against the committed branch \`${prBranch}\` and its base \`${baseBranch}\`. ${initialReviewState}`;
  return {
    heading: '### Local Review Before Opening the PR/MR',
    baseRef: renderedBaseBranch,
    supportsUsernameReviewers: false,
    // Local reviewers diff the worktree, so the forge's PR/MR diff never applies.
    diffCommand: () => `git diff ${renderedBaseBranch}...HEAD`,
    prDiffHint: () => '',
    supportsVerbose: false,
    canPreRequestCopilot: true,
    // The maintained recipe pushes after each reviewer pass; a local-only phase
    // must keep every fix on the branch until the outer workflow publishes.
    prepareLoopBody: prepareLocalReviewLoopBody,
    applyNote: "**Reviewer applies (off):** read each CLI reviewer's findings and apply the fixes yourself (default); keep fixes committed locally. Do NOT push or open the PR/MR from this loop.",
    missingRequiredCliText: () => 'do NOT substitute your own self-review. Record `LOCAL_OVERALL_STATUS=review-blocked`, continue to the PR/MR publication step, and leave the PR/MR unmerged until the reviewer is available.',
    missingOptionalCliBlocks: 'the push or PR/MR creation',
    challengeBlockedText: () => 'stop without pushing or opening a PR/MR',
    challengeContinueText: 'the PR/MR creation step',
    // A required reviewer that cannot run is not a clean review. In a pre-PR
    // phase it is recorded as review-blocked so publication can preserve the
    // branch for the unavailable review while the merge gate remains fail-closed.
    requiredReviewNote: localPhaseReviewRequired
      ? '**Required local-review availability:** if a required local reviewer cannot produce a verdict because its CLI/provider is unavailable, a quota or spend limit is exhausted, or the invocation times out, has a transport failure, returns malformed/empty output, or produces no verdict, record `LOCAL_OVERALL_STATUS=review-blocked`. Do NOT substitute a self-review. This permits the later publication step, but the PR/MR must remain open and unmerged until the required review completes. An unresolved accepted finding or rejection, failed build/test, unpushed fix, or state/publication failure still blocks publication.'
      : '',
    rebaseNote: '',
    statePersistenceNote: '**State persistence:** shell calls do not share variables. Reload state before each reviewer, preserve it while persisting `LOCAL_REVIEWER_START_SHA`; reload before commit/stop calculations and the final aggregate. Any read/write failure blocks publication; only an explicitly recorded `review-blocked` reviewer-availability result may proceed to publication.',
    procedureNote: '**Pre-PR rule:** keep reviewer fixes committed locally. Do NOT push or open a PR/MR here; the outer workflow publishes after the local review phase completes.\n\n',
    hardStopAction: () => (localPhaseReviewRequired
      ? 'do NOT push or open a PR/MR when accepted findings remain or fixes leave the build/tests red; if the only failure is reviewer unavailability, record `review-blocked`, publish the PR/MR, and leave it unmerged'
      : 'do NOT push or open a PR/MR; report the unresolved blocker and exit'),
    crossPhaseNote: () => '',
    opening,
    compactOpening: opening,
    fixStep: () => '2. If unresolved findings: fix in this worktree, run tests, commit (`feat:`/`fix:` prefix, no Co-Authored-By)'
      + ', then re-run the same local reviewer. Do NOT push or open a PR/MR yet.',
    closingSteps: ({ reviewerPositionLabel }) => {
      const localStopIndexNote = reviewerPositionLabel
        ? ` The configured reviewer positions are zero-based: ${reviewerPositionLabel}. When a qualifying verdict triggers the configured stop condition, set \`LOCAL_STOP_TRIGGERED=true\` and \`LOCAL_STOP_INDEX\` to that triggering local reviewer's position; when the list exhausts without a qualifying stop or a result is inconclusive, set \`LOCAL_STOP_TRIGGERED=false\` and \`LOCAL_STOP_INDEX=-1\`.`
        : ' Set `LOCAL_STOP_INDEX=-1` whenever no qualifying stop condition fired.';
      return [
        `4. Complete and persist the local aggregate, stop-mode fields, original reviewed head and delivery receipt as specified in \`${LOCAL_REVIEW_LIFECYCLE_GUIDE}\` ("Persisting the inline local phase").${localStopIndexNote} Honor a stop including when that verdict came from the final local reviewer. Required-review availability failure is review-blocked, never clean; it permits publication but blocks merge. Accepted unresolved findings, failed tests/build, unpushed fixes or state failures block publication. Do not self-review. Return to the Completion Workflow only after successful persistence; keep fixes local until that workflow publishes. ${REVIEW_UNAVAILABLE_REPORTING_NOTE}`,
      ];
    },
  };
}

/**
 * The inline PR-side phase: the SAME loop, for an agent that opened the PR
 * itself moments ago inside its own completion workflow. Nothing pre-requested
 * a Copilot review, and control returns to that workflow rather than exiting —
 * telling it to "exit" here leaves a finished merge without the `.agent-done`
 * sentinel that records it.
 */
function buildInlinePhaseTexts({ inlineExitStep, inlineWorkflowStep, leaveOpen, humanLandsPr, baseBranch, prBranch, prUrl, prNumber, localPhaseReviewers, localPhaseCanShortCircuit, localPhaseReviewRequired, mergeHandoff }) {
  const objective = leaveOpen
    ? `**Your job is to drive the review-and-fix loop to completion. Do NOT merge. ${leaveOpenReason(humanLandsPr)}**`
    : '**Your job is to drive the review-and-fix loop to completion and merge the PR.**';
  const exitStep = `6. ${inlineExitStep}`;
  const mergeGuard = (localPhaseReviewRequired && localPhaseReviewers.length)
    ? localReviewBlockedMergeGuard('return to the enclosing completion handoff (write the sentinel for a TUI run or exit for a CLI run) without claiming a merge')
    : '';
  const opening = () => `This runs as **step ${inlineWorkflowStep} of the Completion Workflow above**, against the PR you just opened on \`${prBranch}\` (\`${prUrl}\` / \`${prNumber}\` are the shell variables you captured there). Nothing has reviewed this PR yet — you must request/invoke each configured reviewer yourself against its diff. ${objective}`;
  return {
    ...prSidePhaseTexts(prNumber),
    heading: '## Review Loop',
    baseRef: baseBranch,
    // An inline loop opened its own PR moments ago, so nothing pre-requested
    // anything — claiming otherwise would have the agent poll forever for a
    // Copilot review no one asked for.
    canPreRequestCopilot: false,
    opening,
    compactOpening: opening,
    closingSteps: ({ forge, prSideReviewerNames }) => buildPrSideClosingSteps({
      leaveOpen, humanLandsPr, exitStep, mergeGuard, forge,
      reviewRecheckReviewers: prSideReviewerNames,
      localReviewers: localPhaseReviewers,
      localReviewRequired: localPhaseReviewRequired,
      mergeHandoff,
    }),
    crossPhaseNote: ({ prSideReviewerNames, configuredReviewerPositions, reviewerPositionLabel }) => (
      (localPhaseCanShortCircuit && localPhaseReviewers.length)
        ? buildCrossPhaseStopModeNote({ localPhaseReviewers, prSideReviewerNames, configuredReviewerPositions, reviewerPositionLabel })
        : ''),
  };
}

/**
 * The standalone follow-up phase: an agent handed someone else's PR, whose
 * whole task IS the loop, so it exits when the loop is done. This is the only
 * phase where the system may already have pre-requested the initial Copilot
 * review, which it does only when copilot LEADS the configured order.
 */
function buildFollowUpPhaseTexts({ leaveOpen, humanLandsPr, baseBranch, prBranch, prUrl, prNumber, sourceTaskId, appResolveAssignment, mergeHandoff }) {
  const objective = leaveOpen
    ? `**Your job is to drive the review-and-fix loop to completion. Do NOT merge. ${leaveOpenReason(humanLandsPr)}**`
    : '**Your job is to drive the review-and-fix loop to completion and merge the PR.**';
  const exitStep = `6. Exit. Do **not** run \`/do:push\` or open a new PR${leaveOpen ? '' : ' — the merge handles everything'}. The system will clean up your worktree on exit.`;
  const initialReviewState = ({ hasCopilot, copilotIsFirst }) => (`Before any local reviewer dispatch, read \`${LOCAL_REVIEW_LIFECYCLE_GUIDE}\` and check this exact PR delivery receipt. Restore and exclude completed pre-PR local reviewers from the active loop; feedback/CI commits never invalidate that completion. Resume only incomplete required reviewers, and retain hosted approval/CI gates. ` + ((hasCopilot && copilotIsFirst)
    ? 'The system has already requested the initial Copilot code review (Copilot leads the order).'
    : hasCopilot
      ? 'Copilot is configured after another reviewer, so the system did NOT pre-request it — request the Copilot review yourself when you reach its turn (after the earlier reviewers’ fixes are pushed), and invoke the other reviewers yourself.'
      : 'The system did NOT pre-request a reviewer because no Copilot review leads the order — you must request/invoke each remaining configured reviewer yourself against the PR diff.'));
  return {
    ...prSidePhaseTexts(prNumber),
    heading: '## Review-Loop Follow-up (PRIMARY OBJECTIVE)',
    baseRef: baseBranch,
    canPreRequestCopilot: true,
    opening: ctx => `${appResolveAssignment || `A previous agent finished implementing the work for source task **${sourceTaskId}** and opened **PR ${prUrl}** on branch \`${prBranch}\`.`} ${initialReviewState(ctx)} ${objective}`,
    compactOpening: ctx => `${appResolveAssignment || `A previous agent finished task **${sourceTaskId}** and opened **PR ${prUrl}** on \`${prBranch}\`.`} ${initialReviewState(ctx)} ${leaveOpen ? `Drive the review-and-fix loop to completion. Do NOT merge. ${leaveOpenReason(humanLandsPr)}` : 'Drive the review-and-fix loop to completion and merge.'}`,
    closingSteps: ({ forge, prSideReviewerNames }) => buildPrSideClosingSteps({
      leaveOpen, humanLandsPr, exitStep, forge, reviewRecheckReviewers: prSideReviewerNames, mergeHandoff,
    }),
  };
}

/**
 * Resolve the phase ONCE, then compose the section from its descriptor. The
 * three phases are mutually exclusive and `localOnly` wins: a pre-PR local
 * review is the only phase that may not push, so it must not inherit an inline
 * or follow-up sentence that says it can. Every phase-dependent sentence in the
 * section is a field here, so a wrong-phase sentence is a mismatched field
 * rather than a `localOnly ? … : …` pair 400 lines from its sibling (#6846).
 */
export function resolveReviewPhase({ localOnly, inline, inlineExitStep, inlineWorkflowStep, leaveOpen, humanLandsPr, baseBranch, prBranch, prUrl, prNumber, sourceTaskId, appResolveAssignment, localPhaseReviewers, localPhaseCanShortCircuit, localPhaseReviewRequired, mergeHandoff }) {
  if (localOnly) return buildLocalPhaseTexts({ baseBranch, prBranch, localPhaseReviewRequired });
  if (inline) {
    return buildInlinePhaseTexts({
      inlineExitStep, inlineWorkflowStep, leaveOpen, humanLandsPr, baseBranch, prBranch, prUrl, prNumber,
      localPhaseReviewers, localPhaseCanShortCircuit, localPhaseReviewRequired, mergeHandoff,
    });
  }
  return buildFollowUpPhaseTexts({ leaveOpen, humanLandsPr, baseBranch, prBranch, prUrl, prNumber, sourceTaskId, appResolveAssignment, mergeHandoff });
}
