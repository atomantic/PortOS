import { buildAutoMergeHandoffInstructions, MANAGED_WORKTREE_CLEANUP_CONTRACT } from '../../lib/mergeGateContract.js';
import { forgeDispatchLabels } from '../../lib/dispatchLabels.js';
import { RECONCILE_AGENT_ID_PLACEHOLDER } from '../../lib/claimContinuation.js';
import { agentApiCurl } from '../../lib/agent/agentApiToken.js';
import { localApiBaseUrl } from '../../lib/networkExposure.js';
import { shellQuote } from '../../lib/shellQuote.js';
import { getIssueDispatchHint } from '../github/github.js';
import { resolveForgeExecOptions } from '../forgeExecOptions.js';
import { issueNumberFromRef } from '../issueReconcile.js';
import { ledgerPath, recordVerdictInstruction } from '../supersededLedger.js';
import { readGithubPromptRequirements } from '../promptSections/githubRequiredCi.js';
import { buildGithubRequiredCiWait } from '../taskPromptDefaults/catalog/guidance.js';

/** An action is ON unless the config explicitly set it to false (opt-out). */
export const actionOn = (actions, key) => actions?.[key] !== false;

/**
 * Which in-flight branches have an enabled action? Pure — drives both the
 * drain gate (dispatch nothing when empty → park) and the prompt payload.
 * @param {object[]} inFlight - reconcile()'s inFlight entries (with `state`)
 * @param {object} actions - the per-app action toggles
 */
export function filterActionable(inFlight, actions) {
  return inFlight.filter((b) => {
    if (b.openPr?.isDraft) return false;
    if (b.state === 'COMPARE_SHIPPED_CLAIM') return actionOn(actions, 'cleanupMerged');
    if (b.state === 'ABANDONED_WIP') return actionOn(actions, 'finishAbandoned');
    if (b.state === 'NEEDS_PR') return actionOn(actions, 'openPr');
    if (b.state === 'CONFLICTED') return actionOn(actions, 'resolveConflicts');
    if (b.state === 'IN_REVIEW') return actionOn(actions, 'resolveConflicts') || actionOn(actions, 'autoMerge');
    return false;
  });
}

// A branch is only worth finishing if its work is still NEEDED. Anything that
// sat while the default branch moved may hold a feature that was since solved a
// different way there — merging it then REGRESSES the default branch instead of
// adding to it, and it is the one failure a "verify the work is complete" gate
// cannot catch, because the work IS complete; it is just no longer wanted.
//
// The tell is never `git status` or the branch's own changelog entry — both read
// as healthy WIP. It is the collision set: the files this branch touches that the
// default branch has also changed since they diverged. So the deterministic pass
// hands the agent that list, and this gate makes reading it step one, BEFORE any
// commit, rebase, or conflict resolution. Resolving a conflict is the trap —
// mechanically reconcilable and semantically wrong, it launders a regression into
// a merge that looks intentional.
//
// Precedent: a branch 101 commits behind held "merge a task's PR on green CI when
// no reviewer is configured", whose collision files (agentWorktreeCleanup.js,
// the CoS constants) had meanwhile grown a strictly richer three-way completion
// policy on the default branch. Its tests passed and its changelog entry read
// fine; only the collision files showed it had been superseded.
const supersessionGate = ({ collisionPaths = [], behind } = {}) => {
  const drift = typeof behind === 'number' && behind > 0
    ? `This branch is ${behind} commit(s) behind the default branch.`
    : 'This branch may have drifted from the default branch.';
  if (!collisionPaths.length) {
    return `${drift} Nothing it touches has changed on the default branch since it diverged, so supersession is unlikely — but if a rebase does surface a conflict, treat it as the signal below rather than something to mechanically resolve.`;
  }
  // The full set already has its own line in the prompt block; the prose needs
  // only enough to make the instruction concrete. Collisions are ranked
  // signal-first, so the head of the list is the part worth naming inline.
  const shown = collisionPaths.slice(0, 6);
  const more = collisionPaths.length > shown.length ? ` (+${collisionPaths.length - shown.length} more, listed above)` : '';
  return [
    `${drift} **Before anything else, check the work is still needed.**`,
    `The default branch has ALSO changed these files since this branch diverged: ${shown.map((p) => `\`${p}\``).join(', ')}${more}.`,
    'For each, read the default branch\'s current version and compare it to what this branch does there. You are looking for one thing: has the default branch already solved this branch\'s problem, by any means? A differently-named function, a policy object where this branch has a boolean, a scheduled tick where this branch has a watcher — all count. It does not need to look like this branch\'s approach to have replaced it.',
    'If it HAS been solved there, this branch is SUPERSEDED: stop, do not commit, rebase, resolve, or merge anything, and report it as superseded naming the file(s) and what on the default branch replaced it. Merging it would undo work already shipped. Say so plainly rather than resolving the conflict — a conflict you can resolve is exactly how a regression gets in looking deliberate.',
    recordVerdictInstruction(ledgerPath()),
    'The completion pass checks the verdict and retires an eligible branch and clean checkout. A verdict does not make local edits disposable. Report a dirty checkout as superseded delivery with cleanup held (worktree-dirty), and leave its files untouched. Write the verdict only at the absolute ledger path above so the running PortOS instance can read it.',
    'Only once you have confirmed the work is still needed, continue.'
  ].join(' ');
};

// Verify before publication without rewriting a branch just because the base
// advanced. Conflicts, enforced policy and concrete integration risk still need
// recovery followed by fresh validation on the resulting head.
const verifyGate = 'Fetch the default branch for comparison before opening or updating a PR; inspect semantic overlap and supersession. Rebase only for actual conflicts, an enforced up-to-date branch policy, or evidenced integration risk. Base movement alone does not require a rebase or another CI run; this overrides mandatory base-sync instructions in delegated slashdo workflows. Run the test suites for the workspaces the diff touches (`cd server && npm test`, `cd client && npm test`) plus lint, and read the result. After changing the head, rerun affected validation and required reviews/checks. If anything fails, fix it on the branch and re-run; if you cannot get it green, stop and report which suite fails and why. Never push a branch whose tests you have not seen pass.';

// A measured backlog and durable server receipt can transfer pending CI.
// Immediate merges still require the current-head CI and ownership gates.
// `pr` is the PR's number when the branch already has one, else the `<num>`
// placeholder the agent fills in after opening it.
export const driveToMerge = (pr, { mergeHandoff = false, requirements = null } = {}) => [
  buildAutoMergeHandoffInstructions(pr, { mergeHandoff }),
  'Opening (or approving) the PR is NOT the end state — a green PR left open is still an unfinished branch that this task will simply re-drive on its next run.',
  'A conflict-free branch with passing current-head required checks and satisfied configured reviews may merge behind the default branch. Base movement alone does not require rebasing or restarting CI.',
  buildGithubRequiredCiWait(pr, requirements),
  'Retain ownership while CI is pending unless the server accepts an exact-head backlog handoff; elapsed waiting time alone is not completion.',
  'If a required check FAILS, fix it on the branch, push, and re-poll (max 3 rounds); if it is still red after that, leave the PR open and report exactly which check failed.',
  'Record the exact local branch head whose checks and configured reviews passed as <verified-head>; immediately before merging, repeat the ownership/policy Recheck and require the forge PR head to equal that same head. If either changed, stop and revalidate. Every merge attempt, including a method retry, must retain --match-head-commit <verified-head>.',
  `Once every required check is green AND the PR is MERGEABLE, merge without implicit local teardown: \`gh pr merge ${pr} --merge --match-head-commit <verified-head>\`. On a disallowed method retry with \`gh pr merge ${pr} --squash --match-head-commit <verified-head>\`, then \`gh pr merge ${pr} --rebase --match-head-commit <verified-head>\`. Never \`--auto\`: a queued merge outlives this run.`,
  MANAGED_WORKTREE_CLEANUP_CONTRACT,
].join(' ');

// These steps supply both the legacy inline instruction and the batch procedures.
function endStateSteps(state, actions, { prNumber, worktreePath, collisionPaths, behind, mergeHandoff = false, requirements = null, batch = false } = {}) {
  if (state === 'COMPARE_SHIPPED_CLAIM') return [['Compare only', [
    'Read the local commits against the current default branch, not just the merged issue or closed PR. Inspect staged and unstaged changes, untracked files, and any interrupted merge separately. Do not edit, resolve conflicts, push, reopen, merge or remove anything in this checkout.',
    'If there is a worthwhile difference, report the exact delta and an isolated follow-up; leave the original intact. If all work is redundant, record a SUPERSEDED verdict including the supplied replacement merge SHA and set `comparedDefaultTip` to the supplied default-branch SHA. Only record the revision you actually checked. The scheduler handles safe cleanup; do not run cleanup commands yourself.',
    recordVerdictInstruction(ledgerPath()),
  ].join(' ')]];
  const canMerge = actionOn(actions, 'autoMerge');
  const merge = () => ['Drive to merge', driveToMerge(prNumber ? String(prNumber) : '<num>', { mergeHandoff, requirements })];
  const stillNeeded = () => [
    collisionPaths?.length ? 'Still needed? (with collisions)' : 'Still needed? (without collisions)',
    supersessionGate({ collisionPaths, behind }),
  ];
  const verify = ['Verify before publishing', verifyGate];
  const openingSteps = open => batch ? [verify, open] : [open, verify];
  const stopAfterOpening = ['Stop after opening the PR', 'Do NOT merge (auto-merge is disabled) — stop once the PR is open and report its URL.'];

  if (state === 'ABANDONED_WIP') {
    // The uncommitted tree is the entire deliverable. Assess it before committing.
    const where = worktreePath ? `\`${worktreePath}\`` : 'the branch\'s worktree';
    const assess = `This branch has UNCOMMITTED work in ${where}. Inspect its existing commits and any open PR as well. Nothing is lost, but nothing lands either until you finish it. Working INSIDE that worktree, run \`git status\` and \`git diff\` (plus inspect every untracked file) and read the WHOLE change set before touching anything. Recover the intended deliverable from the task/issue context, the diff, and its tests; then finish incomplete code, remove stubs/TODOs/placeholders, repair half-renamed symbols, and run the touched workspaces' test suites. Do not merely inventory unfinished work and leave it for another run.`;
    const bail = 'If the work is still needed but you genuinely cannot finish it because required intent, credentials, or an external dependency is unavailable, preserve it and report the concrete blocker. That is the exceptional blocked outcome, not the default for an incomplete diff.';
    const commit = 'If it IS finished, commit it on this branch (a message that states what changed and why — never a bare "wip"), then update the existing PR if one is open. Otherwise ship it with `/do:pr --no-merge` (by hand, if slash commands are unavailable: self-review the diff, `git push -u origin <branch>`, then `gh pr create` with a Summary + Test plan).';
    return [
      stillNeeded(),
      ['Uncommitted work', `${assess} ${bail}`],
      ...openingSteps(['Commit and open the PR', commit]),
      canMerge ? merge() : stopAfterOpening,
    ];
  }
  if (state === 'NEEDS_PR') {
    const readiness = 'Verify the branch\'s work is complete and ready (tests pass, no stubs/TODO markers). If it is incomplete, finish it on this branch and verify the completed behavior; do not merely report it for another run, and do not open a half-baked PR. Preserve it without shipping only when required intent, credentials, or an external dependency makes completion genuinely impossible, and report that concrete blocker.';
    // Keep delivery with the coordinator by passing --no-merge to slashdo,
    // regardless of the machine's saved defaults.
    const openPr = '`/do:pr --no-merge` — its reviewer loop runs, and the PR is left for the gate below rather than queued for auto-merge (by hand, if slash commands aren\'t available in your context: self-review the diff and fix what you find, `git push -u origin <branch>`, then `gh pr create` with a Summary + Test plan)';
    return [
      stillNeeded(),
      ['Check branch readiness', readiness],
      ...openingSteps(['Open the PR', `If ready, ship it with ${openPr}.`]),
      canMerge ? merge() : stopAfterOpening,
    ];
  }
  if (state === 'CONFLICTED') {
    return [
      stillNeeded(),
      ['Resolve conflicts', 'If it is still needed: rebase the branch onto the default branch, resolve all conflicts, run the tests, and push.'],
      verify,
      canMerge ? merge() : ['Stop after resolving conflicts', 'Do NOT merge (auto-merge is disabled) — stop once the conflicts are resolved and pushed, and report the PR\'s URL.'],
    ];
  }
  // Existing PRs retain their own review workflow.
  const review = 'Drive the open PR toward green: inspect any existing review feedback and address it.';
  return [
    ['Address existing review feedback', review],
    ...(canMerge
      ? [['Check merge eligibility', 'Merge ONLY when CI is green and the PR is MERGEABLE.'], merge()]
      : [['Stop when ready to merge', 'Do NOT merge (auto-merge is disabled) — stop once the PR is green and ready for the user to merge.']]),
  ];
}

/** Per-state instruction for a single branch, with its own facts inline. */
export function desiredEndState(state, actions, ctx) {
  return endStateSteps(state, actions, ctx).map(([, text]) => text).join(' ');
}

/**
 * Stable signature of an actionable set — used by the perpetual drain to detect
 * PROGRESS between dispatches. A productive coordinator run advances branches
 * through states (NEEDS_PR → IN_REVIEW → merged/cleaned) or removes them, all of
 * which change this signature; a run that leaves the SAME branches in the SAME
 * states (a `NEEDS_PR` branch the agent judged "not ready", an `IN_REVIEW` PR
 * blocked on human review / red CI) produces an identical signature, which the
 * generator treats as "no progress → park" instead of re-dispatching an
 * identical coordinator back-to-back. Order-independent (sorted).
 *
 * Deliberately does NOT include `openPr.mergeable`. GitHub computes mergeability
 * asynchronously and answers `UNKNOWN` until it lands, so that field flaps
 * UNKNOWN → MERGEABLE → UNKNOWN across consecutive reads of a completely static
 * PR — which this guard would read as PROGRESS and re-dispatch on forever. It also
 * carries no information the signature loses: `CONFLICTING` is what makes
 * `classifyBranch` return CONFLICTED, so every real mergeability transition
 * already shows up in `state`.
 *
 * @param {object[]} actionable - post-filterActionable branches
 * @returns {string}
 */
export function actionableSignature(actionable) {
  return actionable
    .map((b) => `${b.branch}:${b.state}:${b.openPr?.number ?? 'none'}${b.tip ? `:${b.tip}` : ''}${b.closedClaimReplacement ? `:${b.closedClaimReplacement.mergeCommit}` : ''}`)
    .sort()
    .join('|');
}

/**
 * Select the deterministic prefix a single coordinator should receive. The
 * reconciler has already prioritized the full set, so slicing here preserves
 * that ordering and lets the next drain dispatch pick up the remainder after
 * this batch makes progress. Absent/invalid limits retain the legacy all-at-once
 * behavior for hand-authored task records that predate the setting.
 * @param {object[]} inFlight
 * @param {number} branchesPerAgent
 * @returns {object[]}
 */
export function limitBranchesForAgent(inFlight, branchesPerAgent) {
  if (!Array.isArray(inFlight)) return [];
  if (!Number.isInteger(branchesPerAgent) || branchesPerAgent < 1) return inFlight;
  return inFlight.slice(0, branchesPerAgent);
}

/**
 * The recommended `model:`/`effort:` line for one issue-derived branch, or ''
 * when the branch is not issue-derived, the issue carries neither label, or
 * the forge read fails. A failed read must never block or reshape
 * reconciliation: `getIssueDispatchHint` already collapses every failure mode
 * to `status: 'unavailable'` and never rejects, but the `.catch` here holds
 * that guarantee even if a future forge implementation (or a test double)
 * throws instead — this call site is the one place the "never block" rule
 * actually has to hold, so it doesn't trust the callee alone to keep it.
 * @param {string} branchName
 * @param {string} [repoPath] - repo dir gh resolves the remote from
 * @returns {Promise<string>}
 */
async function dispatchHintLineForBranch(branchName, repoPath, forgeAccount = null) {
  const issueNumber = issueNumberFromRef(branchName);
  if (!issueNumber) return '';
  // Same per-repo credential as the PR scan, or a secondary-account repo's
  // labels read as unavailable and the routing hint is silently dropped.
  const hint = await resolveForgeExecOptions(repoPath, { forgeAccount })
    .then(({ cwd, env }) => getIssueDispatchHint(issueNumber, { cwd, env }))
    .catch(() => ({ status: 'unavailable', model: null, effort: null }));
  if (hint.status !== 'known' || (!hint.model && !hint.effort)) return '';
  // Rendered from the shared vocabulary rather than hand-spelled, so this line
  // cannot drift from the tiers/levels a filer writes. Canonical GitHub spelling:
  // getIssueDispatchHint is gh-only, and this is prose for a coordinator prompt,
  // not a label being applied to a forge.
  const parts = forgeDispatchLabels({ model: hint.model, effort: hint.effort });
  return `- Recommended dispatch (issue #${issueNumber}'s labels): ${parts.join(', ')} — run this branch's work at that capability/effort.`;
}

/**
 * Render the actionable in-flight branch set into the coordinator prompt body
 * (injected as `{inFlightBranches}`). Async because each issue-derived branch
 * gets one forge read for its issue's `model:`/`effort:` labels — see
 * `dispatchHintLineForBranch`.
 * @param {object[]} inFlight - actionable branches (post-filterActionable)
 * @param {{ defaultBranch:string, actions:object, branchesPerAgent?:number, repoPath?:string, appId?:string, app?:object }} ctx
 *   `appId` adds each branch's pre-mutation ownership recheck command.
 * @returns {Promise<string>}
 */
export async function formatInFlightForPrompt(inFlight, { app, defaultBranch, actions, branchesPerAgent, repoPath, appId, detachedWorktrees = [], mergeHandoff = false } = {}) {
  // One gh round-trip per issue-derived branch — resolved in parallel (not
  // inline in the loop below) so N branches cost one round-trip's latency,
  // not N of them in series.
  const [dispatchLines, requirements] = await Promise.all([
    Promise.all(inFlight.map((b) => dispatchHintLineForBranch(b.branch, repoPath, app?.forgeAccount ?? null))),
    Promise.all(inFlight.map((b) => {
      if (!app || b.state === 'COMPARE_SHIPPED_CLAIM' || !actionOn(actions, 'autoMerge')) return null;
      const base = b.openPr?.baseRefName;
      // Share the default-base cache with claims and PLAN.md runs.
      return readGithubPromptRequirements(app, { base: base === defaultBranch ? null : base });
    })),
  ]);
  const lines = [`Default branch: \`${defaultBranch}\`. Branches to reconcile (${inFlight.length}):`, ''];
  if (Number.isInteger(branchesPerAgent) && branchesPerAgent > 0) {
    lines.splice(1, 0, `This coordinator run is limited to up to ${branchesPerAgent} branch(es); finish every branch listed below before reporting done.`);
  }
  // This list is a scan from before dispatch; somebody can take a branch after
  // it. The first recheck comes before the run itself enters the checkout:
  // workers outside PortOS are seen only by activity there, so the run's own
  // would refuse the branch (#26389).
  if (appId && inFlight.some(b => b.state !== 'COMPARE_SHIPPED_CLAIM')) {
    lines.splice(lines.length - 1, 0, '', 'Ownership recheck: run a branch\'s "Recheck" command before anything else touches that branch, and again immediately before its merge. Before anything else means before a command (even `git status`), a shell or a sub-agent enters its checkout, before you create a checkout for it, and before any edit, commit, rebase, push, PR change, move or removal. Workers outside PortOS are noticed only by the activity in a checkout, so your own activity there would get the branch refused. Require a parsed JSON response with admitted:true. On admitted:false, an HTTP/auth/transport error or unreadable JSON, leave that branch and its checkout untouched and report it as held by a live owner with the returned reason — somebody else works on it now. A successful Recheck also reserves that branch for this run until it ends, so no claim run can take it mid-mutation and your own work in it does not count against you.');
  }
  if (inFlight.some(branch => branch.manualHandoff)) {
    lines.push('The operator confirmed external agents are idle. Finish assigned local branches regardless of who created the checkout. Respect every ownership recheck. For an existing PR, compare its repository, branch and current head to the local commits before writing. Integrate and test unique work on both sides without overwriting either. Reuse that PR and verify all intended changes reached the merged head. Leave cleanup to the completion scan.', '');
  }
  const batch = inFlight.length > 1;
  const defaultRequirements = requirements.find(entry => entry?.base === defaultBranch);
  const batchSteps = batch ? inFlight.map(b => endStateSteps(b.state, actions, {
    collisionPaths: b.collisionPaths?.length ? ['<collision-files>'] : [],
    mergeHandoff,
    requirements: defaultRequirements,
    batch,
  })) : [];
  if (batch) {
    const procedures = new Map(batchSteps.flat());
    lines.push('### Procedures', '',
      'Follow the procedures in each branch’s Do line in order. Use its own drift and worktree facts and substitute its listed files for `<collision-files>`.');
    if (procedures.has('Drive to merge')) {
      lines.push('Use the branch’s existing or newly opened PR number for `<num>`. If the branch lists its own CI wait, use that wait in Drive to merge.');
    }
    lines.push('', ...Array.from(procedures, ([name, text]) => `- **${name}** — ${text}`), '');
  }
  inFlight.forEach((b, i) => {
    const pr = b.openPr ? ` — PR #${b.openPr.number} (${b.openPr.mergeable})${b.openPr.url ? ` ${b.openPr.url}` : ''}` : ' — no PR';
    lines.push(`### \`${b.branch}\` [${b.state}]${pr}`);
    if (b.worktreePath) lines.push(`- Worktree: \`${b.worktreePath}\`${b.state === 'ABANDONED_WIP' ? ' (holds UNCOMMITTED work — read it before doing anything)' : ''}`);
    if (b.closedClaimReplacement) {
      const { issue, closedPrs, mergedPr, mergeCommit, baseTip } = b.closedClaimReplacement;
      lines.push(`- Shipped issue #${issue}: merged PR #${mergedPr} (${mergeCommit}); local delivery PR(s) ${closedPrs.map(n => '#' + n).join(', ')} closed without merging.`);
      lines.push(`- Scanned default tip: ${baseTip}. Scanned local tip: ${b.tip}. Uncommitted paths: ${b.dirtyPaths?.join(', ') || 'none'}.`);
    }
    if (appId && b.state !== 'COMPARE_SHIPPED_CLAIM') {
      // `{agentId}` is filled at spawn (`injectReconcileAgentId`): the run has no id yet.
      const payload = JSON.stringify({
        action: 'check', appId, branch: b.branch, ...(b.worktreePath ? { worktreePath: b.worktreePath } : {}),
        agentId: RECONCILE_AGENT_ID_PLACEHOLDER,
      });
      // The shell that asks must not itself stand in the checkout it asks about.
      lines.push(`- Recheck: \`${repoPath ? `cd ${shellQuote(repoPath)} && ` : ''}${agentApiCurl({ apiBase: localApiBaseUrl(), path: '/api/cos/claim-ownership', payload })}\``);
    }
    // A never-pushed NEEDS_PR branch reads identically to a pushed one in this
    // block, and the difference decides whether the push needs `-u`. State it
    // rather than making the agent infer it from a missing PR link.
    if (b.hasUpstream === false && b.state === 'NEEDS_PR') {
      lines.push(batch
        ? '- Never pushed: no upstream on `origin`. Create it with `git push -u origin <branch>`.'
        : '- Never pushed: no upstream on `origin` — the push that opens the PR must create one (`git push -u origin <branch>`).');
    }
    // Lease on the scanned published head so a concurrent push is refused, not overwritten (#22984).
    if (b.unpublishedFastForward) {
      const { localHead, publishedHead } = b.unpublishedFastForward;
      lines.push(`- Unpublished fast-forward: the local branch head \`${localHead}\` is strictly ahead of the PR's published head \`${publishedHead}\` and no owner remains to publish it. Verify before publishing (run the repository's pre-push gate, e.g. \`npm run pregate\` where it exists, plus the touched workspaces' tests), then push with \`git push --force-with-lease=${b.branch}:${publishedHead} origin ${b.branch}\`. If the lease is refused or the published head is no longer \`${publishedHead}\`, do not force it: stop and report the branch as held (delivery-head-moved). Once published, continue with this branch's Do line.`);
    }
    if (b.deliveryRepair) {
      lines.push(`- Delivery repair at scanned head ${b.deliveryRepair.head}: recheck the head and inspect failed checks, conflicts or requested changes before editing. Fix and test the cause, not just rerun unchanged failures. Follow required checks and reviews to merge, then verify cleanup. Do not reset the original task's retry budget.`);
    }
    if (typeof b.behind === 'number') {
      lines.push(`- Drift: ${b.behind} commit(s) behind \`${defaultBranch}\`${typeof b.ahead === 'number' ? `, ${b.ahead} ahead` : ''}`);
    }
    // Listed as their own line, not just inside the prose instruction, so the
    // agent can act on the set directly (open these files) without re-deriving it.
    if (b.collisionPaths?.length) {
      lines.push(`- Also changed on \`${defaultBranch}\` since this branch diverged (**read these first — they are where supersession shows up**): ${b.collisionPaths.map((p) => `\`${p}\``).join(', ')}`);
    }
    if (dispatchLines[i]) lines.push(dispatchLines[i]);
    if (batch) {
      const base = requirements[i]?.base ?? b.openPr?.baseRefName;
      const steps = batchSteps[i].map(([name]) => (
        name === 'Drive to merge' && b.openPr?.number ? `${name} (PR #${b.openPr.number})` : name
      ));
      lines.push(`- Do: ${steps.join(' → ')}`);
      if (base && base !== defaultBranch && actionOn(actions, 'autoMerge')) {
        lines.push(`- CI wait: ${buildGithubRequiredCiWait(String(b.openPr?.number ?? '<num>'), requirements[i] ?? { base })}`);
      }
    } else {
      lines.push(`- Do: ${desiredEndState(b.state, actions, {
        prNumber: b.openPr?.number,
        worktreePath: b.worktreePath,
        collisionPaths: b.collisionPaths,
        behind: b.behind,
        mergeHandoff,
        requirements: requirements[i],
      })}`);
    }
    lines.push('');
  });
  // An inventory observation never grants the coordinator removal authority.
  const unmanaged = detachedWorktrees.filter((d) => !d.managed);
  if (unmanaged.length) {
    lines.push(`Detached worktrees at commits already on \`${defaultBranch}\`, outside PortOS's managed roots (${unmanaged.length}):`, '');
    for (const d of unmanaged) {
      lines.push(`### Detached worktree \`${d.path}\``);
      lines.push('- Do: retain this unmanaged checkout and report worktree-unmanaged-location. Do not unlock, alter or remove it; this review batch grants no cleanup authority for unrelated checkouts.', '');
    }
  }
  return lines.join('\n');
}
