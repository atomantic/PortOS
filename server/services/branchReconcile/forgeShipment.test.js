import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isClosedClaimComparisonCurrent, readClosedClaimReplacement } from './forgeShipment.js';
import { execGh } from '../github/github.js';
import { execGit } from '../../lib/execGit.js';
import { readGithubClaimDisposition } from '../claimDisposition.js';

vi.mock('../github/github.js', () => ({ execGh: vi.fn() }));
vi.mock('../../lib/execGit.js', () => ({ execGit: vi.fn() }));
vi.mock('../claimDisposition.js', () => ({ readGithubClaimDisposition: vi.fn() }));

const origin = { host: 'github.com', fullName: 'example/project', hasOrigin: true, isGithub: true };
const mergeCommit = 'a'.repeat(40);
const baseTip = 'b'.repeat(40);
const ctx = { origin, forgeExec: { cwd: '/repo' }, defaultBranch: 'main' };
const closed = { number: 24, state: 'CLOSED', isCrossRepository: false };
const oldMerged = { number: 18, state: 'MERGED', isCrossRepository: false };
const replacement = { status: 'verified', disposition: 'delivered', changeRequest: 18, defaultBranch: 'main', mergeCommit, defaultCommit: baseTip };
const read = () => readClosedClaimReplacement('/repo', 'claim/issue-9', ctx);

beforeEach(() => {
  vi.resetAllMocks();
  execGh.mockResolvedValue(JSON.stringify([closed, oldMerged]));
  readGithubClaimDisposition.mockResolvedValue(replacement);
  execGit.mockResolvedValue({ exitCode: 0, stdout: baseTip });
});

describe('closed claim replacement', () => {
  it('binds a closed local delivery and the exact merged replacement to the issue and default branch', async () => {
    expect(await read()).toEqual({ issue: 9, closedPrs: [24], mergedPr: 18, mergeCommit, baseTip });
    expect(execGh.mock.calls[0][0]).toContain('claim/issue-9');
    expect(readGithubClaimDisposition).toHaveBeenCalledWith(expect.objectContaining({ number: 9 }));
    expect(execGit.mock.calls[1][0]).toEqual(['merge-base', '--is-ancestor', mergeCommit, baseTip]);
  });

  it.each([[], [oldMerged], [{ ...closed, isCrossRepository: true }], [closed, { state: 'OPEN' }]].map(rows => [rows]))(
    'refuses ambiguous or active PR history: %j', async (rows) => {
      execGh.mockResolvedValue(JSON.stringify(rows));
      expect(await read()).toBeNull();
      expect(readGithubClaimDisposition).not.toHaveBeenCalled();
    },
  );

  it.each([
    { ...replacement, disposition: 'operator-closed' },
    { ...replacement, defaultBranch: 'development' },
    { ...replacement, changeRequest: closed.number },
    { status: 'unverified' },
  ])('does not infer delivery from an issue closed without a verified replacement: %j', async (result) => {
    readGithubClaimDisposition.mockResolvedValue(result);
    expect(await read()).toBeNull();
    expect(execGit).not.toHaveBeenCalled();
  });

  it('fails closed when main has not integrated the replacement or the forge is unreadable', async () => {
    execGit.mockResolvedValueOnce({ exitCode: 0 }).mockResolvedValueOnce({ exitCode: 1 });
    expect(await read()).toBeNull();
    execGh.mockRejectedValueOnce(new Error('offline'));
    expect(await read()).toBeNull();
  });

  it('deduplicates concurrent git fetch calls when multiple claims miss the same default commit', async () => {
    let fetchCalls = 0;
    let fetched = false;
    let releaseFetch;
    const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });

    execGit.mockImplementation(async (args) => {
      if (args[0] === 'cat-file') return { exitCode: fetched ? 0 : 1, stdout: '' };
      if (args[0] === 'fetch') {
        fetchCalls += 1;
        await fetchGate;
        fetched = true;
        return { exitCode: 0, stdout: '' };
      }
      if (args[0] === 'merge-base') return { exitCode: 0, stdout: '' };
      return { exitCode: 0, stdout: baseTip };
    });

    const p1 = readClosedClaimReplacement('/repo', 'claim/issue-9', ctx);
    const p2 = readClosedClaimReplacement('/repo', 'claim/issue-10', ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchCalls).toBe(1);
    releaseFetch();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchCalls).toBe(1);
    expect(r1).toEqual({ issue: 9, closedPrs: [24], mergedPr: 18, mergeCommit, baseTip });
    expect(r2).toEqual({ issue: 10, closedPrs: [24], mergedPr: 18, mergeCommit, baseTip });
  });
});

it.each([0, 1, 128])('compares only local touched paths after a default fast-forward (git exit %i)', async (exitCode) => {
  const prior = 'c'.repeat(40), tip = 'd'.repeat(40), common = 'e'.repeat(40);
  execGit.mockResolvedValueOnce({ exitCode: 0 })
    .mockResolvedValueOnce({ stdout: common })
    .mockResolvedValueOnce({ stdout: 'src/a.js\0src/b.js\0' })
    .mockResolvedValueOnce({ exitCode });
  expect(await isClosedClaimComparisonCurrent('/repo', { tip, dirtyPaths: ['untracked.note', 'src/a.js'] },
    { tip, comparedDefaultTip: prior, replacedBy: [mergeCommit] }, { baseTip, mergeCommit })).toBe(exitCode === 0);
  expect(execGit.mock.calls.at(-1)[0]).toEqual(['--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff',
    prior, baseTip, '--', 'src/a.js', 'src/b.js', 'untracked.note']);
});
