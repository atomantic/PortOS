import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/execGit.js', () => ({ execGit: vi.fn() }));

vi.mock('./forgeAuth.js', () => ({
  resolveForgeForRepo: vi.fn().mockResolvedValue({ cli: 'gh', env: null }),
}));
vi.mock('./github/github.js', () => ({
  findPullRequestForBranch: vi.fn().mockResolvedValue({ status: 'none', url: null, detail: null }),
  getPullRequestState: vi.fn().mockResolvedValue({ status: 'unavailable', state: null, detail: null }),
}));
const resolveForgeExecOptions = vi.hoisted(() => vi.fn());
vi.mock('./forgeExecOptions.js', () => ({ resolveForgeExecOptions }));
const hasQueuedMergeHandoff = vi.hoisted(() => vi.fn());
vi.mock('./cos/cosMergeHandoff.js', () => ({ hasQueuedMergeHandoff }));
vi.mock('./gitlab.js', () => ({
  findMergeRequestForBranch: vi.fn().mockResolvedValue({ status: 'none', url: null, detail: null }),
}));

import { execGit } from '../lib/execGit.js';
import { resolveForgeForRepo } from './forgeAuth.js';
import { findPullRequestForBranch, getPullRequestState } from './github/github.js';
import { findMergeRequestForBranch } from './gitlab.js';
import { readMergedPrTip, isMergedPrHead, probeChangeRequestState, probePrForBranch, readPullRequest, readPullRequestOutcome, isOpenSameRepoPr } from './prProbe.js';

beforeEach(() => {
  vi.clearAllMocks();
  execGit.mockResolvedValue({ exitCode: 0, stdout: 'published-head\n' });
  resolveForgeForRepo.mockResolvedValue({ cli: 'gh', env: null });
  findPullRequestForBranch.mockResolvedValue({ status: 'none', url: null, detail: null });
  findMergeRequestForBranch.mockResolvedValue({ status: 'none', url: null, detail: null });
  getPullRequestState.mockResolvedValue({ status: 'unavailable', state: null, detail: null });
  hasQueuedMergeHandoff.mockResolvedValue(false);
});

describe('probePrForBranch', () => {
  it('reports readable:true with a live prState when GitHub finds the PR', async () => {
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://example.com/pr/1', number: 1, detail: 'MERGED', headRefOid: 'ABC123' });

    const result = await probePrForBranch('/repo', 'my-branch');

    expect(findPullRequestForBranch).toHaveBeenCalledWith('my-branch', { cwd: '/repo', env: null });
    expect(findMergeRequestForBranch).not.toHaveBeenCalled();
    expect(result).toEqual({ prState: 'MERGED', prUrl: 'https://example.com/pr/1', prNumber: 1, prHead: 'abc123', cli: 'gh', readable: true });
  });

  it('propagates GitHub-confirmed pending auto-merge without claiming MERGED', async () => {
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'OPEN', autoMergeEnabled: true, headRefOid: 'published-head' });
    expect(await probePrForBranch('/repo', 'my-branch')).toMatchObject({ prState: 'OPEN', readable: true, autoMergeEnabled: true });
  });

  it.each([
    ['unpublished commits', { exitCode: 0, stdout: 'local-only-head\n' }],
    ['missing local branch', { exitCode: 1, stdout: '' }],
    ['unreadable local head', null],
  ])('refuses a remote auto-merge handoff with %s', async (_name, local) => {
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'OPEN', autoMergeEnabled: true, headRefOid: 'published-head' });
    if (local) execGit.mockResolvedValue(local);
    else execGit.mockRejectedValue(new Error('unreadable'));
    expect(await probePrForBranch('/repo', 'my-branch')).not.toHaveProperty('autoMergeEnabled', true);
  });

  it('reports a pending-merge receipt for the published head without claiming MERGED', async () => {
    const pr = { status: 'found', url: 'https://github.com/example/repo/pull/7', number: 7, detail: 'OPEN', headRefOid: 'published-head' };
    findPullRequestForBranch.mockResolvedValue(pr);
    hasQueuedMergeHandoff.mockResolvedValue(true);
    expect(await probePrForBranch('/repo', 'my-branch')).toMatchObject({ prState: 'OPEN', readable: true, mergeHandoffQueued: true });
    expect(hasQueuedMergeHandoff).toHaveBeenCalledWith({ prUrl: pr.url, prBranch: 'my-branch', headSha: 'published-head' });

    // Local commits the receipt never covered keep the run on recovery.
    hasQueuedMergeHandoff.mockClear();
    execGit.mockResolvedValue({ exitCode: 0, stdout: 'local-only-head\n' });
    expect(await probePrForBranch('/repo', 'my-branch')).not.toHaveProperty('mergeHandoffQueued');
    expect(hasQueuedMergeHandoff).not.toHaveBeenCalled();
  });

  it('uppercases whatever case the forge returned for prState', async () => {
    findPullRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://example.com/pr/1', number: 1, detail: 'open' });
    const result = await probePrForBranch('/repo', 'my-branch');
    expect(result.prState).toBe('OPEN');
  });

  it('is readable:true with a null prState when the forge found no PR for the branch', async () => {
    const result = await probePrForBranch('/repo', 'my-branch');
    expect(result).toEqual({ prState: null, prUrl: null, prNumber: null, cli: 'gh', readable: true });
  });

  it('is readable:false when the forge call itself fails', async () => {
    findPullRequestForBranch.mockResolvedValue({ status: 'unavailable' });
    const result = await probePrForBranch('/repo', 'my-branch');
    expect(result).toEqual({ prState: null, prUrl: null, prNumber: null, cli: 'gh', readable: false });
  });

  it('is readable:false when no forge CLI could be resolved for the repo', async () => {
    resolveForgeForRepo.mockResolvedValue({ cli: null, env: null });
    const result = await probePrForBranch('/repo', 'my-branch');
    expect(result).toEqual({ prState: null, prUrl: null, prNumber: null, cli: null, readable: false });
    expect(findPullRequestForBranch).not.toHaveBeenCalled();
  });

  it('is readable:false when resolving the forge itself throws', async () => {
    resolveForgeForRepo.mockRejectedValue(new Error('no git remote'));
    const result = await probePrForBranch('/repo', 'my-branch');
    expect(result.readable).toBe(false);
  });

  it.each([
    ['opened', 'OPEN'],
    ['merged', 'MERGED'],
    ['closed', 'CLOSED'],
    [null, null],
  ])('routes to GitLab with the IID and normalizes state %s', async (detail, prState) => {
    resolveForgeForRepo.mockResolvedValue({ cli: 'glab', env: null });
    findMergeRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://gitlab.example.com/mr/4', number: 4, detail });

    const result = await probePrForBranch('/repo', 'my-branch');

    expect(findMergeRequestForBranch).toHaveBeenCalledWith('my-branch', '/repo');
    expect(findPullRequestForBranch).not.toHaveBeenCalled();
    expect(result).toEqual({ prState, prUrl: 'https://gitlab.example.com/mr/4', prNumber: 4, prHead: null, cli: 'glab', readable: detail !== null });
  });
});

// Authorizes discarding a checkout's uncommitted work, so every non-exact answer is null.
describe('readMergedPrTip', () => {
  it.each([
    ['merged at the local tip', { status: 'found', detail: 'MERGED', headRefOid: 'Published-Head' }, 'published-head'],
    ['merged at an older head', { status: 'found', detail: 'MERGED', headRefOid: 'older-head' }, null],
    ['merged without a head', { status: 'found', detail: 'MERGED' }, null],
    ['still open', { status: 'found', detail: 'OPEN', headRefOid: 'published-head' }, null],
    ['no PR', { status: 'none', detail: null }, null],
    ['unreadable forge', { status: 'unavailable', detail: 'gh failed' }, null],
  ])('answers %s', async (_name, found, expected) => {
    findPullRequestForBranch.mockResolvedValue(found);
    expect(await readMergedPrTip('/repo', 'my-branch')).toBe(expected);
  });

  it('answers null for a missing local branch', async () => {
    execGit.mockResolvedValue({ exitCode: 1, stdout: '' });
    findPullRequestForBranch.mockResolvedValue({ status: 'found', detail: 'MERGED', headRefOid: '' });
    expect(await readMergedPrTip('/repo', 'my-branch')).toBe(null);
  });
});

describe('isMergedPrHead', () => {
  it.each([
    ['merged at the observed head', { status: 'found', detail: 'MERGED', headRefOid: 'ABC' }, 'abc', true],
    ['merged at another head', { status: 'found', detail: 'MERGED', headRefOid: 'older' }, 'abc', false],
    ['still open', { status: 'found', detail: 'OPEN', headRefOid: 'abc' }, 'abc', false],
    ['unreadable forge', { status: 'unavailable', detail: 'gh failed' }, 'abc', false],
    ['no observed head', { status: 'found', detail: 'MERGED', headRefOid: 'abc' }, '', false],
  ])('answers %s', async (_name, found, head, expected) => {
    findPullRequestForBranch.mockResolvedValue(found);
    expect(await isMergedPrHead('/repo', 'my-branch', head)).toBe(expected);
  });
});

// A caller that already knows WHICH change request it means (a review-loop
// follow-up carries the number) must not be answered about a different one: a
// reused branch makes the branch lookup's newest PR the wrong PR.
describe('probeChangeRequestState', () => {
  it('asks GitHub by number, bypassing the branch lookup entirely', async () => {
    getPullRequestState.mockResolvedValue({ status: 'known', state: 'MERGED', detail: null });

    const result = await probeChangeRequestState('/repo', { number: 7653, branch: 'claim/issue-7625' });

    expect(getPullRequestState).toHaveBeenCalledWith('7653', { cwd: '/repo', env: null });
    expect(findPullRequestForBranch).not.toHaveBeenCalled();
    expect(result).toEqual({ prState: 'MERGED', cli: 'gh', readable: true });
  });

  it.each([
    ['gh could not answer', { status: 'unavailable', state: null, detail: 'gh failed' }],
    ['gh answered without a state', { status: 'known', state: null, detail: null }],
  ])('reports unreadable — never "not merged" — when %s', async (_label, view) => {
    getPullRequestState.mockResolvedValue(view);
    expect(await probeChangeRequestState('/repo', { number: 7653, branch: 'b' }))
      .toEqual({ prState: null, cli: 'gh', readable: false });
  });

  it('cross-checks the IID on GitLab, where the state is only reachable by branch', async () => {
    resolveForgeForRepo.mockResolvedValue({ cli: 'glab', env: null });
    findMergeRequestForBranch.mockResolvedValue({ status: 'found', url: 'https://example.com/mr/12', number: 12, detail: 'opened' });

    expect(await probeChangeRequestState('/repo', { number: 12, branch: 'feature' }))
      .toEqual({ prState: 'OPEN', cli: 'glab', readable: true });
    // The delegation reuses the forge it already resolved rather than paying for
    // the `gh auth` probe chain twice to answer one question.
    expect(resolveForgeForRepo).toHaveBeenCalledOnce();
    // A different MR on the same source branch answers about the wrong one.
    expect(await probeChangeRequestState('/repo', { number: 13, branch: 'feature' }))
      .toEqual({ prState: null, cli: 'glab', readable: false });
  });

  it('is unreadable with no forge CLI or no number, without calling either forge', async () => {
    resolveForgeForRepo.mockResolvedValue(null);
    expect(await probeChangeRequestState('/repo', { number: 7653, branch: 'b' }))
      .toEqual({ prState: null, cli: null, readable: false });
    resolveForgeForRepo.mockResolvedValue({ cli: 'gh', env: null });
    expect(await probeChangeRequestState('/repo', { number: null, branch: 'b' }))
      .toEqual({ prState: null, cli: null, readable: false });
    expect(getPullRequestState).not.toHaveBeenCalled();
    expect(findMergeRequestForBranch).not.toHaveBeenCalled();
  });
});

describe('readPullRequest', () => {
  const FIELDS = ['state', 'headRefOid'];

  it('resolves forge options from repoPath, passes --repo, and keys the gh backoff on the repo spec', async () => {
    resolveForgeExecOptions.mockResolvedValue({ cwd: '/repo', env: { GH_TOKEN: 'x' } });
    const execGh = vi.fn().mockResolvedValue('{"state":"OPEN","headRefOid":"abc"}');

    const view = await readPullRequest(7, FIELDS, { repoPath: '/repo', forgeAccount: 'work', repoSpec: 'github.com/o/r', timeoutMs: 10000, execGh });

    expect(view).toEqual({ state: 'OPEN', headRefOid: 'abc' });
    expect(resolveForgeExecOptions).toHaveBeenCalledWith('/repo', { forgeAccount: 'work' });
    expect(execGh).toHaveBeenCalledWith(['pr', 'view', '7', '--repo', 'github.com/o/r', '--json', 'state,headRefOid'], 10000,
      { cwd: '/repo', env: { GH_TOKEN: 'x' }, backoffKey: 'github.com/o/r' });
  });

  it('derives the backoff key from a PR URL and does not add --repo for it', async () => {
    const execGh = vi.fn().mockResolvedValue('{"state":"MERGED"}');
    await readPullRequest('https://github.com/o/r/pull/9', 'state', { cwd: '/w', env: null, execGh });
    expect(resolveForgeExecOptions).not.toHaveBeenCalled();
    expect(execGh).toHaveBeenCalledWith(['pr', 'view', 'https://github.com/o/r/pull/9', '--json', 'state'], undefined,
      { cwd: '/w', env: null, backoffKey: 'github.com/o/r' });
  });

  it('maps gh failure, unparseable output and non-object output to null with a reason, never throwing', async () => {
    const outcome = (execGh) => readPullRequestOutcome(1, 'state', { cwd: '/w', execGh });
    expect(await outcome(vi.fn().mockRejectedValue(new Error('boom')))).toEqual({ view: null, reason: 'boom' });
    expect(await outcome(vi.fn().mockResolvedValue('not json'))).toEqual({ view: null, reason: 'gh returned unparseable output' });
    expect(await outcome(vi.fn().mockResolvedValue('[{"state":"OPEN"}]'))).toEqual({ view: null, reason: 'gh returned unparseable output' });
    expect(await outcome(vi.fn().mockResolvedValue('null'))).toEqual({ view: null, reason: 'gh returned unparseable output' });
  });

  it('lets a forge-credential failure propagate instead of reading as the active gh login', async () => {
    resolveForgeExecOptions.mockRejectedValue(new Error('pinned account unavailable'));
    const execGh = vi.fn();
    await expect(readPullRequest(1, 'state', { repoPath: '/repo', forgeAccount: 'gone', execGh })).rejects.toThrow('pinned account unavailable');
    expect(execGh).not.toHaveBeenCalled();
  });
});

describe('isOpenSameRepoPr', () => {
  const view = { state: 'OPEN', isDraft: false, isCrossRepository: false, headRefName: 'feat', headRefOid: 'a'.repeat(40) };

  it('accepts an open, non-draft, same-repository PR at the expected branch and head', () => {
    expect(isOpenSameRepoPr(view, { branch: 'feat', head: 'a'.repeat(40) })).toBe(true);
    expect(isOpenSameRepoPr(view)).toBe(true);
  });

  it.each([
    ['closed', { state: 'CLOSED' }],
    ['merged', { state: 'MERGED' }],
    ['draft', { isDraft: true }],
    ['draft not fetched', { isDraft: undefined }],
    ['cross-repository', { isCrossRepository: true }],
    ['cross-repository not fetched', { isCrossRepository: undefined }],
    ['branch moved', { headRefName: 'other' }],
    ['head moved', { headRefOid: 'b'.repeat(40) }],
  ])('refuses a %s PR', (_label, patch) => {
    expect(isOpenSameRepoPr({ ...view, ...patch }, { branch: 'feat', head: 'a'.repeat(40) })).toBe(false);
  });

  it('ignores draft only when the caller never fetched it, and refuses a missing view', () => {
    expect(isOpenSameRepoPr({ ...view, isDraft: undefined }, { allowDraft: true })).toBe(true);
    expect(isOpenSameRepoPr(null, {})).toBe(false);
  });
});
