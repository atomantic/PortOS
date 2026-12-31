import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteRemoteBranchAtHeadMock,
  execGitMock,
  findPullRequestForBranchMock,
  getAgent,
  getPullRequestStateMock,
  git,
  mockWorktreeAgent,
  queuePendingMergeMock,
  removeWorktree,
  resolveWorktreeDisposition,
  usePrCreationDefaults,
} from './agentWorktreeCleanup.testFixtures.js';

import { cleanupAgentWorktree } from './agentWorktreeCleanup.js';

const unchangedCleanup = vi.hoisted(() => ({
  removeWorktree: vi.fn(async () => ({ removed: true })),
  deleteCompletedLocalBranch: vi.fn(async () => true),
}));
vi.mock('../worktree/remove.js', async actual => ({ ...await actual(), ...unchangedCleanup }));

describe('upstream no-change audit retirement', () => {
  beforeEach(() => vi.clearAllMocks());
  it('releases only verified unchanged checkout and local branch, never merges or publishes', async () => {
    const baseSha = 'a'.repeat(40);
    getAgent.mockReset().mockResolvedValue(mockWorktreeAgent({ contributionExecution: { baseSha, assignedBranch: 'cos/task-abc123', issueOnlyAudit: true }, contributionUnchangedHead: baseSha }));
    expect(await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', originalTask: { metadata: { contributionExecution: { baseSha, assignedBranch: 'cos/task-abc123', issueOnlyAudit: true } } } })).toEqual([]);
    expect(unchangedCleanup.removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { unchangedUpstreamHead: baseSha });
    expect(unchangedCleanup.deleteCompletedLocalBranch).toHaveBeenCalledWith('/mock/workspace', 'cos/task-abc123', baseSha);
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(deleteRemoteBranchAtHeadMock).not.toHaveBeenCalled();
  });
  it('keeps unverified or incomplete audit work in place', async () => {
    const baseSha = 'a'.repeat(40);
    getAgent.mockReset().mockResolvedValue(mockWorktreeAgent({ contributionExecution: { baseSha, assignedBranch: 'cos/task-abc123', issueOnlyAudit: true }, contributionUnchangedHead: baseSha }));
    expect(await cleanupAgentWorktree('agent-1', false, { prCreation: 'always' })).toEqual([]);
    expect(unchangedCleanup.removeWorktree).not.toHaveBeenCalled();
    expect(unchangedCleanup.deleteCompletedLocalBranch).not.toHaveBeenCalled();
  });
});

describe('cleanupAgentWorktree - PR-creation path', () => {
  usePrCreationDefaults();

  // --- skipMerge tests for review-loop follow-up cleanup ---

  it.each(['OPEN', 'MERGED'])('cleans a fork local branch only after its exact PR is %s', async state => {
    getAgent.mockResolvedValue(mockWorktreeAgent({ worktreeBranch: 'fork/contributor/main' }));
    getPullRequestStateMock.mockResolvedValueOnce({ status: 'known', state });
    const originalTask = { metadata: { reviewLoopFollowUp: true, reviewLoopPRNumber: 42, reviewLoopPRBranch: 'main',
      forkHead: { remoteUrl: 'https://github.com/contributor/example.git', ownerLogin: 'contributor' } } };
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'never', skipMerge: true, originalTask });
    expect(getPullRequestStateMock).toHaveBeenCalledWith('42', expect.objectContaining({ cwd: '/mock/workspace' }));
    expect(findPullRequestForBranchMock).not.toHaveBeenCalled();
    if (state === 'MERGED') {
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'fork/contributor/main', { merge: false });
    } else expect(removeWorktree).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('should pass merge: false in the auto-merge fallback when skipMerge is true (review-loop follow-up cleanup)', async () => {
    // The follow-up agent already merged via `gh pr merge`; re-merging the worktree
    // branch into source workspace would duplicate the squashed commits.
    findPullRequestForBranchMock.mockResolvedValueOnce({ status: 'found', detail: 'MERGED' });
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'never', skipMerge: true });

    expect(removeWorktree).toHaveBeenCalledWith(
      'agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false }
    );
  });

  it('should still pass merge: true in the auto-merge fallback when skipMerge is false on success', async () => {
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'never', skipMerge: false });

    expect(removeWorktree).toHaveBeenCalledWith(
      'agent-1', '/mock/workspace', 'cos/task-abc123', { merge: true }
    );
  });
});

// The throwaway-worktree posture (programmatic-I/O reasoning agents)
// is the "reasoner can't land code" safety guarantee:
// the worktree is discarded with NO merge and NO PR even when openPR is set, so
// a reasoning agent that touched code can never push it. Derived inside the sink
// from originalTask.metadata.discardWorktree. These lock the behavior, not just
// the config default (taskSchedule.test.js pins the default).
describe('cleanupAgentWorktree - discardWorktree (throwaway reasoning worktree)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAgent.mockResolvedValue(mockWorktreeAgent());
    git.getRepoBranches.mockResolvedValue({ baseBranch: 'main', devBranch: null });
  });

  it('removes the worktree with merge:false and never pushes/opens a PR — even with openPR:true', async () => {
    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      originalTask: { metadata: { discardWorktree: true } }
    });

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    // `discardDirt` is part of the posture, not an optimization: the discard
    // prompt invites scratch edits, and removeWorktree otherwise ABORTS on dirt
    // — stranding one full checkout per run.
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false, discardDirt: true });
    // Discard wins over openPR — no code is ever pushed or PR'd.
    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
  });

  it('treats the re-parsed string "true" as discard (metadata round-trips through the task store)', async () => {
    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      originalTask: { metadata: { discardWorktree: 'true' } }
    });

    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false, discardDirt: true });
    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
  });

  it('does NOT discard when the flag is absent — the normal openPR path still runs', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/9' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      originalTask: { metadata: {} }
    });

    // No discard → the standard openPR flow pushes + creates a PR.
    expect(git.push).toHaveBeenCalled();
    expect(git.createPR).toHaveBeenCalled();
  });
});

// A completing agent reaches cleanup TWICE by design — the runner path
// (`handleAgentCompletion` → `runAgentCompletionCleanup`) and the spawner's
// unconditional `finally` safety net. Driven by independent events, the two
// overlapped: the loser read `git status --porcelain` while the winner was
// mid-`git worktree remove --force`, saw the in-progress deletions as dirt, and
// reported "Worktree preserved — uncommitted changes detected" for a worktree
// that removed cleanly (observed on agent-ce67bb09, whose PR had already merged).
describe('cleanupAgentWorktree — re-entrancy (duplicate completion paths)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queuePendingMergeMock.mockResolvedValue(false);
    getAgent.mockResolvedValue(mockWorktreeAgent());
    git.getRepoBranches.mockResolvedValue({ baseBranch: 'main', devBranch: null });
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/1' });
    git.generatePRDescription.mockResolvedValue('body');
    git.suggestPRTitle.mockResolvedValue('title');
  });

  it('coalesces two overlapping cleanups of the SAME agent into one pass', async () => {
    // Park the first pass INSIDE removeWorktree so the second call provably
    // lands mid-flight — the exact interleaving that produced the false warning.
    // `removeCalled` is what makes it provable: releasing on a bare microtask
    // tick would fire before the pass had even reached removeWorktree.
    let releaseRemove;
    const removeCalled = new Promise((signalCalled) => {
      removeWorktree.mockImplementation(() => new Promise((res) => {
        releaseRemove = () => res({ merged: false, removed: true, warnings: [] });
        signalCalled();
      }));
    });

    const first = cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });
    await removeCalled;
    const second = cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    releaseRemove();
    const [firstWarnings, secondWarnings] = await Promise.all([first, second]);

    // ONE removal, ONE push, ONE PR — the duplicate caller joined the pass.
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(git.push).toHaveBeenCalledTimes(1);
    expect(git.createPR).toHaveBeenCalledTimes(1);
    // ...and both callers observe the same verdict, so neither can report a
    // "preserved" warning the other's run never produced.
    expect(secondWarnings).toEqual(firstWarnings);
  });

  // The guard is keyed per agent — two agents finishing together must NOT be
  // collapsed into one cleanup. `prCreation: 'never'` keeps this on the plain merge
  // path so it asserts the keying and nothing else.
  it('does NOT coalesce across different agents', async () => {
    // Park each pass inside removeWorktree so both are in flight at once, and
    // parking keeps the post-removal follow-up machinery out of the test.
    const reached = [];
    const arrivals = [];
    removeWorktree.mockImplementation((agentId) => new Promise(() => {
      reached.push(agentId);
      arrivals.shift()?.();
    }));
    const nextArrival = () => new Promise((res) => { arrivals.push(res); });

    // B starts only once A is parked. A is still in flight, so this is the
    // overlap the guard has to distinguish — started sequentially so the two
    // passes don't race the lazy module graph and make the test flaky.
    const aParked = nextArrival();
    cleanupAgentWorktree('agent-A', true, { prCreation: 'never' });
    await aParked;
    const bParked = nextArrival();
    cleanupAgentWorktree('agent-B', true, { prCreation: 'never' });
    await bParked;

    expect(reached).toEqual(['agent-A', 'agent-B']);
  });

  it('releases the guard so a LATER cleanup of the same agent still runs', async () => {
    removeWorktree.mockResolvedValue({ merged: false, removed: true, warnings: [] });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(removeWorktree).toHaveBeenCalledTimes(2);
  });

  // A failing removal is reported as a warning, not a throw — so the joiner must
  // receive that SAME warning rather than re-deriving its own verdict from a
  // worktree the failed pass may have left half-removed.
  it('gives the joiner the same warnings when the pass FAILS, and still releases the guard', async () => {
    let releaseRemove;
    const removeCalled = new Promise((signalCalled) => {
      removeWorktree.mockImplementation(() => new Promise((_res, rej) => {
        releaseRemove = () => rej(new Error('git exploded'));
        signalCalled();
      }));
    });

    const first = cleanupAgentWorktree('agent-1', true, { prCreation: 'never' });
    await removeCalled;
    const second = cleanupAgentWorktree('agent-1', true, { prCreation: 'never' });
    releaseRemove();

    const [firstWarnings, secondWarnings] = await Promise.all([first, second]);
    expect(firstWarnings.join(' ')).toContain('git exploded');
    expect(secondWarnings).toEqual(firstWarnings);
    expect(removeWorktree).toHaveBeenCalledTimes(1);

    // Guard cleared → a later cleanup is not wedged on the failed pass.
    removeWorktree.mockResolvedValue({ merged: false, removed: true, warnings: [] });
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'never' });
    expect(removeWorktree).toHaveBeenCalledTimes(2);
  });
});

describe('cleanupAgentWorktree - remote copy of a locally merged branch', () => {
  // The auto-merge posture (worktree, no PR) lands the branch by local merge and
  // deletes it. An agent that pushed the branch anyway leaves origin a copy
  // nothing reads. Cleanup deletes that copy itself — off the shared clone's
  // remote-tracking ref (a worktree push updates it, so the common no-push case
  // never touches the network), only when the pushed tip is already merged, and
  // lease-protected so a copy origin moved past is refused rather than deleted.
  const BRANCH = 'cos/task-abc123';
  const SHA = 'a'.repeat(40);
  const mergedLocally = () => removeWorktree.mockResolvedValue({ merged: true, removed: true, uncommittedSaved: false, warnings: [] });
  const tracking = (sha) => ({ exitCode: sha ? 0 : 1, stdout: sha ? `${sha}\n` : '', stderr: '' });

  beforeEach(() => {
    vi.clearAllMocks();
    // `clearAllMocks` drains calls, not once-queues — reset both mocks so a test
    // that stops early can never hand its leftover answers to the next one.
    execGitMock.mockReset().mockResolvedValue({ exitCode: 128, stdout: '', stderr: '' });
    deleteRemoteBranchAtHeadMock.mockReset().mockResolvedValue(null);
    git.hasBranchMergeEvidence.mockReset().mockResolvedValue(false);
    getAgent.mockResolvedValue(mockWorktreeAgent());
  });
  afterEach(() => removeWorktree.mockResolvedValue(undefined));

  it('deletes origin\'s copy, lease-protected, when the pushed tip is already merged', async () => {
    mergedLocally();
    execGitMock.mockResolvedValueOnce(tracking(SHA));
    git.hasBranchMergeEvidence.mockResolvedValueOnce(true);
    const warnings = await cleanupAgentWorktree('agent-1', true, {});
    expect(execGitMock).toHaveBeenNthCalledWith(1, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${BRANCH}`], '/mock/workspace', { ignoreExitCode: true });
    expect(git.hasBranchMergeEvidence).toHaveBeenCalledWith('/mock/workspace', SHA, 'HEAD');
    // The tracking-ref SHA is the lease: a stale ref is refused as a moved head.
    expect(deleteRemoteBranchAtHeadMock).toHaveBeenCalledTimes(1);
    expect(deleteRemoteBranchAtHeadMock).toHaveBeenCalledWith('/mock/workspace', BRANCH, SHA);
    // A clean finish, not a cleanup issue — no warning, so no recovery task.
    expect(warnings).toEqual([]);
  });

  it('never touches the network when this clone never pushed the branch', async () => {
    mergedLocally();
    execGitMock.mockResolvedValueOnce(tracking(null));
    await cleanupAgentWorktree('agent-1', true, {});
    expect(execGitMock).toHaveBeenCalledTimes(1);
    expect(git.hasBranchMergeEvidence).not.toHaveBeenCalled();
    expect(deleteRemoteBranchAtHeadMock).not.toHaveBeenCalled();
  });

  it('leaves the copy alone when the pushed tip is not merged into the checkout', async () => {
    mergedLocally();
    execGitMock.mockResolvedValueOnce(tracking(SHA));
    git.hasBranchMergeEvidence.mockResolvedValueOnce(false);
    const warnings = await cleanupAgentWorktree('agent-1', true, {});
    expect(execGitMock).toHaveBeenCalledTimes(1);
    expect(deleteRemoteBranchAtHeadMock).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it('never asks about the remote unless cleanup actually merged the branch', async () => {
    removeWorktree.mockResolvedValue({ merged: false, removed: true, uncommittedSaved: false, warnings: [] });
    await cleanupAgentWorktree('agent-1', true, { skipMerge: true });
    expect(execGitMock).not.toHaveBeenCalled();
    expect(deleteRemoteBranchAtHeadMock).not.toHaveBeenCalled();
  });

  it('a refused delete is not a cleanup warning — branch reconcile takes what is left', async () => {
    mergedLocally();
    execGitMock.mockResolvedValueOnce(tracking(SHA));
    deleteRemoteBranchAtHeadMock.mockResolvedValueOnce('remote branch head changed');
    git.hasBranchMergeEvidence.mockResolvedValueOnce(true);
    const warnings = await cleanupAgentWorktree('agent-1', true, {});
    // The delete was attempted and refused — the silence is deliberate, not a skip.
    expect(deleteRemoteBranchAtHeadMock).toHaveBeenCalledTimes(1);
    expect(warnings).toEqual([]);
  });

  it('a git call that throws is swallowed — cleanup still returns its warnings and finishes', async () => {
    // Every await in the helper carries its own catch; drop one and a spawn
    // failure rejects the whole cleanup, losing its warnings and the follow-up.
    mergedLocally();
    execGitMock.mockResolvedValueOnce(tracking(SHA));
    deleteRemoteBranchAtHeadMock.mockRejectedValueOnce(new Error('spawn git ENOENT'));
    git.hasBranchMergeEvidence.mockResolvedValueOnce(true);
    await expect(cleanupAgentWorktree('agent-1', true, {})).resolves.toEqual([]);
  });
});

// The names are the policy contract; lifecycle behavior remains covered above.
// In particular, no branch identity is uncertainty even when ok is true.
describe('resolveWorktreeDisposition', () => {
  it.each([
    [true, 'always', null, {}, 'open-pr', false],
    [false, 'always', null, {}, 'merge-or-preserve', false],
    [true, 'never', null, {}, 'merge-or-preserve', true],
    [false, 'never', null, {}, 'merge-or-preserve', false],
    [true, 'if-missing', { category: 'pr-missing' }, {}, 'open-pr', false],
    [true, 'if-missing', { ok: true, branch: 'example' }, {}, 'stand-down', true],
    [true, 'if-missing', { ok: true, branch: 'example', branchProvenEmpty: true }, {}, 'stand-down', true],
    [true, 'if-missing', { ok: true, branch: null }, {}, 'stand-down-uncertain', true],
    [true, 'if-missing', { category: 'forge-unreachable' }, {}, 'stand-down-uncertain', true],
    [true, 'if-missing', null, {}, 'stand-down-uncertain', true],
    [false, 'if-missing', { status: 'found', detail: 'OPEN', url: 'https://github.com/test/repo/pull/1' }, {}, 'stranded-pr-handoff', false],
    [false, 'if-missing', { status: 'found', detail: 'opened', url: 'https://gitlab.example.com/team/repo/-/merge_requests/1' }, {}, 'stranded-pr-handoff', false],
    [false, 'if-missing', { status: 'found', detail: 'MERGED', url: 'https://github.com/test/repo/pull/1' }, {}, 'merge-or-preserve', false],
    [false, 'if-missing', { status: 'found', detail: 'CLOSED', url: 'https://github.com/test/repo/pull/1' }, {}, 'merge-or-preserve', false],
    [false, 'if-missing', { status: 'found' }, {}, 'merge-or-preserve', false],
    [false, 'if-missing', { status: 'unavailable' }, {}, 'merge-or-preserve', false],
    [false, 'if-missing', { status: 'none' }, {}, 'merge-or-preserve', false],
    [true, 'always', null, { discardWorktree: true }, 'discard', false],
    [false, 'if-missing', { status: 'found', url: 'https://github.com/test/repo/pull/1' }, { discardWorktree: true }, 'discard', false],
    [true, 'always', null, { isWorktree: false, discardWorktree: true }, 'not-a-worktree', false],
    [true, 'never', null, { skipMerge: true }, 'merge-or-preserve', false],
  ])('success=%s creation=%s verdict=%j overrides=%j → %s', (success, prCreation, prClaimVerdict, overrides, disposition, merge) => {
    expect(resolveWorktreeDisposition({ success, prCreation, prClaimVerdict, ...overrides }))
      .toEqual({ disposition, merge });
  });
});
