import { beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ value: {} }));
const unexpected = name => vi.fn(() => { throw new Error(`Unexpected ${name}`); });
const backup = vi.hoisted(() => ({
  getState: vi.fn(async () => ({ status: 'ok', lastRun: '2026-11-30T00:00:00.000Z', lastSuccessfulRun: '2026-11-30T00:00:00.000Z' })),
  listSnapshots: vi.fn(() => { throw new Error('Unexpected snapshot history'); }),
  DEFAULT_EXCLUDES: ['/cache', '/tmp'],
}));
const localRuntime = vi.hoisted(() => ({ diagnoseLocalRuntime: vi.fn() }));
const cloud = vi.hoisted(() => ({ resolveCloudProviderConfig: vi.fn((s, mode) => ({ enabled: s.imageGen?.[mode]?.enabled === true })) }));

vi.mock('./settings.js', () => ({ getSettings: async () => settings.value }));
vi.mock('./backup.js', () => backup);
vi.mock('./imageGen/localRuntime.js', () => localRuntime);
vi.mock('./imageGen/cloudProviderConfig.js', () => cloud);
vi.mock('./imageGen/modelCacheStatus.js', () => ({ imageModelCacheStatus: unexpected('weight scan') }));
vi.mock('./mortalLoomStore.js', () => ({ getStatus: unexpected('MortalLoom store read') }));

const { observeImageGen, observeMortalLoom, observeRecovery } = await import('./setupRecipeObservations.js');

describe('setup recipe observations', () => {
  beforeEach(() => { settings.value = {}; vi.clearAllMocks(); });

  it('reads saved hosted image enablement without a local or network probe', async () => {
    settings.value = { imageGen: { mode: 'grok', grok: { enabled: true } } };
    expect(await observeImageGen()).toEqual({ mode: 'grok', external: { configured: true } });
    settings.value = {};
    expect(await observeImageGen()).toEqual({ mode: 'external', external: { configured: false } });
    expect(localRuntime.diagnoseLocalRuntime).not.toHaveBeenCalled();
  });

  it('skips the weight scan until the local runtime is ready', async () => {
    settings.value = { imageGen: { mode: 'local' } };
    localRuntime.diagnoseLocalRuntime.mockResolvedValue({ modelId: 'missing-model', readiness: 'unavailable', reason: 'Install runtime' });
    expect(await observeImageGen()).toMatchObject({ mode: 'local', runtime: { readiness: 'unavailable' }, cache: null });
  });

  it('reads backup state and the recorded external coverage, never snapshot history', async () => {
    settings.value = { backup: { destPath: '/Volumes/Backup', excludePaths: ['/media'] }, onboarding: { recoveryCoverage: { kind: 'time-machine', recordedAt: '2026-12-01T00:00:00.000Z' } } };
    expect(await observeRecovery()).toMatchObject({ scheduled: true, status: 'ok', excludeCount: 3, external: { kind: 'time-machine' } });
    expect(backup.listSnapshots).not.toHaveBeenCalled();
  });

  it('discovers MortalLoom without reading its store', async () => {
    settings.value = { mortalloom: { enabled: false, path: '/nonexistent/example.json' } };
    expect(await observeMortalLoom()).toEqual({ enabled: false, found: false });
  });
});
