import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../prReviewerSecurity.js', () => ({ resolvePrReviewerTargetScope: vi.fn() }));

import { resolvePrReviewerTargetScope } from '../prReviewerSecurity.js';
import {
  invalidatePrReviewerTargetScope,
  resetPrReviewerTargetScopeCache,
  resolvePrReviewerTargetScopeCached,
} from './scopeCache.js';

const APP = { id: 'app-1', repoPath: '/repo', forgeAccount: null };
const OK = { ok: true, defaultBranch: 'main' };

describe('resolvePrReviewerTargetScopeCached', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPrReviewerTargetScopeCache();
    resolvePrReviewerTargetScope.mockResolvedValue(OK);
  });

  it('shares one resolve between concurrent reads and between warm reads', async () => {
    const scopes = await Promise.all([1, 2, 3].map(() => resolvePrReviewerTargetScopeCached(APP)));
    await resolvePrReviewerTargetScopeCached(APP);

    expect(scopes).toEqual([OK, OK, OK]);
    expect(resolvePrReviewerTargetScope).toHaveBeenCalledTimes(1);
  });

  it('refresh and invalidate force a new resolve', async () => {
    await resolvePrReviewerTargetScopeCached(APP);
    await resolvePrReviewerTargetScopeCached(APP, { refresh: true });
    invalidatePrReviewerTargetScope(APP.id);
    await resolvePrReviewerTargetScopeCached(APP);

    expect(resolvePrReviewerTargetScope).toHaveBeenCalledTimes(3);
  });

  it('does not remember an unresolved scope', async () => {
    resolvePrReviewerTargetScope.mockResolvedValueOnce({ ok: false, code: 'security-scan-forge-unreachable' });

    expect((await resolvePrReviewerTargetScopeCached(APP)).ok).toBe(false);
    expect(await resolvePrReviewerTargetScopeCached(APP)).toEqual(OK);
    expect(resolvePrReviewerTargetScope).toHaveBeenCalledTimes(2);
  });

  it('re-resolves when the app now uses another repo path or account pin', async () => {
    await resolvePrReviewerTargetScopeCached(APP);
    await resolvePrReviewerTargetScopeCached({ ...APP, repoPath: '/elsewhere' });
    await resolvePrReviewerTargetScopeCached({ ...APP, repoPath: '/elsewhere', forgeAccount: 'work' });

    expect(resolvePrReviewerTargetScope).toHaveBeenCalledTimes(3);
  });

  it('forwards interactive: true to resolvePrReviewerTargetScope when requested', async () => {
    await resolvePrReviewerTargetScopeCached(APP, { interactive: true });

    expect(resolvePrReviewerTargetScope).toHaveBeenCalledWith(APP, { interactive: true });
  });
});
