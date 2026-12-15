import { describe, expect, it, vi } from 'vitest';
import {
  addTask,
  agentState,
  bindCompletionRetirementEvents,
  BRANCH,
  cleanupMerged,
  cosEvents,
  CREATED_AT,
  EventEmitter,
  execGh,
  execGit,
  existsSync,
  findMergeRequestForBranch,
  findPullRequestForBranch,
  getAgentRecord,
  getAllTasks,
  getAppById,
  getTaskById,
  hasBranchMergeEvidence,
  HEAD,
  inspectOrQueueCompletedReview,
  join,
  listRemoteHeads,
  listWorktrees,
  localBranch,
  mkdir,
  mkdtemp,
  openView,
  queuedTasks,
  readBranchCompletionPolicies,
  readCheckoutPathPresence,
  readClaimOwnershipAgents,
  readCompletedCheckoutIdentity,
  readLocalBranchPresence,
  readMergedDelivery,
  readMergedPrDelivery,
  readPendingMergePrs,
  realpath,
  recordBranchReconcileOutcome,
  recordCleanupOutcome,
  recordRepoStateVerification,
  recordSwarmCleanupDelivery,
  RELEASE,
  REPO_STATE_ISSUES,
  REPO_STATE_REMEDIATIONS,
  REPO_STATE_SKIPS,
  resolveForgeForRepo,
  retireInventoriedCheckout,
  rm,
  run,
  symlink,
  task,
  tmpdir,
  updateTask,
  WORKTREE,
} from './agentRepoStateVerification.testFixtures.js';

it.each(['all-merged', 'all-retired', 'one-open', 'manual-merged'])('wakes a cleanup-held swarm only after independent delivery proof: %s', async scenario => {
  const start = CREATED_AT;
  const branches = ['claim/issue-1', 'claim/issue-2'];
  const heads = ['a'.repeat(40), 'b'.repeat(40)];
  const urls = branches.map((_, i) => `https://github.com/example/repo/pull/${i + 1}`);
  const outcome = { status: 'incomplete', recovery: { mode: 'cleanup' } };
  const originalTask = { id: 'task-swarm', taskType: 'internal', status: 'in_progress', metadata: {
    app: 'demo-app', analysisType: 'claim-issue', perpetual: true, claimFlow: true, swarmCount: 2,
    claimedBy: 'fixture-local', claimedAt: start, lastSpawnedAt: start, totalSpawnCount: 1,
    deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-swarm', taskOutcome: outcome,
  } };
  const agent = { id: 'agent-swarm', taskId: originalTask.id, status: 'completed', startedAt: start,
    completedAt: '2026-01-01T00:01:00.000Z', result: { executionSuccess: true, cleanupPending: true,
      deliveryRecoveryOwned: true, taskOutcome: outcome }, metadata: { instanceId: 'fixture-local', taskApp: 'demo-app',
      taskAnalysisType: 'claim-issue', configClaimFlow: true, isWorktree: false, workspacePath: '/repo',
      claimBranches: branches, claimReleasedBranches: [], checkoutCapture: { status: 'captured' }, repoStateVerification: { status: 'pending' },
      completionTaskDispatch: { taskId: originalTask.id, taskType: 'internal', expected: [
        ['claimedBy', 'fixture-local'], ['claimedAt', start], ['lastSpawnedAt', start], ['totalSpawnCount', 1],
      ] }, completedCheckouts: branches.map((branch, index) => ({ version: 1, agentId: 'agent-swarm', startedAt: start,
        capturedAt: start, repoPath: '/repo', path: `/tree/${index}`, branch, head: heads[index] })) } };
  getAgentRecord.mockResolvedValue(agent);
  getTaskById.mockResolvedValue(originalTask);
  listWorktrees.mockResolvedValue(branches.map((branch, index) => ({ branch: `refs/heads/${branch}`, path: `/tree/${index}`, head: heads[index] })));
  readCompletedCheckoutIdentity.mockImplementation(async ({ branch }) => agent.metadata.completedCheckouts.find(row => row.branch === branch));
  readCheckoutPathPresence.mockResolvedValue(true);
  readMergedDelivery.mockResolvedValue(null);
  findPullRequestForBranch.mockImplementation(async branch => {
    const index = branches.indexOf(branch);
    return { status: 'found', number: index + 1, url: urls[index],
      detail: scenario === 'one-open' && index === 1 ? 'OPEN' : 'MERGED' };
  });
  readMergedPrDelivery.mockImplementation(async (_repo, branch) => {
    const index = branches.indexOf(branch);
    return { scopeProof: 'exact-delivered-head', prHead: heads[index], prUrl: urls[index] };
  });
  recordSwarmCleanupDelivery.mockImplementation(async (_id, _expected, proof) => {
    agent.metadata.swarmCleanupDelivery = proof;
    return true;
  });
  if (scenario === 'all-retired') {
    recordBranchReconcileOutcome.mockImplementation(async (_app, input) => ({
      retirementObligations: input.retirementObligations?.map(row => ({ ...row })) || [],
    }));
    readMergedDelivery.mockResolvedValue(true);
    updateTask.mockImplementation(async (_id, patch) => {
      originalTask.status = patch.status;
      Object.assign(originalTask.metadata, patch.metadata);
      return originalTask;
    });
    recordRepoStateVerification.mockImplementation(async (_id, verification) => {
      agent.metadata.repoStateVerification = verification;
      agent.metadata.cleanupOutcome = { status: 'verified', unresolved: 0, committedIntegrationVerified: true };
      agent.result = { ...agent.result, success: true, cleanupPending: false, deferredDeliveryOutcome: outcome, taskOutcome: { status: 'completed' } };
      return true;
    });
  }
  const emitted = vi.spyOn(cosEvents, 'emit');
  try {
    const manualCleanupOnly = scenario === 'manual-merged';
    const result = await run({ agentId: agent.id, task: originalTask, agentState: agent, success: false,
      ...(manualCleanupOnly && { manualCleanupOnly, recheckCleanup: async () => {} }) });
    expect(result.verified).toBe(scenario === 'all-retired');
    expect(originalTask.status).toBe(scenario === 'all-retired' ? 'completed' : 'in_progress');
    if (scenario !== 'one-open' && !manualCleanupOnly) {
      expect(recordSwarmCleanupDelivery).toHaveBeenCalledWith(agent.id, agent, expect.objectContaining({ version: 1 }));
      expect(emitted).toHaveBeenCalledWith('swarm:cleanup-delivery-verified', { agentId: agent.id });
      const notification = emitted.mock.calls.findIndex(([event]) => event === 'swarm:cleanup-delivery-verified');
      expect(emitted.mock.invocationCallOrder[notification]).toBeGreaterThan(listWorktrees.mock.invocationCallOrder.at(-1));
    } else {
      expect(recordSwarmCleanupDelivery).not.toHaveBeenCalled();
      expect(emitted).not.toHaveBeenCalledWith('swarm:cleanup-delivery-verified', expect.anything());
    }
  } finally { emitted.mockRestore(); }
});

describe('verifyAgentRepoState — never fires', () => {
  it('is off for an app with verifyRepoStateOnCompletion: false', async () => {
    getAppById.mockResolvedValue({ id: 'demo-app', verifyRepoStateOnCompletion: false });
    existsSync.mockReturnValue(true);

    const result = await run();

    expect(result.skipReason).toBe(REPO_STATE_SKIPS.DISABLED);
    expect(addTask).not.toHaveBeenCalled();
    // The switch must short-circuit the probes too, not just the reporting.
    expect(listWorktrees).not.toHaveBeenCalled();
    expect(findPullRequestForBranch).not.toHaveBeenCalled();
  });

  it('leaves a FAILED run alone so its retry can resume from the preserved branch', async () => {
    existsSync.mockReturnValue(true);
    const result = await run({ success: false });
    expect(result.skipReason).toBe(REPO_STATE_SKIPS.FAILED_RUN);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('defers while a review-loop follow-up still owns the branch', async () => {
    queuedTasks([{ status: 'pending', metadata: { app: 'demo-app', reviewLoopFollowUp: true, reviewLoopPRBranch: BRANCH } }]);
    existsSync.mockReturnValue(true);

    const result = await run({ task: task({ prCompletion: 'review-then-merge' }) });

    expect(result.skipReason).toBe(REPO_STATE_SKIPS.FOLLOW_UP_PENDING);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('defers while a retry holds the branch as its resume pointer', async () => {
    queuedTasks([{ status: 'pending', metadata: { app: 'demo-app', existingBranch: BRANCH } }]);
    existsSync.mockReturnValue(true);
    const result = await run();
    expect(result.skipReason).toBe(REPO_STATE_SKIPS.FOLLOW_UP_PENDING);
  });

  it('defers while pr-watcher still holds the PR for a deterministic merge', async () => {
    // The merge-on-green GitHub path never spawns a follow-up TASK — it queues the
    // PR on the app record for the next watcher tick. Reading only the task queue
    // would call every one of those branches leaked.
    readPendingMergePrs.mockReturnValue([{ prBranch: BRANCH, prUrl: 'https://github.com/example/repo/pull/2' }]);
    existsSync.mockReturnValue(true);

    const result = await run();

    expect(result.skipReason).toBe(REPO_STATE_SKIPS.FOLLOW_UP_PENDING);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('stands down when cleanup already raised a warning (it files its own recovery)', async () => {
    const result = await run({
      cleanupWarnings: ['Auto-merge failed for branch cos/task-x/agent-1 — branch preserved for manual recovery'],
    });
    expect(result.skipReason).toBe(REPO_STATE_SKIPS.CLEANUP_WARNED);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('ignores a non-worktree run without reading the app record', async () => {
    const result = await run({ agentState: agentState({ isWorktree: false }) });
    expect(result.skipReason).toBe(REPO_STATE_SKIPS.NOT_WORKTREE);
    expect(getAppById).not.toHaveBeenCalled();
    expect(getAllTasks).not.toHaveBeenCalled();
  });

  it('reports probe-incomplete, not "clean", when git could not be asked at all', async () => {
    // A firewalled host must not manufacture a recovery agent per run — and must
    // not be logged as a verified-clean repo either.
    listWorktrees.mockRejectedValue(new Error('not a git repository'));
    execGit.mockRejectedValue(new Error('git unavailable'));
    listRemoteHeads.mockResolvedValue(null);
    findPullRequestForBranch.mockResolvedValue({ status: 'unavailable', url: null, detail: null });

    const result = await run();

    expect(result.skipReason).toBe('checkout-inventory-unavailable');
    expect(result.verified).toBe(false);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('reports probe-incomplete when only SOME probes were unreadable', async () => {
    // The partial case is the dangerous one: worktree and branch both read clean,
    // so nothing diverged — but the forge never answered, so the PR could be
    // sitting open. Calling that "verified" is the absent-vs-empty conflation.
    findPullRequestForBranch.mockResolvedValue({ status: 'unavailable', url: null, detail: null });

    const result = await run();

    expect(result.skipReason).toBe('absent-checkout-integration-unverified');
    expect(addTask).not.toHaveBeenCalled();
  });

  it('still reports a divergence it COULD read alongside one it could not', async () => {
    // Partial knowledge does not suppress a finding — what was readable is fact.
    existsSync.mockReturnValue(true);
    findPullRequestForBranch.mockResolvedValue({ status: 'unavailable', url: null, detail: null });

    const result = await run();

    expect(result.issues.map(i => i.code)).toContain(REPO_STATE_ISSUES.WORKTREE_PRESENT);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('fails closed when the app record cannot be read', async () => {
    // A transient apps.json failure must not override an explicit per-app opt-out.
    getAppById.mockRejectedValue(new Error('apps.json unreadable'));
    existsSync.mockReturnValue(true);

    const result = await run();

    expect(result.skipReason).toBe(REPO_STATE_SKIPS.GATE_UNREADABLE);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('fails closed when the task queue cannot be read', async () => {
    // "Could not read the queue" must never become "nobody owns this branch" — a
    // follow-up queued to land it would get a recovery task filed against it.
    getAllTasks.mockRejectedValue(new Error('tasks file unreadable'));
    existsSync.mockReturnValue(true);

    const result = await run();

    expect(result.skipReason).toBe(REPO_STATE_SKIPS.GATE_UNREADABLE);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('defers while a CHALLENGED task still holds the branch', async () => {
    // `challenged` is a parked-for-dispute status, not a terminal one: the task
    // keeps its branch and resumes on it.
    queuedTasks([{ status: 'challenged', metadata: { app: 'demo-app', existingBranch: BRANCH } }]);
    existsSync.mockReturnValue(true);

    const result = await run();

    expect(result.skipReason).toBe(REPO_STATE_SKIPS.FOLLOW_UP_PENDING);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('reports an unmerged GitLab merge request', async () => {
    // GitLab is probed too — leaving it unasked would silently pass an open MR as
    // a clean repo. States come back lowercase from glab.
    localBranch(true);
    resolveForgeForRepo.mockResolvedValue({ cli: 'glab', env: null });
    findMergeRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://gitlab.example.com/mr/4', number: 4, detail: 'opened' });

    const result = await run();

    expect(findPullRequestForBranch).not.toHaveBeenCalled();
    expect(result.issues.map(i => i.code)).toContain(REPO_STATE_ISSUES.PR_UNMERGED);
    expect(addTask).not.toHaveBeenCalled();
    expect(result.verified).toBe(false);
  });

  it('does not claim unmerged work when the merge check could not be answered', async () => {
    // `hasBranchMergeEvidence` fails CLOSED (`false`, not a throw) when it cannot read
    // a ref — right for its original caller, inverted into a false finding here.
    // An unresolvable ref must read as unknown, not as "carries unmerged commits".
    readLocalBranchPresence.mockResolvedValue(true);
    execGit.mockImplementation((args) => {
      if (args[0] === 'show-ref') return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      // rev-parse --verify fails => the ref could not be resolved
      return Promise.resolve({ exitCode: 128, stdout: '', stderr: 'bad revision' });
    });
    hasBranchMergeEvidence.mockResolvedValue(false);

    const result = await run({ prExpected: false });

    expect(hasBranchMergeEvidence).not.toHaveBeenCalled();
    expect(result.observed.branchMerged).toBeNull();
    expect(result.issues.map(i => i.code)).not.toContain(REPO_STATE_ISSUES.BRANCH_UNMERGED);
    expect(result.observed.unreadable).toContain('branch-merged');
  });

  it('does not report a MERGED GitLab merge request', async () => {
    resolveForgeForRepo.mockResolvedValue({ cli: 'glab', env: null });
    findMergeRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://gitlab.example.com/mr/4', detail: 'merged' });
    const result = await run();
    expect(result.verified).toBe(true);
    expect(result.skipReason).toBeNull();
  });
});

// A gate that returns a skip without recording it leaves the cleanup ledger
// silent about a held branch; one that records a different reason than it
// returns makes the Agent card and the completion audit disagree.
describe('verifyAgentRepoState — every hold records the reason it returns', () => {
  const merged = () => findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/1', detail: 'MERGED' });
  it.each([
    ['ownership-unreadable', REPO_STATE_SKIPS.GATE_UNREADABLE, {}, () => getAllTasks.mockRejectedValue(new Error('tasks file unreadable'))],
    ['checkout-inventory-unavailable', 'checkout-inventory-unavailable', {}, () => listWorktrees.mockRejectedValue(new Error('not a git repository'))],
    ['checkout-changed', 'checkout-changed', {}, () => listWorktrees.mockResolvedValue([{ ...RELEASE, path: '/repo/new-owner' }])],
    ['claim-ownership-unreadable', 'claim-ownership-unreadable', { owners: [] }, () => readClaimOwnershipAgents.mockRejectedValue(new Error('agents unreadable'))],
    ['probe-incomplete', REPO_STATE_SKIPS.PROBE_INCOMPLETE, {}, () => readLocalBranchPresence.mockRejectedValue(new Error('git crashed'))],
    ['probe-incomplete', REPO_STATE_SKIPS.PROBE_INCOMPLETE, {}, () => readCheckoutPathPresence.mockResolvedValue(null)],
    ['deterministic-cleanup-pending', 'deterministic-cleanup-pending', {}, () => existsSync.mockReturnValue(true), { prExpected: false }],
    ['delivery-evidence-unavailable', 'delivery-evidence-unavailable', {}, () => { localBranch(true); hasBranchMergeEvidence.mockResolvedValue(false); }, { prExpected: false }],
    ['delivery-ci-or-review-pending', 'delivery-ci-or-review-pending', {}, () => {
      localBranch(true); hasBranchMergeEvidence.mockResolvedValue(false);
      findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/9', detail: 'OPEN', headRefOid: HEAD });
    }],
    ['claim-owner-active', 'claim-owner-active', {}, () => {
      existsSync.mockReturnValue(true); localBranch(true); merged();
      listWorktrees.mockResolvedValue([RELEASE]);
      readMergedDelivery.mockResolvedValue(true);
      retireInventoriedCheckout.mockResolvedValue({ ok: false, reason: 'claim-owner-active' });
    }],
    ['retirement-outcome-uncertain', 'retirement-outcome-uncertain', {}, () => {
      existsSync.mockReturnValue(true); localBranch(true); merged();
      listWorktrees.mockResolvedValue([RELEASE]);
      readMergedDelivery.mockResolvedValue(true);
      retireInventoriedCheckout.mockRejectedValue(new Error('archive write failed'));
    }],
  ])('records %s and returns %s', async (reason, skipReason, extra, arrange, overrides = {}) => {
    arrange();
    const result = await run(overrides);
    expect(result).toMatchObject({ verified: false, skipReason, recoveryTaskId: null });
    expect(recordCleanupOutcome).toHaveBeenLastCalledWith('agent-1', { status: 'blocked', reason, branch: BRANCH, path: WORKTREE, ...extra });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('records the queued completed-review as pending under the task it returns', async () => {
    localBranch(true);
    hasBranchMergeEvidence.mockResolvedValue(false);
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/9', detail: 'OPEN', headRefOid: HEAD });
    execGh.mockResolvedValue(openView({ mergeable: 'CONFLICTING' }));
    inspectOrQueueCompletedReview.mockResolvedValue({ disposition: 'queued-review', reason: 'code-repair-queued', taskId: 'review-1' });
    expect(await run()).toMatchObject({ verified: false, skipReason: 'code-repair-queued', recoveryTaskId: 'review-1' });
    expect(recordCleanupOutcome).toHaveBeenLastCalledWith('agent-1', { status: 'pending', reason: 'code-repair-queued', branch: BRANCH, path: WORKTREE, taskId: 'review-1' });
  });

  it.each([false, true])('records each held claim branch under the reason it returns (pinned=%s)', async pinned => {
    readClaimOwnershipAgents.mockRejectedValue(new Error('agents unreadable'));
    const state = agentState({ isWorktree: false, worktreeBranch: null, workspacePath: '/repo', claimPicksOwnBranch: !pinned,
      ...(pinned ? { claimBranch: 'claim/issue-11' } : {}), claimBranches: ['claim/issue-11'] });
    expect((await run({ agentState: state })).branches).toEqual([{ branch: 'claim/issue-11', verified: false, skipReason: 'claim-ownership-unreadable', issues: [], recoveryTaskId: null }]);
    expect(recordCleanupOutcome).toHaveBeenLastCalledWith('agent-1', { branch: 'claim/issue-11', status: 'blocked', reason: 'claim-ownership-unreadable', owners: [] });

    readClaimOwnershipAgents.mockResolvedValue([]);
    localBranch(true);
    expect((await run({ agentState: state })).branches).toEqual([{ branch: 'claim/issue-11', verified: false, skipReason: 'claim-checkout-identity-unverified', issues: [], recoveryTaskId: null }]);
    expect(recordCleanupOutcome).toHaveBeenLastCalledWith('agent-1', { branch: 'claim/issue-11', status: 'blocked', reason: 'claim-checkout-identity-unverified' });
  });

  it('settles a receipt-less swarm branch from delivery evidence once its checkout and ref are gone', async () => {
    listWorktrees.mockResolvedValue([{ path: '/repo', branch: 'main', head: HEAD }]);
    const state = agentState({ isWorktree: false, worktreeBranch: null, workspacePath: '/repo', claimPicksOwnBranch: true, claimBranches: ['claim/issue-11'] });
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/11', detail: 'MERGED' });
    expect((await run({ agentState: state })).branches).toEqual([expect.objectContaining({ branch: 'claim/issue-11', verified: true, skipReason: null })]);
    expect(recordCleanupOutcome).toHaveBeenLastCalledWith('agent-1', expect.objectContaining({ branch: 'claim/issue-11', path: null, status: 'verified', reason: 'already-absent-merged' }));
    // A holder or an unreadable ref keeps the identity hold.
    listWorktrees.mockResolvedValue([{ ...RELEASE, branch: 'refs/heads/claim/issue-11' }]);
    expect((await run({ agentState: state })).branches[0].skipReason).toBe('claim-checkout-identity-unverified');
    listWorktrees.mockResolvedValue([]);
    readLocalBranchPresence.mockResolvedValue(null);
    expect((await run({ agentState: state })).branches[0].skipReason).toBe('claim-checkout-identity-unverified');
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
  });
});

describe('remediation coverage', () => {
  it('has a remediation for every issue code', () => {
    // The map is what makes "a new check must say what to do about it" real — the
    // switch-with-default it replaced silently accepted a new code.
    expect(Object.keys(REPO_STATE_REMEDIATIONS).sort()).toEqual(Object.values(REPO_STATE_ISSUES).sort());
  });

  it('renders each remediation from the branch, worktree and PR in hand', () => {
    const ctx = { branchName: BRANCH, base: 'main', prUrl: 'https://github.com/example/repo/pull/1', worktreePath: WORKTREE };
    for (const [code, render] of Object.entries(REPO_STATE_REMEDIATIONS)) {
      const text = render(ctx);
      expect(text, code).toBeTypeOf('string');
      expect(text.length, code).toBeGreaterThan(20);
    }
  });
});

it.each(['draft', 'leave-open'])('reports divergence without cleanup or recovery for %s delivery', async prCompletion => {
  existsSync.mockReturnValue(true);
  listWorktrees.mockResolvedValue([{ path: WORKTREE, branch: BRANCH }]);
  const result = await run({ task: task({ prCompletion }) });
  expect(result.verified).toBe(false);
  expect(result.issues.length).toBeGreaterThan(0);
  expect(result.recoveryTaskId).toBeNull();
  expect(addTask).not.toHaveBeenCalled();
  expect(cleanupMerged).not.toHaveBeenCalled();
});

describe('claim-swarm completion', () => {
  it('recognizes an already verified capture when its repository uses a symlink', async () => {
    const root = await mkdtemp(join(tmpdir(), 'portos-claim-repo-'));
    try {
      const repo = join(root, 'repo'), alias = join(root, 'alias'), branch = 'claim/issue-11';
      await mkdir(repo);
      await symlink(repo, alias, 'dir');
      const captured = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
        repoPath: await realpath(repo), branch, path: WORKTREE, head: HEAD };
      const state = { ...agentState({ isWorktree: false, sourceWorkspace: alias, workspacePath: alias,
        claimBranches: [branch], completedCheckouts: [captured], cleanupOutcomes: {
          [JSON.stringify([branch, WORKTREE])]: { branch, path: WORKTREE, status: 'verified', reason: 'already-absent-merged' },
        } }), id: 'agent-1', status: 'completed', completedAt: CREATED_AT };
      expect((await run({ agentState: state })).verified).toBe(true);
      expect(recordCleanupOutcome).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(['absent', 'reused checkout', 'new picker', 'active owner'])('keeps verified results only for the same absent capture: %s', async scenario => {
    const branch = 'claim/issue-11';
    const capture = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: '/repo', branch, path: WORKTREE, head: HEAD };
    const state = { ...agentState({ isWorktree: false, worktreeBranch: null, workspacePath: '/repo',
      claimBranches: [branch], completedCheckouts: [capture], cleanupOutcomes: {
        [JSON.stringify([branch, WORKTREE])]: { branch, path: WORKTREE, status: 'verified', reason: 'already-absent-merged' },
      } }), id: 'agent-1', status: 'completed', completedAt: CREATED_AT };
    if (scenario === 'reused checkout') {
      listWorktrees.mockResolvedValue([{ ...RELEASE, branch: `refs/heads/${branch}` }]);
      readCompletedCheckoutIdentity.mockResolvedValue({ ...capture, head: 'e'.repeat(40) });
    }
    if (scenario === 'new picker' || scenario === 'active owner') readClaimOwnershipAgents.mockResolvedValue([{ id: 'other', status: 'running',
      metadata: { sourceWorkspace: '/repo', claimBranches: [branch] } }]);
    if (scenario === 'active owner') listWorktrees.mockResolvedValue([{ ...RELEASE, branch: `refs/heads/${branch}` }]);
    const result = await run({ agentState: state });
    expect(result.verified).toBe(scenario === 'absent' || scenario === 'new picker');
    if (scenario === 'absent' || scenario === 'new picker') expect(recordCleanupOutcome).not.toHaveBeenCalled();
    else expect(recordCleanupOutcome).toHaveBeenCalledWith('agent-1', expect.objectContaining({ branch, status: 'blocked' }));
  });

  it.each(['released', 'pathless-hold', 'still-bound', 'seeded', 'ref-present', 'foreign-capture'])('settles only artifact-free released selections: %s', async scenario => {
    const selected = 'claim/issue-10';
    const delivered = 'claim/issue-11';
    const captured = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: scenario === 'foreign-capture' ? '/foreign' : '/repo', branch: delivered, path: WORKTREE, head: HEAD };
    const state = { ...agentState({ isWorktree: false, worktreeBranch: null, workspacePath: '/repo',
      claimBranches: scenario === 'still-bound' ? [selected, delivered] : [delivered],
      claimReleasedBranches: [selected], checkoutCapture: { status: 'captured' }, completedCheckouts: [captured],
      checkoutSeeds: scenario === 'seeded' ? [{ branch: selected }] : [],
      cleanupOutcomes: scenario === 'pathless-hold' ? { old: { branch: selected, status: 'blocked', reason: 'claim-owner-active' } } : {} }),
      id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT };
    if (scenario === 'ref-present') readLocalBranchPresence.mockResolvedValue(true);
    findPullRequestForBranch.mockImplementation(async branch => branch === delivered
      ? { status: 'found', url: 'https://github.com/example/repo/pull/11', detail: 'MERGED' }
      : { status: 'none', url: null, detail: null });
    const result = await run({ agentState: state });
    expect(result.verified).toBe(['released', 'pathless-hold', 'seeded'].includes(scenario));
    const released = recordCleanupOutcome.mock.calls.some(([, row]) => row.branch === selected
      && row.reason === 'released-selection-no-local-artifacts');
    expect(released).toBe(['released', 'pathless-hold', 'seeded'].includes(scenario));
    expect(retireInventoriedCheckout).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each(['retired', 'restored'])('ignores legacy superseded seed generations while verifying branch delivery: %s', async scenario => {
    const root = await mkdtemp(join(tmpdir(), 'portos-claim-generations-'));
    try {
      const branch = 'claim/issue-7';
      const path = join(root, 'claim');
      const identity = { dev: '1', ino: '2', birthtimeNs: '3' };
      const seed = checkout => ({ version: 1, agentId: 'agent-1', startedAt: CREATED_AT, seededAt: CREATED_AT,
        repoPath: '/repo', branch, path, repository: identity, checkout,
        incarnation: { pointer: identity, gitdir: { path: '/repo/.git/worktrees/claim', ...identity } } });
      let first = seed(identity);
      if (scenario === 'restored') {
        await mkdir(path);
        const { lstat } = await vi.importActual('node:fs/promises');
        const stat = await lstat(path, { bigint: true });
        first = seed({ dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) });
      }
      const state = { ...agentState({ isWorktree: false, worktreeBranch: null, workspacePath: '/repo',
        claimBranches: [branch], claimReleasedBranches: [], checkoutCapture: { status: 'captured' }, completedCheckouts: [],
        checkoutSeeds: [seed({ dev: '1', ino: '9', birthtimeNs: '3' })],
        supersededCheckoutSeeds: [{ ...first, supersededAt: CREATED_AT }] }),
        id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT };
      findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/7', detail: 'MERGED' });
      const result = await run({ agentState: state });
      expect(result.verified).toBe(true);
      const held = recordCleanupOutcome.mock.calls.some(([, row]) => row.branch === branch
        && row.status === 'blocked' && row.reason === 'superseded-checkout-generation-present');
      expect(held).toBe(false);
      // The retired generation still requires the branch's full delivery proof.
      expect(findPullRequestForBranch).toHaveBeenCalledOnce();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('retains each missing claim checkout without spawning bookkeeping agents', async () => {
    const branches = ['claim/issue-11', 'claim/issue-12'];
    findPullRequestForBranch.mockImplementation(async branch => ({ status: 'found', detail: 'OPEN', number: branches.indexOf(branch) + 11,
      url: `https://github.com/example/repo/pull/${branches.indexOf(branch) + 11}` }));
    const state = agentState({ isWorktree: false, worktreeBranch: null, workspacePath: '/repo', claimPicksOwnBranch: true,
      claimBranches: [branches[0]], claimReleasedBranches: branches });
    const result = await run({ agentState: state });
    expect(result.branches.map(item => item.branch)).toEqual(branches);
    expect(addTask).not.toHaveBeenCalled();
    for (const branch of branches) expect(recordCleanupOutcome).toHaveBeenCalledWith('agent-1', expect.objectContaining({ branch, status: 'blocked' }));
    expect(cleanupMerged).not.toHaveBeenCalled();
  });
  // #12769: "Cleanup blocked: claim-owner-ambiguous" named no run, so nobody
  // could tell which live run to look at.
  it('names the live runs that keep a swarm checkout ambiguous', async () => {
    const pending = (id) => ({ id, status: 'running', workspacePath: '/repo',
      metadata: { sourceWorkspace: '/repo', claimBranch: `claim/issue-${id.length}`, claimPicksOwnBranch: false, claimSelectionPending: true } });
    readClaimOwnershipAgents.mockResolvedValue([pending('agent-a'), pending('agent-bb'),
      { id: 'agent-done', status: 'completed', metadata: { sourceWorkspace: '/repo', claimSelectionPending: true } }]);
    const state = agentState({ isWorktree: false, worktreeBranch: null, workspacePath: '/repo', claimPicksOwnBranch: true,
      claimBranches: ['claim/issue-11'] });
    await run({ agentState: state });
    expect(recordCleanupOutcome).toHaveBeenCalledWith('agent-1', expect.objectContaining({
      branch: 'claim/issue-11', status: 'blocked', reason: 'claim-owner-ambiguous', owners: ['agent-a', 'agent-bb'] }));
  });
  it('scans claim holds for a completed claim checkout, not an unrelated worktree', async () => {
    const events = new EventEmitter();
    const unbind = bindCompletionRetirementEvents(events);
    try {
      await events.listeners('agent:completed')[0]({ id: 'unrelated', metadata: { isWorktree: true,
        workspacePath: '/repo/data/cos/worktrees/agent-unrelated', worktreeBranch: 'cos/task/unrelated' } });
      expect(readBranchCompletionPolicies).not.toHaveBeenCalled();
      await events.listeners('agent:completed')[0]({ id: 'claim-owner', metadata: { isWorktree: true,
        workspacePath: '/repo/data/cos/worktrees/claim-example', worktreeBranch: 'claim/issue-11' } });
    } finally { unbind(); }
    expect(readBranchCompletionPolicies).toHaveBeenCalledOnce();
  });
  it.each(['bound-elsewhere', 'bound-here', 'completed', 'pending-only-completed', 'racing-bind'])('rechecks the recorded hold when its picker changes ownership: %s', async scenario => {
    const branch = 'claim/issue-11';
    const capture = { version: 1, agentId: 'agent-1', startedAt: CREATED_AT, capturedAt: CREATED_AT,
      repoPath: '/repo', branch, path: WORKTREE, head: HEAD };
    const state = { ...agentState({ isWorktree: false, worktreeBranch: null, workspacePath: '/repo',
      claimBranches: [branch], completedCheckouts: [capture], checkoutCapture: { status: 'captured' },
      repoStateVerification: { status: 'pending' }, completionCleanup: { status: 'completed' } }),
    id: 'agent-1', taskId: 'task-1', status: 'completed', completedAt: CREATED_AT, result: { success: false, cleanupPending: true } };
    const owner = { id: 'picker', status: 'running', workspacePath: '/repo', metadata:
      scenario === 'pending-only-completed' ? { claimSelectionPending: true } : { claimPicksOwnBranch: true } };
    const pendingTask = { ...task(), status: 'in_progress', metadata: { ...task().metadata,
      deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: state.id } };
    getTaskById.mockResolvedValue(pendingTask);
    getAgentRecord.mockResolvedValue(state);
    readBranchCompletionPolicies.mockResolvedValue([state]);
    readClaimOwnershipAgents.mockImplementation(async () => [owner]);
    recordCleanupOutcome.mockImplementation(async (_id, row) => {
      state.metadata.cleanupOutcomes = { [row.branch]: row };
      return true;
    });
    listWorktrees.mockResolvedValue([{ ...RELEASE, branch }]);
    readCompletedCheckoutIdentity.mockResolvedValue(capture);
    recordBranchReconcileOutcome.mockImplementation(async (_app, input) => ({
      retirementObligations: input.retirementObligations?.map(row => ({ ...row })) || [],
    }));
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://github.com/example/repo/pull/11', detail: 'MERGED' });
    readMergedDelivery.mockResolvedValue(true);
    existsSync.mockReturnValue(true);
    localBranch(true);
    const events = new EventEmitter();
    const unbind = bindCompletionRetirementEvents(events);
    try {
      let releaseOwnerRead;
      let readStarted;
      const entered = new Promise(resolve => { readStarted = resolve; });
      if (scenario === 'racing-bind') readClaimOwnershipAgents.mockImplementationOnce(() => {
        readStarted();
        return new Promise(resolve => { releaseOwnerRead = resolve; });
      });
      const initial = run({ agentState: state, task: pendingTask, success: false });
      if (scenario === 'racing-bind') await entered;
      else {
        expect((await initial).branches[0].skipReason).toBe('claim-owner-ambiguous');
        expect(state.metadata.cleanupOutcomes[branch].owners).toEqual(['picker']);
        expect(state.metadata.cleanupOutcomes[branch].path).toBe(WORKTREE);
      }
      const previousOwner = structuredClone(owner);
      if (scenario === 'completed' || scenario === 'pending-only-completed') owner.status = 'completed';
      else owner.metadata.claimBranches = [scenario === 'bound-here' ? branch : 'claim/issue-12'];
      const completed = scenario === 'completed' || scenario === 'pending-only-completed';
      const event = completed ? 'agent:completed' : 'claim:ownership-changed';
      const wake = events.listeners(event)[0](completed ? owner : { agentId: owner.id });
      if (scenario === 'racing-bind') {
        releaseOwnerRead([previousOwner]);
        expect((await initial).branches[0].skipReason).toBe('claim-owner-ambiguous');
      }
      await wake;
    } finally { unbind(); }
    if (scenario === 'bound-here') {
      expect(state.metadata.cleanupOutcomes[branch]).toMatchObject({ status: 'blocked', reason: 'claim-owner-active', owners: ['picker'] });
      expect(retireInventoriedCheckout).not.toHaveBeenCalled();
      expect(updateTask).not.toHaveBeenCalled();
    } else {
      expect(state.metadata.cleanupOutcomes[branch]).toMatchObject({ status: 'verified', reason: 'retirement-receipt-verified' });
      expect(retireInventoriedCheckout).toHaveBeenCalledOnce();
      expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'completed' }), expect.anything(), expect.anything());
    }
  });
  it('does not infer branches from output or override manual handoffs and failed retries', async () => {
    const state = agentState({ isWorktree: false, worktreeBranch: null, claimPicksOwnBranch: true, claimBranches: ['claim/issue-11'] });
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'OPEN', url: 'https://github.com/example/repo/pull/11' });
    await run({ agentState: state, task: task({ prCompletion: 'leave-open' }) });
    await run({ agentState: state, success: false });
    await run({ agentState: { ...state, metadata: { ...state.metadata, claimBranches: [] }, output: 'claim/issue-22' } });
    expect(addTask).not.toHaveBeenCalled();
    expect(cleanupMerged).not.toHaveBeenCalled();
  });
});
