import { describe, it, expect, vi } from 'vitest';
import { startPrRepairResolution, advancePrRepairResolution, publicRepairResolution } from './prRepairResolution.js';
import { repairResolutionRequiresCi } from './prRepairResolutionState.js';

const head = 'a'.repeat(40), next = 'b'.repeat(40);
const row = { number: 7, url: 'https://github.com/acme/widget/pull/7', state: 'open', headSha: head, baseBranch: 'main', headBranch: 'fix',
  isCrossRepository: true, forkHead: { ownerLogin: 'outside', remoteUrl: 'https://github.com/outside/widget.git' }, checks: [{ name: 'CI', status: 'FAILURE' }] };
const result = { forge: 'github', fullName: 'acme/widget' };
const fixture = () => {
  const app = { id: 'app', repoPath: '/fixture', forgeAccount: 'maintainer', issueWatcherState: {} };
  const deps = { runImmediately: false, getInstanceId: vi.fn(async () => 'fixture-instance'), getAppById: vi.fn(async () => app),
    persistState: vi.fn(async (id, patch) => { app.issueWatcherState = { ...app.issueWatcherState, ...patch(app.issueWatcherState) }; return app; }),
    resolveForgeExecOptions: vi.fn(async () => ({ cwd: '/fixture', env: {} })), readGithubPullRequest: vi.fn(async () => row),
    proposePrRepair: vi.fn(async () => ({ applyProposal: { id: 'proposal', digest: 'digest' }, rejected: [] })),
    applyPrRepairProposal: vi.fn(async () => ({ applied: true, commit: next, pullRequestCurrent: true })),
    resolveConflict: vi.fn(), queueTargetedPrReview: vi.fn(async () => ({ duplicate: false })),
    readActiveTasks: vi.fn(async () => []), readPendingOnDemandRequests: vi.fn(async () => []),
  };
  const start = () => startPrRepairResolution({ app, result, pullRequest: row, expectedHeadSha: head }, deps);
  const advance = () => advancePrRepairResolution(app.id, row.number, deps);
  const status = () => publicRepairResolution(app, row.number);
  return { app, deps, start, advance, status };
};
describe('durable exact-head repair resolution', () => {
  it('persists an intent, CAS publishes the screened patch, and queues a fresh pinned-head review', async () => {
    const f = fixture();
    const intent = await f.start();
    expect(intent).toMatchObject({ status: 'queued', active: true });
    expect(await f.start()).toMatchObject({ id: intent.id });
    expect(f.deps.applyPrRepairProposal).not.toHaveBeenCalled();
    await f.advance();
    expect(f.status()).toMatchObject({ status: 'review-pending', head: next, attempts: 1 });
    expect(f.deps.proposePrRepair).toHaveBeenCalledWith(expect.objectContaining({ expectedHeadSha: head, fullReviewEvidence: true }));
    expect(f.deps.applyPrRepairProposal).toHaveBeenCalledWith(expect.objectContaining({ expectedHeadSha: head, proposalId: 'proposal' }));
    f.deps.readGithubPullRequest.mockResolvedValue({ ...row, headSha: next, checks: [] });
    await f.advance();
    expect(f.status().status).toBe('awaiting-review');
    expect(f.deps.queueTargetedPrReview).toHaveBeenCalledWith(f.app, 7, expect.objectContaining({ expectedHeadSha: next }));
    expect(repairResolutionRequiresCi(f.app, 7, next)).toBe(true);
    f.deps.readGithubPullRequest.mockResolvedValue({ ...row, headSha: next, state: 'merged' });
    await f.advance();
    expect(f.status()).toMatchObject({ status: 'merged', active: false });
  });
  it('holds an ambiguous publication crash and never replays the write', async () => {
    const f = fixture(); await f.start();
    f.app.issueWatcherState.repairResolutions[0].status = 'publishing';
    await f.advance();
    expect(f.status()).toMatchObject({ status: 'held', active: false });
    expect(f.deps.applyPrRepairProposal).not.toHaveBeenCalled();
    expect(f.deps.readGithubPullRequest).not.toHaveBeenCalled();
  });
  it('holds when the head moves or the fork has no verified writable proposal', async () => {
    const f = fixture(); await f.start();
    f.deps.readGithubPullRequest.mockResolvedValue({ ...row, headSha: next });
    await f.advance(); expect(f.status().status).toBe('held');
    expect(f.deps.proposePrRepair).not.toHaveBeenCalled();
    await f.start(); f.deps.readGithubPullRequest.mockResolvedValue(row);
    f.deps.proposePrRepair.mockResolvedValue({ applyUnavailable: 'No verified writable branch' });
    await f.advance(); expect(f.status()).toMatchObject({ status: 'held', message: 'No verified writable branch' });
    expect(f.deps.applyPrRepairProposal).not.toHaveBeenCalled();
  });
  it('refreshes a CLEAN but behind branch through screened two-parent publication and queues new-head review', async () => {
    const f = fixture(); await f.start();
    f.app.issueWatcherState.repairResolutions[0].refreshBaseSha = 'c'.repeat(40);
    f.deps.readGithubPullRequest.mockResolvedValue({ ...row, mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', checks: [{ name: 'CI', status: 'SUCCESS' }] });
    f.deps.resolveConflict.mockResolvedValue({ status: 'published', commit: next, pullRequestCurrent: true });
    await f.advance();
    expect(f.deps.resolveConflict).toHaveBeenCalledWith(expect.objectContaining({ expectedHeadSha: head, allowSupersededClosure: true }));
    expect(f.deps.proposePrRepair).not.toHaveBeenCalled();
    expect(f.status()).toMatchObject({ status: 'review-pending', head: next });
    expect(f.app.issueWatcherState.repairResolutions[0].refreshBaseSha).toBeNull();
    f.deps.readGithubPullRequest.mockResolvedValue({ ...row, headSha: next, checks: [] });
    await f.advance();
    expect(f.deps.queueTargetedPrReview).toHaveBeenCalledWith(f.app, 7, expect.objectContaining({ expectedHeadSha: next }));
  });
  it('waits on old armed auto-merge receipts instead of discarding them or publishing', async () => {
    const f = fixture();
    f.app.issueWatcherState.approvedPullRequests = [{ number: 7, headSha: head, autoMergeEnabled: true }];
    await f.start(); await f.advance();
    expect(f.status().status).toBe('queued');
    expect(f.app.issueWatcherState.approvedPullRequests).toHaveLength(1);
    expect(f.deps.proposePrRepair).not.toHaveBeenCalled();
    expect(f.deps.applyPrRepairProposal).not.toHaveBeenCalled();
  });
  it('invokes genuine conflict handling instead of pretending a single-parent patch resolves a conflict', async () => {
    const f = fixture(); await f.start();
    f.deps.readGithubPullRequest.mockResolvedValue({ ...row, mergeable: 'CONFLICTING' });
    f.deps.resolveConflict.mockResolvedValue({ status: 'held', diagnosis: 'No safe exact-head merge possible' });
    await f.advance();
    expect(f.deps.resolveConflict).toHaveBeenCalledWith(expect.objectContaining({ expectedHeadSha: head, allowSupersededClosure: true }));
    expect(f.deps.proposePrRepair).not.toHaveBeenCalled();
    expect(f.status()).toMatchObject({ status: 'held', message: 'No safe exact-head merge possible' });
  });
});
