import { describe, expect, it, vi } from 'vitest';
import { verifyRetiredBlockedClaim } from './blockedClaimRetirementEvidence.js';
const forge = vi.hoisted(() => ({ pr: vi.fn(), delivery: vi.fn() }));
vi.mock('../../lib/gitRemote.js', () => ({ getOriginInfo: async () => ({ host: 'github.com', fullName: 'example/repo', owner: 'example', repo: 'repo', name: 'repo', forge: 'github' }) }));
vi.mock('../github/github.js', () => ({ execGh: forge.pr }));
vi.mock('../forgeExecOptions.js', () => ({ resolveForgeExecOptions: async () => ({ cwd: '/example/repo' }) }));
vi.mock('../mergedPrEvidence.js', () => ({ readMergedPrDelivery: forge.delivery }));


const repo = '/example/repo';
const task = { id: 'task-1', metadata: { deliveryDecisionAgentId: 'agent-last' } };
const app = { id: 'app-1', repoPath: repo };
const issues = [{ number: 123, repo: 'github.com/example/repo' }];
const branch = 'claim/issue-123';
const ended = (id, metadata = {}) => ({ id, taskId: task.id, status: 'completed', startedAt: '2026-01-01T00:00:00Z',
  metadata: { instanceId: 'fixture-local', sourceWorkspace: repo, repoIssueUrl: 'https://github.com/example/repo/issues', ...metadata } });
const old = ended('agent-earlier', { claimBranches: [branch], claimReleasedBranches: ['claim/issue-124'] });
const latest = ended('agent-last');
const empty = () => ({ local: new Set(), worktrees: [{ path: repo, branch: 'refs/heads/main' }] });
function fixture() {
  const history = vi.fn(async () => [old, latest]);
  const owners = vi.fn(async () => [old, latest]);
  const inventory = vi.fn(async () => empty());
  const merged = vi.fn(async () => true);
  const instance = vi.fn(async () => 'fixture-local');
  return { history, owners, inventory, merged, instance, realpath: async path => path };
}

describe('historical claim settlement evidence', () => {
  it('proves a merged, retired historical binding without releasing the former agent', async () => {
    const deps = fixture();
    expect(await verifyRetiredBlockedClaim(task, app, issues, deps)).toBe(true);
    expect(deps.merged).toHaveBeenCalledExactlyOnceWith(repo, branch, Date.parse(old.startedAt), app);
    expect(deps.inventory).toHaveBeenCalledTimes(2);
    expect(deps.owners).toHaveBeenCalledTimes(2);
    expect(old.metadata.claimBranches).toEqual([branch]);
  });

  it.each([
    ['a retained local ref', d => d.inventory.mockResolvedValue({ ...empty(), local: new Set([branch]) })],
    ['an unidentifiable detached checkout', d => d.inventory.mockResolvedValue({ ...empty(), worktrees: [...empty().worktrees, { path: '/example/unknown', detached: true }] })],
    ['a checkout registered on that branch', d => d.inventory.mockResolvedValue({ ...empty(), worktrees: [{ path: '/example/tree', branch: `refs/heads/${branch}` }] })],
    ['an active neighboring claim owner', d => d.owners.mockResolvedValue([old, latest, { ...ended('other', { claimBranches: [branch] }), taskId: 'other-task', status: 'running' }])],
    ['an active source task', d => d.owners.mockResolvedValue([old, { ...latest, status: 'running' }])],
    ['unreadable agent state', d => d.owners.mockResolvedValue(null)],
    ['unreadable repository inventory', d => d.inventory.mockResolvedValue(null)],
    ['unverified merge or still-existing remote ref', d => d.merged.mockResolvedValue(false)],
    ['an ownership change during the forge lookup', d => d.owners.mockResolvedValueOnce([old, latest]).mockResolvedValueOnce([old, { ...latest, status: 'running' }])],
    ['a local ref returning during verification', d => d.inventory.mockResolvedValueOnce(empty()).mockResolvedValueOnce({ ...empty(), local: new Set([branch]) })],
    ['a binding from another repo', d => d.history.mockResolvedValue([{ ...old, metadata: { ...old.metadata, sourceWorkspace: '/other/repo' } }, latest])],
    ['a repointed origin with the same checkout path', d => d.history.mockResolvedValue([ended('agent-earlier', { claimBranches: [branch], repoIssueUrl: 'https://github.com/other/repo/issues' }), latest])],
    ['a legacy receipt without any durable repository identity', d => d.history.mockResolvedValue([ended('agent-earlier', { claimBranches: [branch], repoIssueUrl: undefined }), latest])],
    ['a historical claim owned by another instance', d => d.history.mockResolvedValue([ended('agent-earlier', { claimBranches: [branch], instanceId: 'another-instance' }), latest])],
    ['a nonlocal delivery owner', d => d.instance.mockResolvedValue('another-instance')],
    ['a malformed claim binding', d => d.history.mockResolvedValue([ended('agent-earlier', { claimBranches: ['--bad'] }), latest])],
    ['a missing source agent', d => d.history.mockResolvedValue([old])],
  ])('holds instead of settling with %s', async (_name, change) => {
    const deps = fixture(); change(deps);
    expect(await verifyRetiredBlockedClaim(task, app, issues, deps)).toBe(false);
  });

  it('requires a fresh exact merged PR and no remote branch, not just a closed issue', async () => {
    const deps = fixture(); delete deps.merged;
    const head = 'a'.repeat(40);
    const pr = { state: 'MERGED', url: 'https://github.com/example/repo/pull/15', headRefName: branch, headRefOid: head,
      baseRefName: 'main', isCrossRepository: false, mergedAt: '2026-01-02T00:00:00Z' };
    forge.pr.mockResolvedValue(JSON.stringify([pr]));
    forge.delivery.mockResolvedValue({ scopeProof: 'exact-delivered-head', prHead: head, defaultBranch: 'main', remoteHead: null });
    expect(await verifyRetiredBlockedClaim(task, app, issues, deps)).toBe(true);
    expect(forge.delivery).toHaveBeenLastCalledWith(repo, branch, pr.url, { forgeAccount: undefined, exactDeliveredHead: head });
    forge.delivery.mockResolvedValue({ scopeProof: 'exact-delivered-head', prHead: head, defaultBranch: 'main', remoteHead: head });
    expect(await verifyRetiredBlockedClaim(task, app, issues, deps)).toBe(false);
    forge.pr.mockResolvedValue(JSON.stringify([pr, { ...pr, state: 'OPEN' }]));
    expect(await verifyRetiredBlockedClaim(task, app, issues, deps)).toBe(false);
    forge.pr.mockResolvedValue(JSON.stringify([{ ...pr, mergedAt: '2025-12-01T00:00:00Z' }]));
    expect(await verifyRetiredBlockedClaim(task, app, issues, deps)).toBe(false);
  });

  it('does not claim retirement of a known checkout that was deregistered but still exists', async () => {
    const deps = fixture();
    deps.history.mockResolvedValue([{ ...old, metadata: { ...old.metadata, completedCheckouts: [{ branch, path: '/example/retained' }] } }, latest]);
    deps.absent = vi.fn(async () => false);
    expect(await verifyRetiredBlockedClaim(task, app, issues, deps)).toBe(false);
    expect(deps.absent).toHaveBeenCalledWith('/example/retained');
  });

  it('rejects issue-closure evidence from an origin that changed before retirement verification', async () => {
    expect(await verifyRetiredBlockedClaim(task, app, [{ number: 123, repo: 'github.com/other/repo' }], fixture())).toBe(false);
  });

  it('does not guess at missing continuation pointers or cross-repository contributions', async () => {
    expect(await verifyRetiredBlockedClaim({ ...task, metadata: { ...task.metadata, existingBranch: 'claim/issue-999' } }, app, issues, fixture())).toBe(false);
    expect(await verifyRetiredBlockedClaim(task, { ...app, contributionMode: 'upstream' }, issues, fixture())).toBe(false);
  });
});
