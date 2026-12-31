import { describe, expect, it, vi } from 'vitest';
import { resolvePrRepairConflict } from './prRepairConflict.js';
import { gitBlobOid } from './prRepairPublication.js';

const sha = char => char.repeat(40);
const head = sha('a'), base = sha('b'), ancestor = sha('c'), candidate = sha('d');
const oldTree = sha('1'), headTree = sha('2'), baseTree = sha('3'), newTree = sha('4');
const repo = 'example/project', fork = 'contributor/project', url = 'https://github.com/example/project/pull/7';
const app = { id: 'project', repoPath: '/fixture', forgeAccount: 'maintainer' };
const pullRequest = { number: 7, url, headSha: head, headBranch: 'change', baseBranch: 'main', isCrossRepository: true,
  maintainerCanModify: true, isDraft: false, mergeable: 'CONFLICTING', forkHead: { remoteUrl: 'https://github.com/contributor/project.git', ownerLogin: 'contributor' } };
const input = { app, result: { forge: 'github', fullName: repo }, pullRequest, expectedHeadSha: head, provider: 'local', model: 'test' };
const filename = 'src/sample.txt';
const oldText = 'original\n';
const headText = 'contributor\n';
const baseText = 'target\n';
const mergedText = 'target\ncontributor\n';
const oid = value => gitBlobOid(Buffer.from(value));
const fileEntry = value => ({ path: filename, mode: '100644', type: 'blob', sha: oid(value) });
const diff = 'diff --git a/src/sample.txt b/src/sample.txt\n--- a/src/sample.txt\n+++ b/src/sample.txt\n@@ -1 +1 @@\n-original\n+contributor\n';

function fixture({ alreadyContained = false, baseMoves = false, invalidTree = false, uncertainPush = false } = {}) {
  const targetText = alreadyContained ? headText : baseText;
  const blobs = new Map([oldText, headText, targetText, mergedText].map(text => [oid(text), text]));
  let currentHead = head, currentBase = base, open = true, identityReads = 0;
  const mutations = [];
  const responses = [];
  const gql = () => {
    identityReads++;
    if (baseMoves && identityReads >= 3) currentBase = sha('e');
    return { data: { viewer: { login: 'maintainer' }, repository: {
      id: 'base-id', nameWithOwner: repo, viewerPermission: 'WRITE',
      defaultBranchRef: { name: 'main', target: { oid: currentBase } },
      pullRequest: { id: 'pr-id', number: 7, url, state: open ? 'OPEN' : 'CLOSED', isDraft: false, isCrossRepository: true,
        maintainerCanModify: true, mergeable: currentHead === head ? 'CONFLICTING' : 'MERGEABLE', headRefName: 'change',
        headRefOid: currentHead, baseRefName: 'main', baseRefOid: base,
        headRepository: { id: 'fork-id', nameWithOwner: fork, defaultBranchRef: { name: 'main' } },
        headRef: { id: 'ref-id', name: 'change', prefix: 'refs/heads/', target: { oid: currentHead }, repository: { id: 'fork-id' } },
      },
    } } };
  };
  const execGh = vi.fn(async (args, _, options) => {
    const json = value => JSON.stringify(value);
    if (args[1] === 'graphql') return json(gql());
    const last = args.includes('--method') ? args[5] : args[3];
    const method = args.includes('--method') ? args[4] : 'GET';
    const data = options.input ? JSON.parse(options.input) : null;
    if (method !== 'GET') mutations.push({ method, endpoint: last, data });
    if (last.endsWith('git/ref/heads/main')) return json({ ref: 'refs/heads/main', object: { sha: currentBase } });
    if (last.endsWith('git/ref/heads/change')) return json({ ref: 'refs/heads/change', object: { sha: currentHead } });
    if (last.includes('/compare/')) return json({ merge_base_commit: { sha: ancestor }, files: [{ filename, status: 'modified', patch: '-original\n+contributor' }] });
    if (last.includes('/git/commits/')) {
      const id = last.split('/').at(-1);
      if (id === candidate) return json({ sha: candidate, tree: { sha: newTree }, parents: [{ sha: head }, { sha: base }] });
      const tree = { [ancestor]: oldTree, [head]: headTree, [base]: baseTree }[id];
      return json({ sha: id, tree: { sha: tree } });
    }
    if (last.includes('/git/trees/')) {
      const id = last.split('/').at(-1).split('?')[0];
      const content = { [oldTree]: oldText, [headTree]: headText, [baseTree]: targetText, [newTree]: invalidTree ? oldText : mergedText }[id];
      return json({ sha: id, truncated: false, tree: [fileEntry(content)] });
    }
    if (last.includes('/git/blobs/')) {
      const id = last.split('/').at(-1);
      const text = blobs.get(id);
      return json({ sha: id, encoding: 'base64', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') });
    }
    if (last.endsWith('git/blobs') && method === 'POST') return json({ sha: oid(Buffer.from(data.content, 'base64').toString()) });
    if (last.endsWith('git/trees') && method === 'POST') return json({ sha: newTree });
    if (last.endsWith('git/commits') && method === 'POST') return json({ sha: candidate });
    if (last.endsWith('pulls/7')) {
      if (method === 'PATCH') open = false;
      return json({ state: open ? 'open' : 'closed', number: 7, head: { sha: currentHead }, base: { ref: 'main' } });
    }
    if (last.endsWith('issues/7/comments') && method === 'POST') return json({ id: 9 });
    throw new Error('Unexpected forge request');
  });
  const screenUntrustedContent = vi.fn().mockResolvedValue({ ok: true, safe: true });
  const pushExactMerge = vi.fn(async () => {
    if (uncertainPush) return { ok: false, unknown: true };
    currentHead = candidate; return { ok: true };
  });
  const deps = {
    github: { execGh }, forgeOptions: { resolveForgeExecOptions: vi.fn().mockResolvedValue({ cwd: '/fixture', env: { GH_TOKEN: 'synthetic' } }) },
    security: { listExternalOpenPullRequests: vi.fn().mockResolvedValue({ ok: true, hostname: 'github.com', repoFullName: repo,
      defaultBranch: 'main', selfLogin: 'maintainer', prs: [{ number: 7, headRefOid: head, url }] }),
    runPrReviewerSecurityScan: vi.fn().mockResolvedValue({ ok: true, passed: true, reviewInputs: [{ headSha: head, number: 7, diff }] }) },
    screen: { screenUntrustedContent },
    providers: { resolvePublicReviewProvider: vi.fn().mockResolvedValue({ ok: true, provider: { id: 'local' } }) },
    transport: { runReviewerCompletion: vi.fn(async () => ({ ok: true, content: JSON.stringify(responses.shift()) })) },
    pushExactMerge,
  };
  return { deps, mutations, responses, screenUntrustedContent, pushExactMerge, run: overrides => resolvePrRepairConflict({ ...input, ...overrides }, deps) };
}

describe('exact-head conflict repair', () => {
  it('creates a two-parent merge only after screening and proves the resulting ref', async () => {
    const f = fixture();
    f.responses.push({ diagnosis: 'preserve both lines', files: [{ path: filename, text: mergedText }] }, { approved: true });
    expect(await f.run()).toMatchObject({ status: 'published', commit: candidate, pullRequestCurrent: true });
    expect(f.mutations.find(item => item.endpoint.endsWith('git/commits')).data.parents).toEqual([head, base]);
    expect(f.pushExactMerge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ head, base, candidate, branch: 'change', headRepo: fork }));
    expect(f.screenUntrustedContent.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
  it('closes only after explicit authorization and exact immutable supersession, with explanation', async () => {
    const f = fixture({ alreadyContained: true });
    expect(await f.run()).toMatchObject({ status: 'held', diagnosis: expect.stringContaining('No closure was authorized') });
    expect(f.mutations).toEqual([]);
    expect(await f.run({ allowSupersededClosure: true })).toMatchObject({ status: 'closed', pullRequestCurrent: true });
    expect(f.mutations.map(item => item.method)).toEqual(['PATCH', 'POST']);
    expect(f.mutations[1].data.body).toContain('already contained');
    expect(f.pushExactMerge).not.toHaveBeenCalled();
  });
  it('withholds model resolutions if independent review rejects them', async () => {
    const f = fixture();
    f.responses.push({ files: [{ path: filename, text: mergedText }] }, { approved: false });
    expect(await f.run()).toMatchObject({ status: 'held' });
    expect(f.mutations).toEqual([]);
  });
  it('does not auto-close if a model claims that target-only content supersedes contributor content', async () => {
    const f = fixture();
    f.responses.push({ files: [{ path: filename, text: baseText }] }, { approved: true });
    expect(await f.run({ allowSupersededClosure: true })).toMatchObject({ status: 'held', diagnosis: expect.stringContaining('supersession could not be proved') });
    expect(f.mutations).toEqual([]);
  });
  it('refuses changed base before creating objects or closing', async () => {
    const f = fixture({ alreadyContained: true, baseMoves: true });
    expect(await f.run({ allowSupersededClosure: true })).toMatchObject({ status: 'held' });
    expect(f.mutations).toEqual([]);
  });
  it('refuses a mismatching final tree before creating a commit or pushing', async () => {
    const f = fixture({ invalidTree: true });
    f.responses.push({ files: [{ path: filename, text: mergedText }] }, { approved: true });
    expect(await f.run()).toMatchObject({ status: 'held', diagnosis: expect.stringContaining('differs') });
    expect(f.mutations.some(item => item.endpoint.endsWith('git/commits'))).toBe(false);
    expect(f.pushExactMerge).not.toHaveBeenCalled();
  });
  it('does not retry an ambiguous push', async () => {
    const f = fixture({ uncertainPush: true });
    f.responses.push({ files: [{ path: filename, text: mergedText }] }, { approved: true });
    expect(await f.run()).toMatchObject({ status: 'held', outcomeUnknown: true });
    expect(f.pushExactMerge).toHaveBeenCalledTimes(1);
  });
  it('refuses unscreened evidence before model or writes', async () => {
    const f = fixture();
    f.screenUntrustedContent.mockResolvedValue({ ok: false });
    expect(await f.run()).toMatchObject({ status: 'held' });
    expect(f.mutations).toEqual([]);
    expect(f.deps.transport.runReviewerCompletion).not.toHaveBeenCalled();
  });
});

it('a commit-only bare fetch proves ancestry; an exact lease fast-forwards once and rejects a moved branch', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(), 'portos-conflict-cas-test-'));
  const forge = join(dir, 'forge.git'), local = join(dir, 'local.git');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_NO_LAZY_FETCH: '1',
    GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (cwd, args, input) => execFileSync('git', args, { cwd, env, input, encoding: 'utf8', timeout: 15_000, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  try {
    git(dir, ['init', '--bare', '--template=', forge]);
    git(forge, ['config', 'uploadpack.allowFilter', 'true']);
    git(forge, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    git(forge, ['config', 'receive.denyNonFastForwards', 'true']);
    const tree = git(forge, ['mktree'], '');
    const initial = git(forge, ['commit-tree', tree], 'initial');
    const expected = git(forge, ['commit-tree', tree, '-p', initial], 'contributor');
    const target = git(forge, ['commit-tree', tree, '-p', initial], 'target');
    const merge = git(forge, ['commit-tree', tree, '-p', expected, '-p', target], 'merge');
    const competing = git(forge, ['commit-tree', tree, '-p', expected], 'concurrent edit');
    const ref = 'refs/heads/change';
    git(forge, ['update-ref', ref, expected]);
    git(forge, ['update-ref', 'refs/heads/main', target]);
    git(dir, ['init', '--bare', '--template=', local]);
    const remote = pathToFileURL(forge).href;
    git(local, ['fetch', '--no-tags', '--no-recurse-submodules', '--depth=2', '--filter=tree:0', '--', remote, merge]);
    expect(git(local, ['rev-list', '--parents', '-n', '1', merge]).split(' ')).toEqual([merge, expected, target]);
    expect(() => git(local, ['merge-base', '--is-ancestor', expected, merge])).not.toThrow();
    const push = () => git(local, ['-c', 'push.negotiate=true', 'push', '--porcelain', '--no-verify', '--no-follow-tags',
      `--force-with-lease=${ref}:${expected}`, '--', remote, `${merge}:${ref}`]);
    // Simulate race after inspection: receive-pack must preserve that edit.
    git(forge, ['update-ref', ref, competing, expected]);
    expect(push).toThrow();
    expect(git(forge, ['rev-parse', ref])).toBe(competing);
    // Reset ONLY this synthetic fixture to exercise valid CAS on exact head.
    git(forge, ['update-ref', ref, expected, competing]);
    expect(() => push()).not.toThrow();
    expect(git(forge, ['rev-parse', ref])).toBe(merge);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
