import { describe, it, expect, vi, beforeEach } from 'vitest';
const deps = vi.hoisted(() => ({ getAppById: vi.fn(), getBranchReconcileOutcome: vi.fn(), archive: vi.fn(), queueWorktreeCreate: vi.fn() }));
vi.mock('./apps.js', () => ({ getAppById: deps.getAppById }));
vi.mock('./branchReconcileOutcome.js', () => ({ getBranchReconcileOutcome: deps.getBranchReconcileOutcome, recordHeldCheckoutRetirement: deps.archive }));
vi.mock('./reconcileOwnership.js', () => ({ readPendingMergeBranches: vi.fn(async () => undefined) }));
vi.mock('./cos/cosClaimOwnership.js', () => ({ withClaimOwnershipLock: async fn => fn(), readClaimOwnershipAgents: async () => [] }));
vi.mock('./worktree/mutationQueue.js', () => ({ queueWorktreeCreate: deps.queueWorktreeCreate }));
vi.mock('../lib/git/runningCheckoutGuard.js', () => ({ runningCheckoutRefusal: () => null }));
import { archiveInventoriedPrunableCheckout } from './prunableCheckoutRecovery.js';

describe('prunable archive operator presence binding', () => {
  const row = { path: '/fixture/broken', head: 'a'.repeat(40), branch: null, locked: false, lockReason: null, reason: 'worktree-prunable' };
  const release = { path: row.path, head: row.head, branch: null, locked: false, lockReason: null };
  beforeEach(() => {
    vi.clearAllMocks();
    deps.getAppById.mockResolvedValue({ id: 'app', repoPath: '/fixture/repo' });
    deps.queueWorktreeCreate.mockResolvedValue({ ok: false, reason: 'synthetic-mutation-boundary' });
  });
  it.each([true, false])('refuses a presence mismatch with the persisted row (%s expected present)', async directoryPresent => {
    deps.getBranchReconcileOutcome.mockResolvedValue({ remaining: [{ ...row, checkoutMissing: directoryPresent }] });
    expect(await archiveInventoriedPrunableCheckout({ appId: 'app', release: { ...release, directoryPresent } })).toMatchObject({ ok: false, reason: 'release-not-in-inventory' });
    expect(deps.queueWorktreeCreate).not.toHaveBeenCalled();
  });
  it.each([true, false])('admits only the matching observed presence (%s expected present)', async directoryPresent => {
    deps.getBranchReconcileOutcome.mockResolvedValue({ remaining: [{ ...row, checkoutMissing: !directoryPresent }] });
    expect(await archiveInventoriedPrunableCheckout({ appId: 'app', release: { ...release, directoryPresent } })).toMatchObject({ ok: false, reason: 'synthetic-mutation-boundary' });
    expect(deps.queueWorktreeCreate).toHaveBeenCalledOnce();
  });
});
