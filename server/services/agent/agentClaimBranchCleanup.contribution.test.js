import { describe, it, expect, vi } from 'vitest';
import { cleanupPublishedContributionClaim } from './agentClaimBranchCleanup.js';

const head = 'a'.repeat(40), branch = 'claim/issue-42';
const workspacePath = '/synthetic/worktrees/claim-fork-42', sourceWorkspace = '/synthetic/runtime';
const input = { agentId: 'agent-1', sourceWorkspace, workspacePath, branch, head };
const argsFor = ({ dirty = '', holderHead = head } = {}) => ({
  git: vi.fn(async args => ({ stdout: args[0] === 'rev-parse' ? head : args[0] === 'status' ? dirty : '' })),
  readOwners: async () => [],
  lock: async fn => fn(),
  readTrees: async () => [{ path: workspacePath, head: holderHead, branch: 'refs/heads/' + branch }],
});

describe('published upstream claim checkout cleanup', () => {
  it('removes only the clean exact checkout, never branch, merge or remote', async () => {
    const deps = argsFor();
    expect(await cleanupPublishedContributionClaim(input, deps)).toBe(true);
    expect(deps.git.mock.calls.at(-1)).toEqual([['worktree', 'remove', workspacePath], sourceWorkspace]);
    expect(deps.git.mock.calls).toHaveLength(3);
  });
  it.each([{ dirty: ' M source.js' }, { holderHead: 'b'.repeat(40) }])('retains unverified or dirty claim work', async effect => {
    const deps = argsFor(effect);
    expect(await cleanupPublishedContributionClaim(input, deps)).toBe(false);
    expect(deps.git.mock.calls.some(([a]) => a[0] === 'worktree')).toBe(false);
  });
});
