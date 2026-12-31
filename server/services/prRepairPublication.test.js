import { describe, expect, it, vi } from 'vitest';
import { applyPrRepairProposal, gitBlobOid, preparePrRepairPublication } from './prRepairPublication.js';

const head = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const root = 'c'.repeat(40);
const subtree = 'd'.repeat(40);
const app = { id: 'widget', repoPath: '/fixture', forgeAccount: 'maintainer' };
const parsed = { host: 'github.com', owner: 'acme', repo: 'widget', number: 7 };
const row = {
  number: 7, headSha: head, headBranch: 'fix', baseBranch: 'main', isCrossRepository: true,
  maintainerCanModify: true, reviewDecision: 'APPROVED', checks: [{ name: 'CI', status: 'FAILURE' }],
};
const path = 'test/example.js';
const patch = 'diff --git a/test/example.js b/test/example.js\n--- a/test/example.js\n+++ b/test/example.js\n@@ -1 +1 @@\n-old\n+new\n';
const files = [{ path, mode: '100644', sourceSha: gitBlobOid(Buffer.from('old\n')), updated: 'new\n' }];
const options = { cwd: app.repoPath, env: { PIN: 'maintainer' } };

function identity(sha = head, overrides = {}) {
  return { viewer: { login: 'maintainer' }, repository: {
    id: 'base-id', nameWithOwner: 'acme/widget', viewerPermission: 'WRITE',
    pullRequest: { id: 'pr-id', number: 7, state: 'OPEN', isDraft: false, isCrossRepository: true,
      maintainerCanModify: true, headRefName: 'fix', headRefOid: sha, baseRefName: 'main',
      headRepository: { id: 'fork-id', nameWithOwner: 'contributor/widget', defaultBranchRef: { name: 'main' } },
      headRef: { id: 'ref-id', name: 'fix', prefix: 'refs/heads/', target: { oid: sha }, repository: { id: 'fork-id' } },
      ...overrides,
    },
  } };
}

function fixture() {
  let current = head;
  const reads = vi.fn(() => identity(current));
  const mutation = vi.fn(input => {
    current = commit;
    return { createCommitOnBranch: {
      clientMutationId: input.clientMutationId,
      commit: { oid: commit, parents: { totalCount: 1, nodes: [{ oid: head }] } },
      ref: { id: 'ref-id', target: { oid: commit }, repository: { id: 'fork-id' } },
    } };
  });
  const execGh = vi.fn(async (args, _timeout, opts) => {
    if (args[1] === 'graphql') {
      const { query, variables } = JSON.parse(opts.input);
      return JSON.stringify({ data: query.startsWith('mutation') ? mutation(variables.input) : reads() });
    }
    const endpoint = args[3];
    const sha = gitBlobOid(Buffer.from(files[0].updated));
    if (endpoint.endsWith(`/git/commits/${commit}`)) return JSON.stringify({ sha: commit, tree: { sha: root } });
    if (endpoint.endsWith(`/git/trees/${root}`)) return JSON.stringify({ sha: root, truncated: false, tree: [{ path: 'test', type: 'tree', mode: '040000', sha: subtree }] });
    if (endpoint.endsWith(`/git/trees/${subtree}`)) return JSON.stringify({ sha: subtree, truncated: false, tree: [{ path: 'example.js', type: 'blob', mode: '100644', sha }] });
    if (endpoint.endsWith(`/commits/${commit}`)) return JSON.stringify({ sha: commit, parents: [{ sha: head }], files: [{ filename: path, status: 'modified', sha }] });
    throw new Error('Unexpected API call');
  });
  const deps = {
    github: { execGh },
    forgeOptions: { resolveForgeExecOptions: vi.fn().mockResolvedValue(options) },
    security: { resolvePrReviewerTargetScope: vi.fn().mockResolvedValue({ ok: true, hostname: 'github.com', repoFullName: 'acme/widget', defaultBranch: 'main', selfLogin: 'maintainer' }) },
    screen: { screenUntrustedContent: vi.fn().mockResolvedValue({ ok: true, safe: true }) },
    readers: { readGithubPullRequest: vi.fn().mockResolvedValue(row) },
  };
  const prepare = async (overrides = {}) => preparePrRepairPublication({
    app, parsed, pullRequest: row, headRepo: 'contributor/widget', viewer: 'maintainer', files, patch, execGh, options, ...overrides,
  });
  const apply = (proposal, overrides = {}) => applyPrRepairProposal({
    app, number: 7, proposalId: proposal.id, digest: proposal.digest, expectedHeadSha: head, ...overrides,
  }, deps);
  return { deps, prepare, apply, mutation, reads, execGh };
}

describe('exact-head repair publication', () => {
  it('pins the fork ref ID/account, screens the complete patch, commits once and verifies exact new files', async () => {
    const f = fixture();
    const { applyProposal } = await f.prepare();
    expect(applyProposal).toMatchObject({ repository: 'contributor/widget', branch: 'fix', headSha: head, paths: [path] });
    expect(f.mutation).not.toHaveBeenCalled();
    expect(await f.apply(applyProposal)).toEqual({ applied: true, commit, pullRequestCurrent: true });
    expect(f.deps.screen.screenUntrustedContent).toHaveBeenCalledWith({ content: patch, source: 'github-pr' });
    expect(f.mutation).toHaveBeenCalledExactlyOnceWith({
      branch: { id: 'ref-id' }, expectedHeadOid: head, clientMutationId: applyProposal.id,
      message: { headline: 'fix: apply reviewed PortOS repair proposal' },
      fileChanges: { additions: [{ path, contents: Buffer.from('new\n').toString('base64') }] },
    });
    await expect(f.apply(applyProposal)).rejects.toMatchObject({ code: 'PR_REPAIR_PROPOSAL_STALE' });
    expect(f.mutation).toHaveBeenCalledTimes(1);
  });
  it('does not accept a mismatched digest, app or head', async () => {
    const f = fixture();
    const { applyProposal } = await f.prepare();
    await expect(f.apply(applyProposal, { digest: 'f'.repeat(64) })).rejects.toMatchObject({ code: 'PR_REPAIR_PROPOSAL_STALE' });
    await expect(f.apply(applyProposal, { app: { ...app, forgeAccount: 'other' } })).rejects.toMatchObject({ code: 'PR_REPAIR_PROPOSAL_STALE' });
    await expect(f.apply(applyProposal, { expectedHeadSha: commit })).rejects.toMatchObject({ code: 'PR_REPAIR_PROPOSAL_STALE' });
    expect(f.mutation).not.toHaveBeenCalled();
  });
  it.each([
    { maintainerCanModify: false }, { headRefOid: commit }, { state: 'CLOSED' },
    { headRepository: { id: 'other-id', nameWithOwner: 'contributor/widget', defaultBranchRef: { name: 'main' } } },
    { headRef: { id: 'other-ref', name: 'fix', prefix: 'refs/heads/', target: { oid: head }, repository: { id: 'fork-id' } } },
  ])('refuses a changed permission, head, request or ref before mutation', async override => {
    const f = fixture();
    const { applyProposal } = await f.prepare();
    f.reads.mockReturnValue(identity(head, override));
    await expect(f.apply(applyProposal)).rejects.toMatchObject({ code: 'PR_REPAIR_PROPOSAL_STALE' });
    expect(f.mutation).not.toHaveBeenCalled();
  });
  it('withholds publication on blocked patch screening and cannot replay the token', async () => {
    const f = fixture();
    const { applyProposal } = await f.prepare();
    f.deps.screen.screenUntrustedContent.mockResolvedValue({ ok: false });
    await expect(f.apply(applyProposal)).rejects.toMatchObject({ code: 'PR_REPAIR_SCREENING_WITHHELD' });
    await expect(f.apply(applyProposal)).rejects.toMatchObject({ code: 'PR_REPAIR_PROPOSAL_STALE' });
    expect(f.mutation).not.toHaveBeenCalled();
  });
  it('does not mutate when CI recovered on the same head', async () => {
    const f = fixture();
    const { applyProposal } = await f.prepare();
    f.deps.readers.readGithubPullRequest.mockResolvedValue({ ...row, checks: [{ status: 'SUCCESS' }] });
    await expect(f.apply(applyProposal)).rejects.toMatchObject({ code: 'PR_REPAIR_PROPOSAL_STALE' });
    expect(f.mutation).not.toHaveBeenCalled();
  });
  it('unknown mutation outcome cannot trigger a retry or a fallback write', async () => {
    const f = fixture();
    const { applyProposal } = await f.prepare();
    f.mutation.mockImplementation(() => { throw new Error('connection closed after submission'); });
    await expect(f.apply(applyProposal)).rejects.toMatchObject({ code: 'PR_REPAIR_APPLY_UNKNOWN' });
    await expect(f.apply(applyProposal)).rejects.toMatchObject({ code: 'PR_REPAIR_PROPOSAL_STALE' });
    expect(f.mutation).toHaveBeenCalledTimes(1);
  });
  it('reports an explicit forge permission refusal without fallback or replay', async () => {
    const f = fixture();
    const { applyProposal } = await f.prepare();
    f.mutation.mockImplementation(() => { throw Object.assign(new Error('forbidden'), { ghStdout: JSON.stringify({
      data: { createCommitOnBranch: null }, errors: [{ type: 'FORBIDDEN', path: ['createCommitOnBranch'] }],
    }) }); });
    await expect(f.apply(applyProposal)).rejects.toMatchObject({ code: 'PR_REPAIR_APPLY_DENIED' });
    await expect(f.apply(applyProposal)).rejects.toMatchObject({ code: 'PR_REPAIR_PROPOSAL_STALE' });
    expect(f.mutation).toHaveBeenCalledTimes(1);
  });

  it.each([
    { path: '.github/workflows/test.yml' }, { path: '.env' }, { mode: '100755' },
  ])('keeps executable or sensitive files copy-only', async override => {
    const f = fixture();
    expect(await f.prepare({ files: [{ ...files[0], ...override }] })).toMatchObject({ applyUnavailable: expect.any(String) });
    expect(f.mutation).not.toHaveBeenCalled();
  });
});
