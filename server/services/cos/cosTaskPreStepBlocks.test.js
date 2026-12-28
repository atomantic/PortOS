/**
 * Tests for the CoS prompt PRE-STEP layer (`cosTaskPreStepBlocks.js`) — the
 * static prompt-fragment builders the claim prompts substitute (author filter,
 * exclude labels, swarm) and the shared perpetual-drain brakes.
 *
 */

import { describe, it, expect, vi } from 'vitest';

import {
  applyPerpetualDrainCap,
  applyReleaseOptions,
  buildImprovementTaskDescription,
  resolveIssueAuthorFilterBlock,
  resolveIssueExcludeLabelsBlock,
  resolveIssueMinAgeRuleBlock,
  resolveIssueReconcileBlock,
  resolveReconcileDrainGate,
  resolveSwarmBlock,
} from './cosTaskPreStepBlocks.js';
import { DISPATCH_HINT_FANOUT_GUIDANCE } from '../../lib/dispatchLabels.js';

const reconcileIssues = vi.hoisted(() => vi.fn());
const releaseAbandonedClaims = vi.hoisted(() => vi.fn(async () => 1));
const agentSnapshot = vi.hoisted(() => vi.fn(async () => ({ trusted: true, agents: {} })));
vi.mock('../git/status.js', async original => ({ ...await original(), getDefaultBranch: vi.fn(async () => 'trunk') }));
vi.mock('./cosState.js', async original => ({ ...await original(), readAgentsStateForSafetyCheck: agentSnapshot }));
vi.mock('../issueReconcile.js', async original => ({ ...await original(), reconcile: reconcileIssues, releaseAbandonedClaims }));
vi.mock('../blockedIssueReconcile.js', async original => ({
  ...await original(), gatherBlockedIssueState: async () => null,
}));
vi.mock('../../lib/workTracker.js', async original => ({
  ...await original(), resolveAppWorkTracker: async () => ({ resolved: 'gitlab' }),
}));

describe('resolveIssueReconcileBlock', () => {
  const app = { id: 'example', name: 'Example', repoPath: '/repos/example', forgeAccount: 'pinned-user' };

  it('releases abandoned claims using the checkout before parking a scan with no zombies', async () => {
    const abandoned = [{ number: 42 }];
    reconcileIssues.mockResolvedValueOnce({
      abandoned, forge: 'gitlab', repoSpec: 'gitlab.example.com/example/repo',
      fullName: 'example/repo', zombies: [], stalled: [], reserved: [],
    });
    const parkPerpetual = vi.fn(async () => { expect(releaseAbandonedClaims).toHaveBeenCalledOnce(); });

    expect(await resolveIssueReconcileBlock(app, 'issue-reconcile', {}, { parkPerpetual })).toEqual({ skip: true });
    expect(releaseAbandonedClaims).toHaveBeenCalledWith(abandoned, {
      forge: 'gitlab', repoSpec: 'gitlab.example.com/example/repo', fullName: 'example/repo', repoPath: app.repoPath,
      forgeAccount: 'pinned-user',
    });
    expect(parkPerpetual).toHaveBeenCalledWith('issue-reconcile', app.id, {
      reason: 'no-zombie-issues', actionableCount: 0, signature: null,
    });
  });

  it('passes the issues and tickets live agents of this app hold to the scan', async () => {
    const agent = (status, metadata) => ({ status, metadata: { sourceWorkspace: app.repoPath, ...metadata } });
    agentSnapshot.mockResolvedValueOnce({
      trusted: true,
      agents: {
        pinned: agent('running', { claimBranch: 'claim/issue-11' }),
        subAgent: agent('paused', { worktreeBranch: 'cos/task-a/issue-12/agent-b' }),
        numbered: agent('running', { issueNumber: '13' }),
        ticket: agent('running', { jiraTicketId: 'PROJ-14', claimBranches: ['claim/PROJ-15'] }),
        finished: agent('completed', { claimBranch: 'claim/issue-16' }),
        elsewhere: agent('running', { sourceWorkspace: '/repos/other', claimBranch: 'claim/issue-17' }),
      },
    });
    reconcileIssues.mockClear();
    reconcileIssues.mockResolvedValueOnce(null);

    await resolveIssueReconcileBlock(app, 'issue-reconcile', {}, {});
    const { activeAgentIssueNums } = reconcileIssues.mock.calls[0][1];
    expect(activeAgentIssueNums).toEqual(new Set([11, 12, 13, 'PROJ-14', 'PROJ-15']));
  });

  it('skips without scanning or releasing when agent records are untrusted', async () => {
    agentSnapshot.mockResolvedValueOnce({ trusted: false, agents: {} });
    reconcileIssues.mockClear();
    releaseAbandonedClaims.mockClear();
    const parkPerpetual = vi.fn();

    expect(await resolveIssueReconcileBlock(app, 'issue-reconcile', {}, { parkPerpetual })).toEqual({ skip: true });
    expect(reconcileIssues).not.toHaveBeenCalled();
    expect(releaseAbandonedClaims).not.toHaveBeenCalled();
    expect(parkPerpetual).not.toHaveBeenCalled();
  });

  it('skips a failed scan without releasing anything or parking', async () => {
    releaseAbandonedClaims.mockClear();
    reconcileIssues.mockRejectedValueOnce(new Error('forge unavailable'));
    const parkPerpetual = vi.fn();

    expect(await resolveIssueReconcileBlock(app, 'issue-reconcile', {}, { parkPerpetual })).toEqual({ skip: true });
    expect(releaseAbandonedClaims).not.toHaveBeenCalled();
    expect(parkPerpetual).not.toHaveBeenCalled();
  });
});

// The {issueAuthorFilter} directive is shared by the scheduled claim-work router
// AND the manual /do:next button (buildClaimWorkTask), so it is a standalone
// pure helper. These exercise it directly rather than via source string.
describe('resolveIssueAuthorFilterBlock', () => {
  it('returns the gh forge directive for the github claim body', () => {
    expect(resolveIssueAuthorFilterBlock('claim-issue', 'owner')).toContain('gh issue list');
    expect(resolveIssueAuthorFilterBlock('claim-issue', 'any')).toContain('regardless of who filed it');
    // 'self' = the --self security boundary: --author "@me", refuse third-party issues.
    expect(resolveIssueAuthorFilterBlock('claim-issue', 'self')).toContain('--author "@me"');
  });

  it('returns the glab forge directive for the gitlab claim body', () => {
    expect(resolveIssueAuthorFilterBlock('claim-issue-gitlab', 'owner')).toContain('glab issue list');
    expect(resolveIssueAuthorFilterBlock('claim-issue-gitlab', 'any')).toContain('regardless of who opened it');
    // 'self' resolves the authenticated glab username (no @me token on GitLab).
    expect(resolveIssueAuthorFilterBlock('claim-issue-gitlab', 'self')).toContain('glab api user');
  });

  it('tells the agent to build a trusted set and filter the listing in collaborators mode', () => {
    // Neither CLI's `--author` takes more than one account, so a prompt that
    // implied a multi-author query would send the agent in circles. Both blocks
    // must name the two-step recipe AND keep the boundary hard on failure.
    for (const [type, endpoint] of [
      ['claim-issue', 'repos/{owner}/{repo}/collaborators'],
      // members/all, so group-inherited members count as project members.
      ['claim-issue-gitlab', 'projects/:id/members/all']
    ]) {
      const block = resolveIssueAuthorFilterBlock(type, 'collaborators');
      expect(block).toContain(endpoint);
      expect(block).toContain('takes exactly ONE account');
      expect(block).toContain('do NOT silently fall back');
      if (type === 'claim-issue') {
        expect(block).toContain('if [ "$GH_HOST" = "ssh.github.com" ]');
      }
    }
  });

  it('defaults to the gh block (harmless no-op) for plan/jira bodies and to self mode', () => {
    expect(resolveIssueAuthorFilterBlock('plan-task')).toContain('gh issue list');
    // Default (no mode) is the --self security boundary.
    expect(resolveIssueAuthorFilterBlock('claim-issue')).toContain('--author "@me"');
    // Unknown mode collapses to self, not owner/any/collaborators.
    expect(resolveIssueAuthorFilterBlock('claim-issue', 'bogus')).toContain('--author "@me"');
    // Including an inherited Object.prototype key, which a bare map lookup would
    // hand back as a "block".
    expect(resolveIssueAuthorFilterBlock('claim-issue', 'constructor')).toContain('--author "@me"');
  });
});

// {issueExcludeLabels} is the Phase 1 step 4 blocking-label directive — the fixed
// NON_ACTIONABLE_ISSUE_LABELS set (perpetualWork.js) plus any app-configured extras
// (e.g. `good first issue`), so the LIVE claim agent honors the same per-app
// exclusions the perpetual-drain detector applies.
describe('resolveIssueMinAgeRuleBlock', () => {
  it('renders the shipped grace when unset, the configured one, and nothing when off', () => {
    expect(resolveIssueMinAgeRuleBlock(undefined)).toContain('at least 5 minutes ago');
    expect(resolveIssueMinAgeRuleBlock(15, { gitlab: true })).toMatch(/at least 15 minutes ago: compare its `created_at`/);
    expect(resolveIssueMinAgeRuleBlock(0)).toBe('There is no minimum issue age for this run.');
  });
});

describe('resolveIssueExcludeLabelsBlock', () => {
  it('renders the fixed base list with no configured extras (default, matches the prior static prompt text)', () => {
    const block = resolveIssueExcludeLabelsBlock();
    expect(block).toBe('`in-progress`, `triage`, `blocked`, `needs-input`, `future`, `wontfix`, `question`, `discussion`, `help wanted`');
  });

  it('renders the configured list as the whole editable skip list, after the locked marker', () => {
    const block = resolveIssueExcludeLabelsBlock(['good first issue', 'help wanted']);
    expect(block).toBe('`in-progress`, `good first issue`, `help wanted`');
    expect(resolveIssueExcludeLabelsBlock([])).toBe('`in-progress`');
  });

  it('ignores non-string/empty entries and a non-array input', () => {
    expect(resolveIssueExcludeLabelsBlock(['ok', 42, '', null])).toBe(
      '`in-progress`, `ok`'
    );
    expect(resolveIssueExcludeLabelsBlock('not-an-array')).toBe('`in-progress`, `triage`, `blocked`, `needs-input`, `future`, `wontfix`, `question`, `discussion`, `help wanted`');
  });
});

// resolveSwarmBlock is prepended to the claim-issue prompt when swarmCount turns
// on `/do:next --swarm` mode. Like the author filter, it's a standalone pure
// helper shared by the scheduled router and the manual /do:next button.
describe('resolveSwarmBlock', () => {
  it('returns empty (off) below the swarm minimum', () => {
    expect(resolveSwarmBlock('claim-issue', 0)).toBe('');
    expect(resolveSwarmBlock('claim-issue', 1)).toBe('');
    expect(resolveSwarmBlock('claim-issue', undefined)).toBe('');
    expect(resolveSwarmBlock('claim-issue', 3.5)).toBe('');
  });

  it('returns a gh swarm directive for the github claim body', () => {
    const block = resolveSwarmBlock('claim-issue', 12);
    expect(block).toContain('SWARM MODE');
    expect(block).toContain('--swarm=12');
    expect(block).toContain('12 independent issues');
    expect(block).toContain('gh pr merge');
    // Ends with a separator so the single-issue body reads as the per-agent flow.
    expect(block.trimEnd().endsWith('---')).toBe(true);
  });

  it('instructs the orchestrator to still write the completion sentinel after a swarm run', () => {
    // Swarm work ships via PRs with no working-tree change, so without an
    // explicit instruction the orchestrator skips the completion sentinel and
    // the CoS task hangs as if it never finished. Phase C must point at the
    // sentinel — by reference, since the filename carries the agent id and the
    // exact path is handed over by the Completion Workflow section.
    const block = resolveSwarmBlock('claim-issue', 3);
    expect(block).toContain('completion sentinel');
    expect(block).toContain('Completion Workflow');
    // Naming a literal `.agent-done` here would send the orchestrator to a path
    // no poller watches.
    expect(block).not.toMatch(/\.agent-done/);
  });

  it('gives every fan-out agent its own scratch subdirectory', () => {
    // All fan-out agents share ONE session scratchpad and run byte-identical
    // instructions, so without an assigned per-agent directory two of them pick
    // the same obvious filename (pr-body.md) and clobber each other silently —
    // which once published one worker's PR body onto another worker's PR.
    const block = resolveSwarmBlock('claim-issue', 3);
    expect(block).toContain('<scratchpad>/issue-<num>/');
    expect(block).toMatch(/scratchpad root/i);
    // The scope is ALL temp files, not just the PR body that surfaced the bug.
    expect(block).toMatch(/ALL temp files/i);
    // CoS agents also run under codex/agy/grok/opencode, which inject no
    // scratchpad path. Without a named fallback such an agent picks its cwd —
    // the source repo the prompt otherwise forbids writing to.
    expect(block).toContain('$(mktemp -d)/issue-<num>');
  });

  it('deletes the mktemp scratch root after Phase 7 only when the swarm merges', () => {
    const sentence = 'After Phase 7, the orchestrator deletes the `mktemp -d` scratch root it created for this run, and only that root.';
    expect(resolveSwarmBlock('claim-issue', 3)).toContain(sentence);
    expect(resolveSwarmBlock('claim-issue', 3, { leaveOpen: true })).not.toContain(sentence);
  });

  it('instructs each agent to verify its own issue trailer after create and after each edit', () => {
    // Belt to the namespacing's braces: the PR-body flow is create-then-edit, so
    // a stale/foreign body can land minutes later during the review loop. `gh`
    // exits 0 either way, so only a read-back catches it.
    const block = resolveSwarmBlock('claim-issue', 3);
    expect(block).toContain('Closes #<num>');
    expect(block).toContain('Refs #<num>');
    expect(block).toMatch(/after each edit|after every edit/i);
  });

  it('reads the PR body back by branch, never by a number that could be the issue number', () => {
    // `<num>` is the ISSUE number everywhere else in this block, and an issue
    // number is not a PR number. Passing one to `gh pr view` reads the wrong
    // object (on GitLab, a real but unrelated MR) — so the agent "corrects" a
    // stranger's PR body, which is the very bug #3489 is about. Both CLIs infer
    // the PR/MR from the agent's own claim/issue-<num> branch, so no id is needed.
    const block = resolveSwarmBlock('claim-issue', 3);
    expect(block).toContain('gh pr view --json body -q .body');
    expect(block).not.toContain('gh pr view <num>');
    expect(block).not.toContain('gh pr view <pr-num>');
  });

  it('caps the rewrite-and-re-verify loop so one stuck agent cannot keep the run open', () => {
    // The run ends when every agent has returned, so an unbounded "rewrite from
    // scratch file and re-verify" never ends it when the scratch file is itself
    // the wrong one and republishing can never satisfy the check.
    const block = resolveSwarmBlock('claim-issue', 3);
    expect(block).toMatch(/Cap this at 2 rewrites/i);
    expect(block).toMatch(/Never loop on it/i);
  });

  it.each([
    ['claim-issue', 'gh pr merge <PR_URL> --match-head-commit <ci-verified-sha>'],
    ['claim-issue-gitlab', 'glab mr merge <MR_IID> --sha <ci-verified-sha>'],
  ])('lets each %s child merge its own pinned change as soon as it is ready', (type, mergeCommand) => {
    // A merge step that waits for every sibling keeps finished changes open for
    // hours, so the fan-out phase itself has to reach the merge.
    const block = resolveSwarmBlock(type, 3);
    const phaseB = block.slice(block.indexOf('## Phase B'), block.indexOf('## Phase C'));
    expect(phaseB).toContain('Phases 2–7 below');
    const order = ['configured review and required CI pass on the exact published head', 'never waits for a sibling', mergeCommand,
      'confirms the provider reports MERGED', 'Re-sync only for an actual conflict or an enforced up-to-date requirement'];
    const positions = order.map((marker) => phaseB.indexOf(marker));
    expect(positions.every((at) => at >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(block).not.toMatch(/after all agents finish|merge queue|NO merge|merge admission|lease/);
  });

  it.each([
    ['one PR per issue', false, '## Phase B', '## Phase C'],
    ['one PR per swarm', true, '## Phase D', '---\n'],
  ])('names the configured reviewers only after the merge when they review afterwards (%s)', (_label, singlePr, from, to) => {
    const block = resolveSwarmBlock('claim-issue', 3, { singlePr, reviewAfterMerge: true });
    expect(block).not.toMatch(/LOCAL reviewers|local review|review gate|configured review and/);
    expect(block.match(/\{reviewers\}/g)).toHaveLength(1);
    const start = block.indexOf(from);
    const shipping = block.slice(start, block.indexOf(to, start));
    expect(shipping).toContain('**Review after the merge**');
    expect(shipping).toMatch(singlePr ? /confirm the provider reports MERGED[\s\S]*\{reviewers\}/ : /merge it → have the configured reviewers \(\{reviewers\}\) read the merged change → clean up/);
    // A PR left for a human has no merge to wait for, so its review stays first.
    expect(resolveSwarmBlock('claim-issue', 3, { singlePr, leaveOpen: true, reviewAfterMerge: true }))
      .toBe(resolveSwarmBlock('claim-issue', 3, { singlePr, leaveOpen: true }));
  });

  it('keeps every merge with a human when the policy leaves the changes open', () => {
    const block = resolveSwarmBlock('claim-issue', 3, { leaveOpen: true });
    expect(block).toContain('Phases 2–6 below');
    expect(block).toContain('NO merge and NO Phase 7 cleanup');
    expect(block).not.toContain('gh pr merge');
  });

  describe('one PR per swarm', () => {
    it.each([
      ['claim-issue', 'gh pr merge <PR_URL> --match-head-commit <ci-verified-sha>', 'gh pr view --json body -q .body'],
      ['claim-issue-gitlab', 'glab mr merge <MR_IID> --sha <ci-verified-sha>', 'glab mr view --output json | jq -r .description'],
    ])('integrates children locally and ships one pinned %s change', (type, mergeCommand, bodyCommand) => {
      const block = resolveSwarmBlock(type, 3, { singlePr: true });
      const phaseB = block.slice(block.indexOf('## Phase B'), block.indexOf('## Phase C'));
      // Children stop after local review: one CI run, no sibling merge races.
      expect(phaseB).toContain('Phases 2–5 below');
      expect(phaseB).toMatch(/does NOT push, open a (PR|MR)/);
      const order = ['## Phase C', 'claim/batch-', 'git merge --no-ff --no-edit claim/issue-<num>', 'Resolve conflicts locally',
        'git merge --abort', '## Phase D', 'one `Closes #<num>` line per included issue', bodyCommand, mergeCommand,
        'git merge-base --is-ancestor', 'git worktree remove <path>'];
      const positions = order.map((marker) => block.indexOf(marker));
      expect(positions.every((at) => at >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      expect(block).not.toContain('Each child merges its own');
      expect(block).toContain('completion sentinel');
    });

    it('hands off the one combined PR without merging when the policy leaves it open', () => {
      const block = resolveSwarmBlock('claim-issue', 3, { singlePr: true, leaveOpen: true });
      expect(block).toContain('Leave the PR open for human handoff');
      expect(block).not.toContain('gh pr merge');
      expect(block).not.toContain('After the combined merge and Phase 7');
    });

    it.each([false, true])('ships a conflict-excluded child on its own under the same policy (leaveOpen %s)', (leaveOpen) => {
      // The handoff and delivery verifiers need every bound branch to carry its
      // own PR, so an excluded child must be published in both modes.
      const block = resolveSwarmBlock('claim-issue', 3, { singlePr: true, leaveOpen });
      const phaseD = block.slice(block.indexOf('## Phase D'));
      expect(block).toContain('It stays bound and claimed, and Phase D step 5 ships it on its own.');
      expect(phaseD).toContain('Ship every child left out in Phase C on its own');
      expect(phaseD).toContain(leaveOpen ? 'left open for handoff once its configured review and CI pass' : 'merged once its configured review and CI pass');
      expect(phaseD).toContain('stays bound with its claim markers');
      expect(block).toContain('If no child ends up merged, publish nothing for the combined branch');
    });

    it('always records a local review for the combined PR, even after clean merges', () => {
      // The handoff verifier reads the combined checkout's own review receipt;
      // children's receipts never cover the integrated head.
      const block = resolveSwarmBlock('claim-issue', 3, { singlePr: true, leaveOpen: true });
      const phaseC = block.slice(block.indexOf('## Phase C'), block.indexOf('## Phase D'));
      expect(phaseC).toContain('**Always** run the single-issue Phase 5 local review in the combined worktree');
      expect(phaseC).toContain('even when every merge was clean');
    });

    it.each([
      ['claim-issue', false, false],
      ['claim-issue', true, false],
      ['claim-issue', false, true],
      ['claim-issue-gitlab', false, false],
      ['claim-issue-gitlab', true, false],
      ['claim-issue-gitlab', false, true],
    ])('bundles local validation for %s (handoff %s, review after merge %s)', (type, leaveOpen, reviewAfterMerge) => {
      const block = resolveSwarmBlock(type, 3, { singlePr: true, leaveOpen, reviewAfterMerge });
      const phaseB = block.slice(block.indexOf('## Phase B'), block.indexOf('## Phase C'));
      const phaseC = block.slice(block.indexOf('## Phase C'), block.indexOf('## Phase D'));
      const phaseD = block.slice(block.indexOf('## Phase D'));
      expect(phaseB).toContain('focused checks actually run (and any deferred aggregate checks)');
      expect(phaseB).toContain('Defer redundant whole-project builds, full test suites and broad simulator runs');
      expect(phaseB).toContain('Keep repository-mandated per-worktree checks');
      expect(phaseB).toContain('A failed or unavailable required focused check is not a successful handoff');
      expect(phaseB).toContain('pinned shared native-Xcode lane');
      expect(phaseC).toContain('first run its deferred repository-required aggregate local build/test gate on its final HEAD');
      expect(phaseC).toContain('Run the aggregate local build/test gate once in the combined worktree after all children are integrated and review fixes are committed');
      expect(phaseC).toContain('do not expand a focused/CI-only repository policy');
      expect(phaseC).toContain('if it cannot pass, preserve the claims and checkout without publishing');
      expect(phaseC).toContain('A HEAD change before or after publication invalidates affected verification');
      expect(phaseD).toContain('after running its deferred repository-required aggregate local build/test gate on its final HEAD');
      expect(phaseD).toContain('required CI on the exact published head');
    });

    it('leaves the per-issue flow unchanged when off', () => {
      expect(resolveSwarmBlock('claim-issue', 3, { singlePr: false })).toBe(resolveSwarmBlock('claim-issue', 3));
      expect(resolveSwarmBlock('claim-issue', 3)).not.toContain('Bundle local build and test work too');
    });
  });

  it('returns a glab/MR swarm directive for the gitlab claim body', () => {
    const block = resolveSwarmBlock('claim-issue-gitlab', 4);
    expect(block).toContain('--swarm=4');
    expect(block).toContain('glab mr merge');
    expect(block).toContain('open the MR');
    // The scratch/read-back guidance is forge-agnostic — the MR body read-back
    // uses the glab command, not the gh one.
    expect(block).toContain('<scratchpad>/issue-<num>/');
    // Same no-identifier rule as the gh path — and it matters MORE here: issue
    // iids and MR iids are separate sequences on GitLab, so an issue number
    // passed to `glab mr view` usually resolves to a real, unrelated MR.
    expect(block).toContain('glab mr view --output json | jq -r .description');
    expect(block).not.toContain('glab mr view <iid>');
    expect(block).not.toContain('gh pr view');
  });

  it('routes each fan-out agent from its own issue\u2019s model:/effort: labels', () => {
    // The orchestrator is the only actor in this flow that chooses how an agent
    // runs, and planners have been labeling issues all along. Without this the
    // swarm dispatched all N agents at the run's default and the routing was lost.
    const block = resolveSwarmBlock('claim-issue', 3);
    expect(block).toContain(DISPATCH_HINT_FANOUT_GUIDANCE);
    // Partitioning (which issues run together) and routing (how each one runs)
    // are separate decisions, and Phase A is where the labels get carried.
    expect(block).toMatch(/Keep each picked issue's `model:` \/ `effort:` labels/);
    // …and the orchestrator has to say what it routed each issue at.
    expect(block).toMatch(/Name the model and effort you used for each issue/);
  });

  it('is a no-op for non-forge claim types (plan-task / jira have no swarm flow)', () => {
    expect(resolveSwarmBlock('plan-task', 6)).toBe('');
    expect(resolveSwarmBlock('claim-issue-jira', 6)).toBe('');
  });
});

/**
 * The perpetual reconcile drains (branch- and issue-reconcile) re-issue themselves
 * after every completed run, so their brakes are all that stands between them and
 * a runaway. On 2026-08-12 the signature brake was missing in practice — the refill
 * rode the on-demand lane, which reset the convergence signature on every hop —
 * and ~40 branch-reconcile coordinators ran between 05:19 and 08:47 against the
 * same two branches. The consecutive-dispatch cap is NOT this gate's job any more
 * (#3848): it moved to applyPerpetualDrainCap so every perpetual drain gets it.
 */
describe('resolveReconcileDrainGate', () => {
  // Stand-in for the injected taskSchedule module.
  const fakeSchedule = ({ signature = null, dispatchCount = 0 } = {}) => ({
    getPerpetualDrainState: vi.fn(async () => ({ signature, dispatchCount })),
    parkPerpetual: vi.fn(async () => {}),
    recordPerpetualDispatch: vi.fn(async () => dispatchCount + 1)
  });
  const app = { id: 'app-1', name: 'App One' };
  const ctx = (over = {}) => ({
    signature: 'a:NEEDS_PR:none', actionableCount: 1,
    label: '🔀 branch-reconcile', unit: 'branch(es)', ...over
  });

  it('dispatches when the set advanced', async () => {
    const ts = fakeSchedule({ signature: 'a:NEEDS_PR:none|b:IN_REVIEW:5', dispatchCount: 2 });
    expect(await resolveReconcileDrainGate(ts, 'branch-reconcile', app, ctx())).toBe(true);
    expect(ts.parkPerpetual).not.toHaveBeenCalled();
    // One write carries all three facts (park cleared, signature recorded, dispatch spent).
    expect(ts.recordPerpetualDispatch).toHaveBeenCalledWith('branch-reconcile', 'app-1', 'a:NEEDS_PR:none');
  });

  it('parks no-progress on an unchanged set, clearing signature + counter in the park write', async () => {
    const ts = fakeSchedule({ signature: 'a:NEEDS_PR:none', dispatchCount: 1 });
    expect(await resolveReconcileDrainGate(ts, 'branch-reconcile', app, ctx())).toBe(false);
    expect(ts.parkPerpetual).toHaveBeenCalledWith('branch-reconcile', 'app-1', {
      reason: 'no-progress', actionableCount: 1, signature: null
    });
    expect(ts.recordPerpetualDispatch).not.toHaveBeenCalled();
  });

  // Exactly one implementation of the cap survives, and it is not this one — an
  // advanced set dispatches here no matter how much budget has been spent, because
  // applyPerpetualDrainCap already ran (and returned) at the choke point.
  it('no longer applies a dispatch cap of its own', async () => {
    const ts = fakeSchedule({ signature: 'stale-sig', dispatchCount: 99 });
    expect(await resolveReconcileDrainGate(ts, 'branch-reconcile', app, ctx({ actionableCount: 3 }))).toBe(true);
    expect(ts.parkPerpetual).not.toHaveBeenCalled();
  });
});

/**
 * The ONE consecutive-dispatch cap, at the choke point every spawn engine funnels
 * through. Per type so a bound that suits the reconcile scans (a handful of
 * branches a day) cannot throttle a healthy claim-issue drain to five issues a
 * window — the claim drains ship with no cap at all and stay unbounded (#3848).
 */
describe('applyPerpetualDrainCap', () => {
  const fakeSchedule = (dispatchCount = 0) => ({
    INTERVAL_TYPES: { ON_DEMAND: 'on-demand', CRON: 'cron' },
    getPerpetualDrainState: vi.fn(async () => ({ signature: null, dispatchCount })),
    parkPerpetual: vi.fn(async () => {})
  });
  const app = { id: 'app-1', name: 'App One' };
  // The drain signal is the orthogonal `perpetual` flag, not the cadence type.
  const perpetual = (over = {}) => ({ type: 'on-demand', perpetual: true, ...over });

  it('parks drain-cap once the budget is spent, clearing the signature in the park write', async () => {
    const ts = fakeSchedule(5);
    expect(await applyPerpetualDrainCap(app, 'branch-reconcile', perpetual({ drainDispatchCap: 5 }), ts)).toEqual({ skip: true });
    // The counter is zeroed by parkPerpetual's default — every park ends a window.
    expect(ts.parkPerpetual).toHaveBeenCalledWith('branch-reconcile', 'app-1', {
      reason: 'drain-cap', signature: null
    });
  });

  it('reads a hand-edited numeric string as the cap rather than silently unbounding the guard', async () => {
    const ts = fakeSchedule(5);
    expect(await applyPerpetualDrainCap(app, 'branch-reconcile', perpetual({ drainDispatchCap: '5' }), ts)).toEqual({ skip: true });
  });

  it('spends exactly CAP dispatches before capping', async () => {
    const outcomes = [];
    for (let dispatchCount = 0; dispatchCount <= 5; dispatchCount += 1) {
      outcomes.push((await applyPerpetualDrainCap(app, 'branch-reconcile', perpetual({ drainDispatchCap: 5 }), fakeSchedule(dispatchCount))).skip);
    }
    expect(outcomes).toEqual([false, false, false, false, false, true]);
  });

  // The whole reason the cap is per-type: an uncapped claim drain must keep going.
  it('never parks a perpetual type with no cap configured, however many hops it has taken', async () => {
    for (const drainDispatchCap of [undefined, null, '', 'nope', 0, -1]) {
      const ts = fakeSchedule(500);
      expect(await applyPerpetualDrainCap(app, 'claim-issue', perpetual({ drainDispatchCap }), ts)).toEqual({ skip: false });
      expect(ts.parkPerpetual).not.toHaveBeenCalled();
      // Unbounded types must not even pay for the state read.
      expect(ts.getPerpetualDrainState).not.toHaveBeenCalled();
    }
  });

  it('ignores non-perpetual intervals entirely', async () => {
    const ts = fakeSchedule(500);
    expect(await applyPerpetualDrainCap(app, 'security', { type: 'cron', cronExpression: '0 7 * * *', drainDispatchCap: 5 }, ts)).toEqual({ skip: false });
    expect(ts.getPerpetualDrainState).not.toHaveBeenCalled();
    // A reconcile task WITHOUT the flag is no longer special-cased by name.
    expect(await applyPerpetualDrainCap(app, 'branch-reconcile', { type: 'on-demand', drainDispatchCap: 5 }, ts)).toEqual({ skip: false });
  });

  it('applies the cap to a cron-scheduled perpetual drain, not just an on-demand one', async () => {
    const ts = fakeSchedule(5);
    const cronDrain = { type: 'cron', cronExpression: '0 7 * * *', perpetual: true, drainDispatchCap: 5 };
    expect(await applyPerpetualDrainCap(app, 'branch-reconcile', cronDrain, ts)).toEqual({ skip: true });
  });
});

describe('applyReleaseOptions — the do-release {releaseOptions} block', () => {
  it('renders every option ON by default and OFF only for an explicit false', () => {
    const out = applyReleaseOptions('Options:\n{releaseOptions}\nEnd', 'do-release', { mergeDependencyUpdates: false, autoDecide: 'false' });
    expect(out).toContain('**Finish in-flight work: ON**');
    expect(out).toContain('**Merge dependency updates: OFF** — Step 2 is skipped');
    expect(out).toContain('**Resolve blockers: ON**');
    // Only a real boolean false disables — the sanitizer drops non-booleans.
    expect(out).toContain('**Make decisions: ON**');
    expect(out).not.toContain('{releaseOptions}');
    expect(out).toContain('only for evidenced release blockers');
    expect(out).toContain('unrelated open PRs and branches wait for the next release');
    expect(out.startsWith('Options:')).toBe(true);
  });

  it('keeps dependency updates actionable when in-flight work is off', () => {
    const out = applyReleaseOptions('{releaseOptions}', 'do-release', { finishInFlight: false });
    expect(out).toContain('**Finish in-flight work: OFF**');
    expect(out).toContain('dependency-bot PRs follow the Merge dependency updates option');
    expect(out).toContain('**Merge dependency updates: ON**');
  });

  it('prepends the block to a customized prompt that dropped the token', () => {
    const out = applyReleaseOptions('my custom release prompt', 'do-release', { resolveBlockers: false });
    expect(out.startsWith('## Release options for this run')).toBe(true);
    expect(out).toContain('**Resolve blockers: OFF**');
    expect(out.endsWith('my custom release prompt')).toBe(true);
    expect(out).toContain("check live publication activity");
    expect(out).toContain('only when they address a verified release blocker');
    expect(out).toContain('even if a custom prompt asks to drain the backlog');
  });

  it('targets the branch-reconcile trigger at the released app, or PortOS on the global lane', () => {
    expect(applyReleaseOptions('{"appId":"{appId}"}', 'do-release', { app: 'app-a' })).toContain('{"appId":"app-a"}');
    expect(applyReleaseOptions('{"appId":"{appId}"}', 'do-release', {})).toContain('{"appId":""}');
  });

  it('leaves every other task type untouched', () => {
    expect(applyReleaseOptions('{releaseOptions}', 'branch-reconcile', {})).toBe('{releaseOptions}');
  });
});

describe('{defaultBranch}', () => {
  it('is filled from the app checkout for a prompt that names it', async () => {
    const out = await buildImprovementTaskDescription({
      promptTemplate: 'Default branch: {defaultBranch}',
      app: { id: 'example', name: 'Example', repoPath: '/example/repo' },
      promptTaskType: 'refresh-local-llm-catalog',
      metadata: {},
      blocks: {},
    });
    expect(out).toContain('Default branch: trunk');
  });
});
