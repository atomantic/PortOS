import { describe, expect, it, vi } from 'vitest';
import { isNativeClaimCoordinator, loadNativeClaimLane, nativeClaimLimit, nativeClaimClassificationHoldReason } from './cosNativeClaimAdmission.js';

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

});
