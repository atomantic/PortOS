import { MANAGED_WORKTREE_COMPLETION_HANDOFF } from '../../../lib/mergeGateContract.js';
import { buildAutoMergeHandoffInstructions } from '../../../lib/mergeGateContract.js';
import { forkLocalBranch, forkRemoteName, normalizeForkHead } from '../../../lib/forkHead.js';
import { shellQuote } from '../../../lib/shellQuote.js';
import { INLINE_REVIEW_LOOP_STEP } from '../constants.js';
import { localReviewBlockedMergeGuard } from './localReviewGuard.js';

/**
 * The step that replaces the merge steps when a PR is a human's to land — a
 * JIRA-tracked task whose ticket is already "In Review" (see
 * `lib/prDisposition.js`). Merging would land the work while the board still
 * shows it in review, and no completion path here can transition the ticket.
 */
export const LEAVE_PR_OPEN_STEP = (step, jiraTracked = false) => `${step}. **Leave the PR open — do NOT merge it.** ${jiraTracked
  ? 'This task is tracked in JIRA: its ticket is in review and a human lands the PR and the ticket together.'
  : 'This task is configured to stop after opening the PR so a human can inspect and land it.'} Report the PR URL in your summary and stop.`;

/**
 * The CI-gated merge procedure, in numbered steps starting at `startStep`.
 *
 * This is the single definition of "no reviewer is configured, so CI is the
 * merge gate" — shared by every flow that reaches it: the agent's own completion
 * workflow (slashdo TUI + Claude Code CLI via `buildPostPRMergeSteps`) and the
 * merge follow-up agent PortOS spawns when it opened the PR itself. They differ
 * only in how the PR is addressed and whether GitLab commands are offered, so
 * those are parameters rather than hand-written copies that drift.
 *
 * Ends on the same merge command + MERGED verification as the review-loop
 * contract (`buildReviewLoopFollowUpSection`): a true merge commit keeps the
 * branch tip in the base branch's history, which is what lets automated worktree
 * cleanup prove the branch landed.
 *
 * @param {number} startStep - number of the first emitted step.
 * @param {Object} opts
 * @param {string} opts.prRef - how to address the PR in `gh` commands, already
 *   quoted: the `"<PR_URL>"` placeholder before the PR exists, or the real URL.
 * @param {string} [opts.mrRef] - how to address the MR in `glab` commands.
 *   **`glab mr merge` selects by MR IID or source branch — NOT by URL**, so this
 *   is the number (or a `<MR_NUMBER>` placeholder), never `prRef`.
 * @param {'github'|'gitlab'|'unknown'} [opts.forge] - which CLI to name. PortOS
 *   opens GitLab MRs too (`git.createPR` falls back to `glab`), so a follow-up
 *   whose PR host is a GitLab instance must not be handed `gh` commands it can't
 *   run. Callers derive this with `detectForgeCli` — a GitHub Enterprise host is
 *   `github`, not "not github.com". `unknown` (the agent's own completion
 *   workflow, which runs before the PR exists) emits both, commented.
 * @param {boolean} [opts.deleteBranch=true] - whether explicit post-merge cleanup
 *   may delete the remote head branch. False for a PR whose head lives in a CONTRIBUTOR's
 *   fork: PortOS may have push rights there (`maintainerCanModify`) without it
 *   being our call to delete someone else's branch.
 * @param {string[]} [opts.reviewRecheckReviewers=[]] - configured reviewers
 *   whose clean verdict must be repeated when a CI fix or rebase changes HEAD.
 * @param {string|null} [opts.mergeEquivalentLine=null] - optional equivalent
 *   forge command to show beside the primary merge command.
 * @returns {{lines: string[], nextStep: number}}
 */
export function buildCiMergeGateSteps(startStep, { prRef, mrRef = '<MR_NUMBER>', forge = 'github', alreadyMergedHint = ' (a saved `/do:pr` default can merge it for you)', localReviewers = [], localReviewRequired = false, reviewRecheckReviewers = [], mergeEquivalentLine = null, deleteBranch = true, mergeHandoff = false }) {
  const gh = forge !== 'gitlab';
  const glab = forge !== 'github';
  const both = gh && glab;
  const glabDelete = deleteBranch ? ' --remove-source-branch' : '';
  const localReviewNames = Array.isArray(localReviewers) && localReviewers.length
    ? localReviewers.map(reviewer => `\`${reviewer}\``).join(', ')
    : '';
  const localReviewAfterCodeFix = localReviewNames
    ? ` The pre-PR local review for ${localReviewNames} is complete for this delivery. CI fixes and forge feedback pushes do not restart it; preserve its original reviewed head and model receipts. Run affected validation and required hosted reviews/checks on the new head.`
    : '';
  const localReviewMergeGuard = localReviewRequired && localReviewNames
    ? localReviewBlockedMergeGuard()
    : '';
  const reviewRecheckNames = Array.isArray(reviewRecheckReviewers)
    ? reviewRecheckReviewers.filter(reviewer => typeof reviewer === 'string' && (reviewer === 'copilot' || reviewer.startsWith('@'))).map(reviewer => `\`${reviewer}\``).join(', ')
    : '';
  const reviewRecheckAfterCodeFix = reviewRecheckNames
    ? ` If the CI fix changes code, repeat the configured review loop for ${reviewRecheckNames} against the new HEAD before returning to the CI wait; an earlier clean verdict does not cover changed code.`
    : '';
  const rebaseReviewNotes = [
    localReviewNames
      ? `after that rebase, preserve the completed pre-PR local phase for ${localReviewNames}; do not automatically respawn it`
      : '',
    reviewRecheckNames
      ? `repeat the configured review loop for ${reviewRecheckNames} against the rebased HEAD before re-checking CI; an earlier clean verdict does not cover changed code`
      : '',
  ].filter(Boolean);
  const rebaseReviewSuffix = rebaseReviewNotes.length ? ` ${rebaseReviewNotes.join('; ')};` : '';
  const checksCmd = gh
    ? `\`gh pr checks ${prRef} --watch --fail-fast --interval 30\`${glab ? ' (GitLab: `glab ci status`)' : ''}`
    : '`glab ci status`';
  const mergeableCmd = gh
    ? `\`gh pr view ${prRef} --json mergeable -q .mergeable\` reports \`CONFLICTING\`${glab ? ' (GitLab: `glab mr view ' + mrRef + '` shows a conflict)' : ''}`
    : `\`glab mr view ${mrRef}\` shows a conflict with the target branch`;
  const stateCmd = gh
    ? `\`gh pr view ${prRef} --json state,headRefOid\` must return \`MERGED\` and the reviewed head${glab ? ' (GitLab: `glab mr view ' + mrRef + '` must show it merged)' : ''}`
    : `\`glab mr view ${mrRef}\` must show it merged`;
  const lines = [
    localReviewMergeGuard || null,
    localReviewAfterCodeFix ? `**Code-changing CI fix gate:**${localReviewAfterCodeFix}` : null,
    gh ? buildAutoMergeHandoffInstructions(prRef, { mergeHandoff }) : null,
    `${startStep}. **Wait for CI to finish**: ${checksCmd}. "No checks reported" is AMBIGUOUS — a just-opened PR reports it while checks are still attaching, and merging on it races the CI this gate exists to wait for. Treat it as green ONLY when the repo genuinely has no CI (${gh ? '`gh workflow list` is empty / nothing in `.github/workflows` triggers on pull_request, and no external status check is configured' : 'no `.gitlab-ci.yml` and no pipeline is configured'}). If CI IS expected, wait 30s and re-check for up to 5 minutes — and if it still hasn't attached, **leave the PR open and say so**; never merge on checks that were expected but never appeared.`,
    `${startStep + 1}. **Clear whatever blocks the merge, then re-check.** A conflict-free branch may merge behind the base when required checks pass for its current head and configured reviews are satisfied. Base movement alone does not require rebasing or restarting CI. Rebase only for actual conflicts, an enforced up-to-date branch policy, or evidenced integration risk; after any resulting head change, rerun affected validation and required reviews/checks. If a check failed, read the failing job's log (${gh ? `\`gh run view --log-failed\`${glab ? ' on GitHub, `glab ci trace` on GitLab' : ''}` : '`glab ci trace`'}), identify the failure and affected head, and make a feasible evidence-driven diagnosis or recovery attempt before a hold: focused reproduction, a validated fix, or one justified diagnostic rerun. Filing an issue alone is not an attempt, and a passing rerun alone does not diagnose a flake. Never blindly retry until green or weaken tests. If the cause is fixable, run the project's tests, commit (\`fix:\` prefix, no Co-Authored-By), and push.${reviewRecheckAfterCodeFix} Then return to CI on the exact current head. Respect configured retry budgets and cap fix rounds at 5. If logs or a necessary prerequisite are unavailable, recovery is unsafe, or evidenced attempts are exhausted, preserve the PR and checkout and report the blocker and attempts as incomplete or blocked; never bypass red CI. If ${mergeableCmd}, \`git fetch origin\`, rebase onto the base branch, resolve the conflicts keeping BOTH sides' intent,${rebaseReviewSuffix} re-run the tests, \`git push --force-with-lease\`, and re-check.`,
    `${startStep + 2}. **Merge** ${gh ? 'with these flags, replacing <verified-head> with the exact head whose required CI and configured reviews passed' : 'with exactly these flags, nothing else'} — a true merge commit keeps the branch tip in the base branch's history so automated worktree cleanup can prove the branch is merged, ${gh ? 'unless the exact-head durable PortOS successor above accepted responsibility for the remaining work' : 'and any merge-deferral flag leaves the PR open after you exit'}. If it is already merged${alreadyMergedHint}, skip to the next step:`,
    '   ```bash',
    gh ? `   ${both ? '# GitHub:  ' : ''}gh pr merge ${prRef} --merge --match-head-commit <verified-head>` : null,
    // `glab mr merge` takes an MR IID or source branch — a URL is not accepted.
    glab ? `   ${both ? '# GitLab:  ' : ''}glab mr merge ${mrRef} --yes${glabDelete}` : null,
    '   ```',
    mergeEquivalentLine,
    gh ? `   ${MANAGED_WORKTREE_COMPLETION_HANDOFF}${deleteBranch ? '' : ' This workflow does not own remote branch deletion; leave the remote head intact.'}` : null,
    // Not every repo allows merge commits; a repo restricted to squash/rebase
    // rejects `--merge` outright, which would leave the PR open forever.
    gh ? `   **Merge-command failure recovery:** If the CLI exits nonzero, use the confirmation step below before attempting another merge. If it reports \`MERGED\` at <verified-head>, publication succeeded even when the CLI failed during local cleanup (for example, because the primary checkout already owns the default branch). Do not retry a successful merge. Leave the active managed local worktree and its branch to PortOS cleanup; never checkout the default branch to satisfy CLI cleanup, remove another worktree, alter its registration, or discard dirty work. Continue to the completion sentinel when this workflow requires one. Only while the PR is still unmerged may you investigate merge blockers or try an allowed merge-method fallback; a failed state lookup is inconclusive, never success.` : null,
    gh ? `   If the PR is still unmerged and the command was rejected because this repo disallows merge commits, re-check what it allows (\`gh repo view --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed\`) and merge with an allowed method instead — \`--squash\` first, else \`--rebase\`, retaining \`--match-head-commit <verified-head>\` on every attempt.` : null,
    `${startStep + 3}. **Confirm the merge before exiting**: ${gh ? 'If GitHub already affirmatively confirmed this PR merged at <verified-head>, use that result without another lookup. A zero CLI exit, a queued merge, or unknown status is not confirmation. Otherwise, ' : ''}${stateCmd}. If it is still open or was closed unmerged, investigate (failing check, merge conflict, branch protection), fix, and retry. Leave it open — saying so explicitly in your completion summary — if CI stays red after a genuine fix attempt, a conflict needs a human decision, expected checks never attached, or a branch protection you cannot satisfy blocks the merge (a required approving review, a required check only a human can trigger). Hand those to a human rather than retrying until you time out.`,
  ].filter(Boolean);
  return { lines, nextStep: startStep + 4 };
}

/**
 * Build the **merge follow-up** section — the instructions for the agent
 * `spawnReviewLoopFollowUp` spawns when no reviewer survived resolution (Review
 * Loop off, or copilot-only on a non-GitHub forge). Nothing else will touch the
 * PR, so the merge gate is CI alone (`buildCiMergeGateSteps`).
 *
 * `selfReview` is the same procedure for the other reason a follow-up has no
 * roster: the user chose self-review, so the agent reviews the change itself
 * before the CI gate instead of delegating to reviewer CLIs. It is one flag
 * rather than a fourth phase in `resolveReviewPhase` because every step below is
 * unchanged — only who reads the diff differs. What that costs is that several
 * sentences have to flip together, which is why they are a per-reason record
 * (`REVIEW_MODES`) rather than a ternary apiece.
 *
 * @param {Object} opts - PR coordinates + `verbose` (full/api path) vs compact.
 * @returns {string}
 */
export function buildMergeFollowUpSection({ prUrl, prBranch, prNumber = '', prOwner = '', prRepo = '', sourceTaskId = 'unknown', appResolveAssignment = '', verbose = false, inlineExitStep = null, mergeGateForge = 'github', inlineWorkflowStep = INLINE_REVIEW_LOOP_STEP, localReviewers = [], localReviewRequired = false, selfReview = false, mergeHandoff = false }) {
  const inline = inlineExitStep !== null;
  const hasLocalReview = Array.isArray(localReviewers) && localReviewers.length > 0;
  // How the self-review step tells the agent to read the change. Forge-derived
  // for the same reason every other command in this section is (#6846): the
  // resolve action is offered on a GitLab MR too, and a hardcoded `gh pr diff`
  // would hand a `glab` run a CLI it does not have. The `git diff` fallback is
  // forge-agnostic and stays either way.
  const prDiffCommand = mergeGateForge === 'gitlab' ? '`glab mr diff`' : '`gh pr diff`';
  // WHY this follow-up has no roster, decided once. Every sentence that differs
  // between the three reasons reads from the record below rather than re-testing
  // the discriminant, so a fourth reason is one entry instead of four scattered
  // ternaries that can disagree about what the run is responsible for.
  //
  // `exitNote` is the only field with two spellings, and deliberately: the
  // standalone exit sentence is a CLAUSE inside a longer sentence, and the
  // no-review case truncates there rather than lowercasing its own `inline`
  // form, so neither survives being derived from the other.
  const REVIEW_MODES = {
    // The user declined to DELEGATE, not to review. `steps` runs before the CI
    // gate so its fixes are part of what CI then verifies; reviewing after a
    // green run would either re-open the gate or land unreviewed code. Spelled
    // out rather than delegated to a slashdo body because this agent has no
    // reviewer to invoke — there is no invocation recipe to inline, only a
    // standard to hold itself to.
    self: {
      headingPrefix: 'Self-Review & ',
      label: () => 'No delegated reviewer is configured for this PR — you are its reviewer, and once you have reviewed it nothing else will',
      objective: inline ? 'Review it yourself, then land it once CI is green.' : 'Your job is to review it yourself and then land it once CI is green.',
      exitNote: inline
        ? 'Do NOT delegate a second code review to another agent or CLI — your own pass above is the whole review.'
        : 'do NOT delegate a second code review to another agent or CLI — your own pass above is the whole review; ',
      steps: [
        `1. **Review the change yourself, before the CI gate.** Read the full diff this request proposes (${prDiffCommand} against its head, or \`git diff <base>...HEAD\` in the checkout) and review it as a reviewer would: correctness bugs first, then contract, compatibility and data-safety breaks, then reuse and simplification. Review this change and directly affected contracts only — report verified defects and established-convention violations with concrete evidence, including nits and warnings. Resolve every accepted finding regardless of severity; reject subjective preferences or irrelevant rules with rationale. Previously accepted rules are revisable. Prefer investing effort in high-quality fixes. Reassess value and feasibility before retiring a rule that is no longer useful or has no current solution worth pursuing; remove it from linting or quality scanning with concise rationale. Difficulty alone is not an exemption, and reassessment is not permission to hide a known important defect merely to pass checks. Do not broaden into an unrelated repository-wide audit.`,
        '2. **Fix what you found, on this branch.** Commit the fixes (`fix:` prefix, no Co-Authored-By) and push before the gate below, so CI verifies the reviewed state rather than the state you reviewed. If a finding needs a product decision you cannot make, leave the PR open and say so in your completion summary instead of merging past it.',
      ],
    },
    // A pre-PR local phase already reviewed; only the PR-SIDE roster is empty.
    local: {
      headingPrefix: '',
      label: () => `The pre-PR local review for ${localReviewers.map(reviewer => `\`${reviewer}\``).join(', ')} has completed; no PR-side code reviewer is configured. The completed local phase survives later feedback pushes and conflict rebases without another automatic local reviewer${localReviewRequired ? '; a `review-blocked` result leaves the PR/MR open until the required review completes' : ''}.`,
      objective: inline ? 'Land it yourself once CI is green.' : 'Your job is to land it once CI is green.',
      exitNote: inline
        ? 'Do NOT start a second PR-side code review — the pre-PR local review is the only configured review.'
        : 'do NOT start a second PR-side code review — the pre-PR local review is the only configured review; ',
      steps: [],
    },
    // Review Loop off, or every configured reviewer stripped: nothing reviews.
    none: {
      headingPrefix: '',
      label: () => 'No code review was requested for this task, so nothing else will merge this PR',
      objective: inline ? 'Land it yourself once CI is green.' : 'Your job is to land it once CI is green.',
      exitNote: inline ? 'Do NOT start a code review — none is configured for this task.' : 'do NOT start a code review — ',
      steps: [],
    },
  };
  const mode = REVIEW_MODES[selfReview ? 'self' : hasLocalReview ? 'local' : 'none'];

  // PortOS opens GitLab MRs via `glab` too, so a GitLab host must not be handed
  // `gh` commands. The caller resolved that once — its override first, the
  // persisted PR host only as the fallback — and hands the answer down here.
  // This arm used to re-derive it from the host for a non-inline gate, which
  // told a self-managed GitLab run to land its MR with `gh pr merge` (#6846).
  const gate = buildCiMergeGateSteps(mode.steps.length + 1, {
    prRef: `"${prUrl}"`,
    mrRef: prNumber !== '' ? `${prNumber}` : '<MR_NUMBER>',
    forge: mergeGateForge,
    localReviewers,
    localReviewRequired,
    mergeHandoff,
    // An inline run reached this gate through plain `git`/`gh` — it never ran
    // `/do:pr`, so a saved slashdo merge default can't have landed the PR for it.
    alreadyMergedHint: inline ? '' : undefined,
  });
  const steps = [
    ...mode.steps,
    ...gate.lines,
    inline
      ? `${gate.nextStep}. ${inlineExitStep} ${mode.exitNote}`
      : `${gate.nextStep}. Exit. Do NOT run \`/do:push\`, do NOT open a new PR, and ${mode.exitNote}landing this PR is the whole job.`,
  ];
  const prDetails = verbose ? [
    '',
    'PR Details:',
    `- **URL**: ${prUrl}`,
    `- **Branch**: \`${prBranch}\``,
    prNumber !== '' ? `- **Number**: ${prNumber}` : null,
    prOwner && prRepo ? `- **Repo**: ${prOwner}/${prRepo}` : null,
    appResolveAssignment ? null : `- **Source task**: ${sourceTaskId}`,
  ].filter(Boolean) : [];

  return [
    `## ${mode.headingPrefix}Merge ${inline ? 'Gate' : 'Follow-up (PRIMARY OBJECTIVE)'}`,
    inline
      ? `This runs as **step ${inlineWorkflowStep} of the Completion Workflow above**, against the PR you just opened on \`${prBranch}\` (\`${prUrl}\` / \`${prNumber}\` are the shell variables you captured there). **${mode.label()} ${mode.objective}**`
      : `${appResolveAssignment || `A previous agent finished the work for source task **${sourceTaskId}** and opened **PR ${prUrl}** on \`${prBranch}\`.`} **${mode.label()} ${mode.objective}**`,
    '',
    ...steps,
    '',
    '**Hard stop:** if CI is still red after 5 fix rounds, or a conflict needs a product decision you can\'t make, post a PR comment summarising exactly what is blocking the merge and exit with the PR left open. Do not force a merge over red CI.',
    ...prDetails,
  ].join('\n');
}

/**
 * The checkout is detached at the reviewed head because the PR's head branch IS the
 * default branch (a release PR). Review fixes pushed straight to it would skip the
 * normal PR flow, so the only way to change that head is a new branch and PR.
 */
export const DEFAULT_BRANCH_HEAD_GUIDANCE = 'This checkout is DETACHED at the PR head commit because the PR\'s head branch is the repository\'s default branch. Do NOT commit to it and NEVER push to the head branch. Read, test and gate the exact reviewed commit; if a fix is required, cut a new branch from it, push that branch and open its own PR against the default branch.';

export function buildDefaultBranchHeadInstructions(branch, headIsDefaultBranch) {
  if (!headIsDefaultBranch || !branch) return '';
  return `Head branch \`${branch}\` is the default branch: ${DEFAULT_BRANCH_HEAD_GUIDANCE} A release PR is otherwise gated on CI and merged as-is, so the merge steps below still apply to the PR itself.\n\n`;
}

/** Explicit pushes preserve fork destinations without changing repository-wide Git defaults. */
export function buildForkBranchInstructions(branch, forkHead) {
  const fork = normalizeForkHead(forkHead);
  if (!fork || !branch) return '';
  return `Fork checkout: local branch \`${forkLocalBranch(branch, fork)}\` tracks the contributor's \`${branch}\`. For every push use \`git push --no-follow-tags ${shellQuote(forkRemoteName(fork.ownerLogin))} ${shellQuote(`HEAD:refs/heads/${branch}`)}\` (add --force-with-lease only when the workflow authorizes a rebase). This destination applies to all push steps below. Keep this local branch checked out; never push it to origin or delete the contributor's remote branch.\n\n`;
}
