import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readClosedClaimReplacement } from './forgeShipment.js';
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
});
