import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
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
    if (args[0] === 'api') return JSON.stringify({ type: 'file', encoding: 'base64', path: 'test/example.js', size: 3, content: 'b2xk' });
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
    expect(f.execGh.mock.calls.at(-1)[0]).toEqual(['api', '--hostname', 'github.com', `repos/contributor/widget/contents/test/example.js?ref=${head}`]);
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
      return JSON.stringify({ path, type: 'file', encoding: 'base64', size: Buffer.byteLength(file), content: Buffer.from(file).toString('base64') });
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
    expect(f.execGh.mock.calls.filter(([args]) => args[0] === 'api')).toHaveLength(1);
  });
  it('never sends logs from another commit or enters a provider fallback', async () => {
    const f = fixture();
    f.execGh.mockResolvedValue(JSON.stringify([{ databaseId: 100, headSha: 'b'.repeat(40), conclusion: 'failure' }]));
    await expect(proposePrRepair(opts, f.deps)).rejects.toMatchObject({ code: 'PR_REPAIR_UNAVAILABLE' });
    expect(f.completion).not.toHaveBeenCalled();
  });
});
