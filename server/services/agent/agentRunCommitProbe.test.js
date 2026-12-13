import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../lib/gitCommitProbe.js', () => ({ committedDuringRun: vi.fn() }));
vi.mock('../forgeAuth.js', () => ({ resolveForgeTokenState: vi.fn() }));
vi.mock('./agentRunIdentity.js', () => ({ readRunCommitterEmail: vi.fn() }));

import { committedDuringRun } from '../../lib/gitCommitProbe.js';
import { resolveForgeTokenState } from '../forgeAuth.js';
import { readRunCommitterEmail } from './agentRunIdentity.js';
import { committedDuringRunAsRun } from './agentRunCommitProbe.js';

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('committedDuringRunAsRun with a recorded spawn identity', () => {
  it('probes with the identity the run was spawned with and never re-derives it', async () => {
    vi.mocked(readRunCommitterEmail).mockResolvedValue('inbox@example.com');
    vi.mocked(committedDuringRun).mockResolvedValue(true);
    expect(await committedDuringRunAsRun('/tmp/ws', 5, { agentId: 'a1', taskMetadata: { githubNotificationAccount: 'acct' } })).toBe(true);
    expect(committedDuringRun).toHaveBeenCalledWith('/tmp/ws', 5, { committerEmail: 'inbox@example.com' });
    expect(resolveForgeTokenState).not.toHaveBeenCalled();
  });

  it('probes by the git identity alone when the spawn set no override', async () => {
    vi.mocked(readRunCommitterEmail).mockResolvedValue(null);
    vi.mocked(committedDuringRun).mockResolvedValue(false);
    expect(await committedDuringRunAsRun('/tmp/ws', 5, { agentId: 'a1' })).toBe(false);
    expect(committedDuringRun).toHaveBeenCalledWith('/tmp/ws', 5);
  });
});

describe('committedDuringRunAsRun for a run with no recorded identity', () => {
  beforeEach(() => vi.mocked(readRunCommitterEmail).mockResolvedValue(undefined));

  it('re-derives a pinned identity from the spawners’ own lookup', async () => {
    vi.mocked(resolveForgeTokenState).mockResolvedValue({ overlay: { GIT_COMMITTER_EMAIL: 'pinned@example.com' }, pinned: true });
    vi.mocked(committedDuringRun).mockResolvedValue(true);
    expect(await committedDuringRunAsRun('/tmp/ws', 5, { agentId: 'a1' })).toBe(true);
    expect(committedDuringRun).toHaveBeenCalledWith('/tmp/ws', 5, { committerEmail: 'pinned@example.com' });
  });

  it('uses the git identity when nothing is pinned', async () => {
    vi.mocked(resolveForgeTokenState).mockResolvedValue({ overlay: {}, pinned: false });
    vi.mocked(committedDuringRun).mockResolvedValue(false);
    expect(await committedDuringRunAsRun('/tmp/ws', 5, { agentId: 'a1' })).toBe(false);
    expect(committedDuringRun).toHaveBeenCalledWith('/tmp/ws', 5);
  });

  it.each([
    ['a pin whose identity lookup produced no committer email', { overlay: { GH_TOKEN: 'x' }, pinned: true }],
    ['a lookup that fails', null],
  ])('is unknown, never zero, for %s', async (_name, state) => {
    if (state) vi.mocked(resolveForgeTokenState).mockResolvedValue(state);
    else vi.mocked(resolveForgeTokenState).mockRejectedValue(new Error('rate limited'));
    expect(await committedDuringRunAsRun('/tmp/ws', 5, { agentId: 'a1' })).toBeNull();
    expect(committedDuringRun).not.toHaveBeenCalled();
  });

  it.each(['githubNotificationAccount', 'githubNotificationResolve', 'githubSecurityFix', 'githubAccount'])(
    'is unknown for an inbox-account task (%s), whose identity rides provider env',
    async (key) => {
      expect(await committedDuringRunAsRun('/tmp/ws', 5, { agentId: 'a1', taskMetadata: { [key]: 'acct' } })).toBeNull();
      expect(resolveForgeTokenState).not.toHaveBeenCalled();
      expect(committedDuringRun).not.toHaveBeenCalled();
    },
  );

  it('is unknown without a workspace', async () => {
    expect(await committedDuringRunAsRun('', 5)).toBeNull();
  });
});
