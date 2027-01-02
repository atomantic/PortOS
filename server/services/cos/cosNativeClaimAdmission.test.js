import { describe, expect, it, vi } from 'vitest';
import { MAX_TOTAL_SPAWNS } from '../../lib/cos/cosTaskMetadata.js';
import { canYieldNativeLane, isNativeClaimCoordinator, loadNativeClaimLane, nativeClaimLimit, nativeClaimClassificationHoldReason } from './cosNativeClaimAdmission.js';

describe('native claim lane', () => {
  it('uses canonical native types on a Mac, not project names, and defaults to one coordinator', async () => {
    const getApps = vi.fn(async () => [
      { id: 'ios', type: 'ios-native' }, { id: 'mac', type: 'macos-native' },
      { id: 'multi', type: 'xcode' }, { id: 'web', type: 'node', name: 'Xcode' },
    ]);
    const lane = await loadNativeClaimLane({}, { platform: 'darwin', getApps });
    expect(lane).toEqual({ limit: 1, nativeAppIds: new Set(['ios', 'mac', 'multi']), knownAppIds: new Set(['ios', 'mac', 'multi', 'web']) });
    expect(nativeClaimClassificationHoldReason({ metadata: { app: 'web' } }, lane)).toBeNull();
    expect(nativeClaimClassificationHoldReason({ metadata: { app: 'missing' } }, lane)).toMatch(/not in the registry/);
    expect(nativeClaimClassificationHoldReason({ metadata: {} }, lane)).toBeNull();
    expect(isNativeClaimCoordinator({ metadata: { app: 'ios', analysisType: 'claim-issue' } }, lane.nativeAppIds)).toBe(true);
    expect(isNativeClaimCoordinator({ metadata: { taskApp: 'mac', taskAnalysisType: 'do-release' } }, lane.nativeAppIds)).toBe(true);
    expect(isNativeClaimCoordinator({ metadata: { app: 'web', analysisType: 'claim-issue' } }, lane.nativeAppIds)).toBe(false);
    expect(isNativeClaimCoordinator({ metadata: { app: 'mac', analysisType: 'repo-sync' } }, lane.nativeAppIds)).toBe(false);
    expect(nativeClaimLimit({ resourceGuard: { maxNativeClaimCoordinators: 2 } }, 'darwin')).toBe(2);
  });

  it.each(['linux', 'win32'])('does not read the registry on %s', async platform => {
    const getApps = vi.fn();
    expect(await loadNativeClaimLane({}, { platform, getApps })).toEqual({ limit: Infinity, nativeAppIds: new Set() });
    expect(getApps).not.toHaveBeenCalled();
  });

  it('does not read when Resource Guard is disabled', async () => {
    const getApps = vi.fn();
    expect(await loadNativeClaimLane({ resourceGuard: { enabled: false } }, { platform: 'darwin', getApps })).toEqual({ limit: Infinity, nativeAppIds: new Set() });
    expect(getApps).not.toHaveBeenCalled();
  });
  it('reports an unavailable registry rather than throwing out of the whole scheduler', async () => {
    const getApps = vi.fn(async () => { throw new Error('unavailable'); });
    expect(await loadNativeClaimLane({}, { platform: 'darwin', getApps })).toEqual({ limit: 1, nativeAppIds: new Set(), unavailable: true });
  });

  it.each([
    ['a native claim', { app: 'ios', claimFlow: true }, 'darwin', true],
    ['its last allowed run', { app: 'ios', claimFlow: true, totalSpawnCount: MAX_TOTAL_SPAWNS - 1 }, 'darwin', false],
    ['a claim that leaves its PR as a draft', { app: 'ios', claimFlow: true, prCompletion: 'draft' }, 'darwin', false],
    ['a claim whose wait has expired', { app: 'ios', claimFlow: true, githubCiWait: { expiresAt: '2026-12-02T22:30:00.000Z' } }, 'darwin', false],
    ['a claim whose wait has time left', { app: 'ios', claimFlow: true, githubCiWait: { expiresAt: '2999-01-01T00:00:00.000Z' } }, 'darwin', true],
    ['a web claim', { app: 'web', claimFlow: true }, 'darwin', false],
    ['a native release', { app: 'ios', analysisType: 'do-release' }, 'darwin', false],
    ['a machine without the lane', { app: 'ios', claimFlow: true }, 'linux', false],
  ])('decides if a run can end to wait for GitHub: %s', async (_case, metadata, platform, expected) => {
    const getApps = async () => [{ id: 'ios', type: 'ios-native' }, { id: 'web', type: 'node' }];
    expect(await canYieldNativeLane({ metadata }, {}, { platform, getApps })).toBe(expected);
  });
});
