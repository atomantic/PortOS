import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { gitBlobOid } from './prRepairPublication.js';
import { needsPrRepair, isPrRepairProposalEligible, proposePrRepair } from './prRepairProposal.js';

const head = 'a'.repeat(40);
const row = {
  number: 7, url: 'https://github.com/acme/widget/pull/7', headSha: head, state: 'open',
  headBranch: 'fix', baseBranch: 'main', isCrossRepository: true, maintainerCanModify: true,
  forkHead: { remoteUrl: 'https://github.com/contributor/widget.git', ownerLogin: 'contributor' },
  reviewDecision: 'APPROVED', checks: [{ name: 'CI', status: 'FAILURE' }],
};
const app = { id: 'widget', repoPath: '/fixture', forgeAccount: 'maintainer' };
const result = { forge: 'github', fullName: 'acme/widget' };
const opts = { app, result, pullRequest: row, expectedHeadSha: head, provider: 'safe', model: 'model', effort: 'high' };
function fileEvidence(args, path = 'test/example.js', file = 'old', mode = '100644') {
  const sha = gitBlobOid(Buffer.from(file));
  const root = 'b'.repeat(40);
  const subtree = 'c'.repeat(40);
  const endpoint = args[3] || '';
  if (endpoint.endsWith(`/git/commits/${head}`)) return { sha: head, tree: { sha: root } };
  if (endpoint.endsWith(`/git/trees/${root}`)) return { sha: root, truncated: false, tree: [{ path: 'test', type: 'tree', mode: '040000', sha: subtree }] };
  if (endpoint.endsWith(`/git/trees/${subtree}`)) return { sha: subtree, truncated: false, tree: [{ path: path.split('/').at(-1), type: 'blob', mode, sha }] };
  return { type: 'file', encoding: 'base64', path, sha, size: Buffer.byteLength(file), content: Buffer.from(file).toString('base64') };
}
const fixture = () => {
  const list = vi.fn().mockResolvedValue({ ok: true, hostname: 'github.com', repoFullName: 'acme/widget',
    prs: [{ number: 7, headRefOid: head, url: row.url }] });
  const scan = vi.fn().mockResolvedValue({ ok: true, passed: true, reviewInputs: [{ number: 7, headSha: head, diff: 'sample diff' }] });
  const read = vi.fn().mockResolvedValue(row);
  const screen = vi.fn().mockResolvedValue({ ok: true, safe: true });
  const provider = vi.fn().mockResolvedValue({ ok: true, provider: { id: 'safe' } });
  const completion = vi.fn().mockResolvedValue({ ok: true, content: JSON.stringify({
    diagnosis: 'Expected value mismatch', edits: [{ path: 'test/example.js', before: 'old', after: 'new' }],
    verification: 'Re-run the unit test',
  }) });
  const execGh = vi.fn(async args => {
    if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([{ databaseId: 100, headSha: head, conclusion: 'failure' }]);
    if (args[0] === 'run' && args[1] === 'view') return 'assertion failed';
    if (args[0] === 'api') return JSON.stringify(fileEvidence(args));
    throw new Error('Unexpected forge call');
  });
  const deps = {
    security: { listExternalOpenPullRequests: list, runPrReviewerSecurityScan: scan },
    readers: { readGithubPullRequest: read },
    screen: { screenUntrustedContent: screen },
    providers: { resolvePublicReviewProvider: provider },
    transport: { runReviewerCompletion: completion },
    forgeOptions: { resolveForgeExecOptions: vi.fn().mockResolvedValue({ cwd: '/fixture', env: { TEST: 'pin' } }) },
    github: { execGh },
  };
  return { deps, list, scan, read, screen, provider, completion, execGh };
};

describe('outside repair proposal', () => {
  it('offers approved failing outside requests without granting normal resolution', () => {
    expect(needsPrRepair(row)).toBe(true);
    expect(isPrRepairProposalEligible(result, row, { reviewEligible: true, resolveEligible: false })).toBe(true);
    expect(isPrRepairProposalEligible(result, row, { reviewEligible: true, resolveEligible: true })).toBe(false);
    expect(isPrRepairProposalEligible(result, { ...row, checks: [{ status: 'SUCCESS' }] }, { reviewEligible: true, resolveEligible: false })).toBe(false);
  });
  it('collects exact-head failing logs, screens evidence, isolates model, and verifies literal edits without writing', async () => {
    const f = fixture();
    expect(await proposePrRepair(opts, f.deps)).toMatchObject({ headSha: head, canEdit: true,
      edits: [{ path: 'test/example.js', before: 'old', after: 'new' }], rejected: [] });
    expect(f.screen.mock.calls[0][0].content).toContain('assertion failed');
    expect(f.completion).toHaveBeenCalledWith(expect.objectContaining({
      backend: 'provider:safe', isolateFromCheckout: true, allowUnconfined: false, model: 'model', effort: 'high',
    }));
    expect(f.execGh.mock.calls.some(([args]) => JSON.stringify(args) === JSON.stringify(['api', '--hostname', 'github.com', `repos/contributor/widget/contents/test/example.js?ref=${head}`]))).toBe(true);
    expect(f.read).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['test/example.js', 'old', 'old', 'new', 'new'],
    ['test/example.js', 'a\nold\nb\n', 'old', 'new\nextra', 'a\nnew\nextra\nb\n'],
    ['test/example.js', 'old\n', 'old\n', '', ''],
    ['test/file name.js', 'a\r\nold\r\nb\r\n', 'old', 'new', 'a\r\nnew\r\nb\r\n'],
  ])('emits a git-applicable patch for %s using only the verified file', async (path, file, before, after, expected) => {
    const f = fixture();
    f.execGh.mockImplementation(async args => {
      if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([{ databaseId: 100, headSha: head, conclusion: 'failure' }]);
      if (args[0] === 'run' && args[1] === 'view') return 'assertion failed';
      return JSON.stringify(fileEvidence(args, path, file));
    });
    f.completion.mockResolvedValue({ ok: true, content: JSON.stringify({
      diagnosis: 'Synthetic fixture', edits: [{ path, before, after }], verification: 'Re-run CI',
    }) });
    const report = await proposePrRepair(opts, f.deps);
    const dir = await mkdtemp(join(tmpdir(), 'portos-repair-fixture-'));
    try {
      await mkdir(join(dir, 'test'));
      await writeFile(join(dir, path), file);
      execFileSync('git', ['apply', '--check', '-'], { cwd: dir, input: report.patch });
      execFileSync('git', ['apply', '-'], { cwd: dir, input: report.patch });
      expect(await readFile(join(dir, path), 'utf8')).toBe(expected);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses when screening fails before provider execution', async () => {
    const f = fixture();
    f.screen.mockResolvedValue({ ok: false });
    await expect(proposePrRepair(opts, f.deps)).rejects.toMatchObject({ code: 'PR_REPAIR_SCREENING_WITHHELD' });
    expect(f.completion).not.toHaveBeenCalled();
  });
  it('withholds a valid-looking model patch when its own security scan fails, before exposing edits or minting a publication token', async () => {
    const f = fixture();
    f.screen.mockResolvedValueOnce({ ok: true, safe: true }).mockResolvedValueOnce({ ok: false, safe: false });
    await expect(proposePrRepair(opts, f.deps)).rejects.toMatchObject({ code: 'PR_REPAIR_SCREENING_WITHHELD' });
    expect(f.screen.mock.calls[1][0].content).toContain('+new');
    expect(f.execGh.mock.calls.some(([args]) => args[1] === 'graphql')).toBe(false);
  });

  it('withholds hidden characters in generated edits before calling the second model screen', async () => {
    const f = fixture();
    f.completion.mockResolvedValue({ ok: true, content: JSON.stringify({
      diagnosis: 'Unsafe replacement', edits: [{ path: 'test/example.js', before: 'old', after: 'new' + String.fromCharCode(0x202E) }],
      verification: 'Inspect CI',
    }) });
    await expect(proposePrRepair(opts, f.deps)).rejects.toMatchObject({ code: 'PR_REPAIR_SCREENING_WITHHELD' });
    expect(f.screen).toHaveBeenCalledTimes(1);
    expect(f.execGh.mock.calls.some(([args]) => args[1] === 'graphql')).toBe(false);
  });

  it('does not return a proposal if the head advances during analysis', async () => {
    const f = fixture();
    f.read.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, headSha: 'b'.repeat(40) });
    await expect(proposePrRepair(opts, f.deps)).rejects.toMatchObject({ code: 'PULL_REQUEST_HEAD_CHANGED' });
  });
  it('withholds unverifiable or unsafe file replacements', async () => {
    const f = fixture();
    f.completion.mockResolvedValue({ ok: true, content: JSON.stringify({
      diagnosis: 'Uncertain', edits: [{ path: '../escape', before: 'old', after: 'new' }, { path: 'test/example.js', before: 'wrong', after: 'new' }], verification: 'Inspect CI',
    }) });
    expect(await proposePrRepair(opts, f.deps)).toMatchObject({ edits: [], rejected: ['../escape', 'test/example.js'] });
    expect(f.execGh.mock.calls.filter(([args]) => args[0] === 'api' && args[3]?.includes('/contents/'))).toHaveLength(1);
  });
  it.each(['120000', '160000'])('does not read a dereferenced symlink or gitlink as a patchable file (%s)', async mode => {
    const f = fixture();
    f.execGh.mockImplementation(async args => {
      if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([{ databaseId: 100, headSha: head, conclusion: 'failure' }]);
      if (args[0] === 'run' && args[1] === 'view') return 'assertion failed';
      return JSON.stringify(fileEvidence(args, 'test/example.js', 'old', mode));
    });
    expect(await proposePrRepair(opts, f.deps)).toMatchObject({ edits: [], patch: '' });
    expect(f.execGh.mock.calls.some(([args]) => args[3]?.includes('/contents/'))).toBe(false);
  });

  it('withholds a proposal when the same-head CI blockers disappear during analysis', async () => {
    const f = fixture();
    f.read.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, checks: [{ status: 'SUCCESS' }] });
    await expect(proposePrRepair(opts, f.deps)).rejects.toMatchObject({ code: 'PR_REPAIR_EVIDENCE_CHANGED' });
  });

  it('never sends logs from another commit or enters a provider fallback', async () => {
    const f = fixture();
    f.execGh.mockResolvedValue(JSON.stringify([{ databaseId: 100, headSha: 'b'.repeat(40), conclusion: 'failure' }]));
    await expect(proposePrRepair(opts, f.deps)).rejects.toMatchObject({ code: 'PR_REPAIR_UNAVAILABLE' });
    expect(f.completion).not.toHaveBeenCalled();
  });

  it('overlaps pre-model evidence collection and post-model freshness checks when feedback is included', async () => {
    const f = fixture();
    const reviews = [{ user: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', commit_id: head, body: 'Update logic' }];
    const threads = { data: { repository: { nameWithOwner: 'acme/widget', pullRequest: { number: 7, headRefOid: head, reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } };
    let preStageActive = 0;
    let maxPreStageActive = 0;
    let postStageActive = 0;
    let maxPostStageActive = 0;
    let readCalls = 0;
    let feedbackPhase = 0;
    f.read.mockImplementation(async () => {
      readCalls++;
      if (readCalls === 2) {
        postStageActive++;
        maxPostStageActive = Math.max(maxPostStageActive, postStageActive);
        await Promise.resolve();
        await Promise.resolve();
        postStageActive--;
      }
      return { ...row, reviewDecision: 'CHANGES_REQUESTED' };
    });
    f.execGh.mockImplementation(async args => {
      const endpoint = args[3] || '';
      if (args[0] === 'run' && args[1] === 'list') {
        preStageActive++;
        maxPreStageActive = Math.max(maxPreStageActive, preStageActive);
        await Promise.resolve();
        await Promise.resolve();
        preStageActive--;
        return JSON.stringify([{ databaseId: 100, headSha: head, conclusion: 'failure' }]);
      }
      if (args[0] === 'run' && args[1] === 'view') return 'assertion failed';
      if (endpoint.includes('/reviews?per_page=100')) {
        feedbackPhase++;
        if (feedbackPhase === 1) {
          preStageActive++;
          maxPreStageActive = Math.max(maxPreStageActive, preStageActive);
          await Promise.resolve();
          await Promise.resolve();
          preStageActive--;
        } else {
          postStageActive++;
          maxPostStageActive = Math.max(maxPostStageActive, postStageActive);
          await Promise.resolve();
          await Promise.resolve();
          postStageActive--;
        }
        return JSON.stringify(reviews);
      }
      if (args[1] === 'graphql') return JSON.stringify(threads);
      return JSON.stringify(fileEvidence(args));
    });
    const report = await proposePrRepair({ ...opts, pullRequest: { ...row, reviewDecision: 'CHANGES_REQUESTED' } }, f.deps);
    expect(report.edits).toHaveLength(1);
    expect(maxPreStageActive).toBeGreaterThanOrEqual(2);
    expect(maxPostStageActive).toBeGreaterThanOrEqual(2);
  });

  it('verifies valid unique edits concurrently with concurrency 4 in deterministic input order and skips fetching invalid or duplicate paths', async () => {
    const f = fixture();
    const names = Array.from({ length: 6 }, (_, i) => `f${i + 1}.js`);
    const root = 'b'.repeat(40);
    const subtree = 'c'.repeat(40);
    const blobs = new Map(names.map(name => {
      const content = `old-${name}\n`;
      return [name, { content, sha: gitBlobOid(Buffer.from(content)) }];
    }));
    let contentInFlight = 0;
    let maxContentInFlight = 0;
    f.execGh.mockImplementation(async args => {
      if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([{ databaseId: 100, headSha: head, conclusion: 'failure' }]);
      if (args[0] === 'run' && args[1] === 'view') return 'assertion failed';
      const endpoint = args[3] || '';
      if (endpoint.endsWith(`/git/commits/${head}`)) return JSON.stringify({ sha: head, tree: { sha: root } });
      if (endpoint.endsWith(`/git/trees/${root}`)) return JSON.stringify({ sha: root, truncated: false, tree: [{ path: 'test', type: 'tree', mode: '040000', sha: subtree }] });
      if (endpoint.endsWith(`/git/trees/${subtree}`)) {
        return JSON.stringify({ sha: subtree, truncated: false, tree: names.map(name => ({ path: name, type: 'blob', mode: '100644', sha: blobs.get(name).sha })) });
      }
      if (endpoint.includes('/contents/test/')) {
        contentInFlight++;
        maxContentInFlight = Math.max(maxContentInFlight, contentInFlight);
        await Promise.resolve();
        await Promise.resolve();
        contentInFlight--;
        const name = endpoint.split('/contents/test/')[1].split('?')[0];
        const blob = blobs.get(name);
        return JSON.stringify({ type: 'file', encoding: 'base64', path: `test/${name}`, sha: blob.sha, size: Buffer.byteLength(blob.content), content: Buffer.from(blob.content).toString('base64') });
      }
      throw new Error(`Unexpected forge call: ${endpoint}`);
    });
    f.completion.mockResolvedValue({ ok: true, content: JSON.stringify({
      diagnosis: 'Multi-file fix',
      edits: names.map(name => ({ path: `test/${name}`, before: `old-${name}`, after: `new-${name}` })),
      verification: 'Re-run unit tests',
    }) });
    const report = await proposePrRepair(opts, f.deps);
    expect(maxContentInFlight).toBe(4);
    expect(report.rejected).toEqual([]);
    expect(report.edits.map(edit => edit.path)).toEqual(names.map(name => `test/${name}`));
    const diffHeaders = report.patch.match(/^diff --git a\/(.+) b\//gm);
    expect(diffHeaders).toEqual(names.map(name => `diff --git a/test/${name} b/`));

    f.execGh.mockClear();
    f.completion.mockResolvedValue({ ok: true, content: JSON.stringify({
      diagnosis: 'Mixed validity',
      edits: [
        { path: '../escape', before: 'old', after: 'new' },
        { path: 'test/f1.js', before: 'old-f1.js', after: 'new-f1.js' },
        { path: 'test/f1.js', before: 'old-f1.js', after: 'dup-f1.js' },
        { path: 'test/f2.js', before: 'missing', after: 'new-f2.js' },
      ],
      verification: 'Inspect CI',
    }) });
    const mixed = await proposePrRepair(opts, f.deps);
    expect(mixed.rejected).toEqual(['../escape', 'test/f1.js', 'test/f2.js']);
    expect(mixed.edits).toEqual([]);
    expect(mixed.patch).toBe('');
    const contentCalls = f.execGh.mock.calls.filter(([args]) => args[3]?.includes('/contents/')).map(([args]) => args[3]);
    expect(contentCalls).toHaveLength(2);
    expect(contentCalls.some(url => url.includes('escape'))).toBe(false);
  });
});
