import { describe, expect, it, vi } from 'vitest';
import {
  grokRuleReview, publishGrokLittleSnitchReview, snapshotManagedGrokForLittleSnitch, verifyGrokHost,
} from './grokLittleSnitchReview.js';
import { adaptStoredReviewItem } from './reviewActionAdapters.js';

const previous = 'agent-host-2.0.9-macos-aarch64';
const current = 'agent-host-2.0.13-macos-aarch64';

describe('Little Snitch review after managed Grok update', () => {
  it('uses a strict Apple requirement pinned to the exact xAI agent host', async () => {
    const signer = vi.fn().mockResolvedValueOnce({ stderr: `Identifier=${current}\nTeamIdentifier=5Y6N3AJ54S\n` })
      .mockResolvedValueOnce({});
    await expect(verifyGrokHost('/test/grok', signer)).resolves.toBe(current);
    expect(signer).toHaveBeenLastCalledWith('/usr/bin/codesign', ['--verify', '--strict',
      `-R=anchor apple generic and identifier "${current}" and certificate leaf[subject.OU] = "5Y6N3AJ54S"`,
      '/test/grok'], expect.objectContaining({ timeout: 2000 }));
  });

  it('rejects a different helper and a signature which only claims the expected ID', async () => {
    const helper = vi.fn().mockResolvedValue({ stderr: 'Identifier=xai-grok-pager\n' });
    await expect(verifyGrokHost('/test/pager', helper)).resolves.toBeNull();
    expect(helper).toHaveBeenCalledTimes(1);
    const impostor = vi.fn().mockResolvedValueOnce({ stderr: `Identifier=${current}\n` })
      .mockRejectedValueOnce(new Error('requirement not satisfied'));
    await expect(verifyGrokHost('/test/impostor', impostor)).resolves.toBeNull();
  });

  it('does not probe an unconfigured, unsupported, or Little Snitch-free machine', async () => {
    const pathFor = vi.fn();
    await expect(snapshotManagedGrokForLittleSnitch({ enabled: false, platform: 'darwin', pathFor })).resolves.toBeNull();
    await expect(snapshotManagedGrokForLittleSnitch({ enabled: true, platform: 'linux', pathFor })).resolves.toBeNull();
    await expect(snapshotManagedGrokForLittleSnitch({
      enabled: true, platform: 'darwin', appAvailable: async () => false, pathFor,
    })).resolves.toBeNull();
    expect(pathFor).not.toHaveBeenCalled();
  });

  it('creates an acknowledge-only Review Hub card for 2.0.9 → 2.0.13, not a firewall action', async () => {
    const create = vi.fn();
    await expect(publishGrokLittleSnitchReview(previous, current, create)).resolves.toBe(true);
    const item = create.mock.calls[0][0];
    expect(item.metadata).toMatchObject({
      previousCodeId: `5Y6N3AJ54S/${previous}`, currentCodeId: `5Y6N3AJ54S/${current}`,
    });
    expect(item.description).toContain('No firewall rules were changed');
    const review = adaptStoredReviewItem({ ...item, id: 'grok-test', status: 'pending' });
    expect(review.drillTo).toBe('/ai/harnesses/grok');
    expect(review.operations.map(x => x.id)).toEqual(['complete']);
  });

  it.each([[current, current], [current, previous], [null, current],
    [previous, current.replace('aarch64', 'x86_64')]])('does not propose %s → %s', (oldId, nextId) => {
    expect(grokRuleReview(oldId, nextId)).toBeNull();
  });
});
