import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../lib/gitCommitProbe.js', () => ({ committedDuringRun: vi.fn() }));
vi.mock('../forgeAuth.js', () => ({ resolveForgeTokenEnv: vi.fn() }));

import { committedDuringRun } from '../../lib/gitCommitProbe.js';
import { resolveForgeTokenEnv } from '../forgeAuth.js';
import { committedDuringRunAsRun } from './agentRunCommitProbe.js';

beforeEach(() => vi.resetAllMocks());

describe('committedDuringRunAsRun', () => {
  it('probes with the committer identity the spawner overlays for this checkout', async () => {
    vi.mocked(resolveForgeTokenEnv).mockResolvedValue({ GIT_COMMITTER_EMAIL: 'pinned@example.com' });
    vi.mocked(committedDuringRun).mockResolvedValue(true);
    expect(await committedDuringRunAsRun('/tmp/ws', 5)).toBe(true);
    expect(resolveForgeTokenEnv).toHaveBeenCalledWith('/tmp/ws', expect.any(Object));
    expect(committedDuringRun).toHaveBeenCalledWith('/tmp/ws', 5, { committerEmail: 'pinned@example.com' });
  });

  it('falls back to the checkout identity when no identity is pinned', async () => {
    vi.mocked(resolveForgeTokenEnv).mockResolvedValue({});
    vi.mocked(committedDuringRun).mockResolvedValue(false);
    expect(await committedDuringRunAsRun('/tmp/ws', 5)).toBe(false);
    expect(committedDuringRun).toHaveBeenCalledWith('/tmp/ws', 5);
  });

  it('is unknown, never zero, when the pinned identity cannot be resolved', async () => {
    vi.mocked(resolveForgeTokenEnv).mockRejectedValue(new Error('pinned account unavailable'));
    expect(await committedDuringRunAsRun('/tmp/ws', 5)).toBeNull();
    expect(committedDuringRun).not.toHaveBeenCalled();
    expect(await committedDuringRunAsRun('', 5)).toBeNull();
  });
});
