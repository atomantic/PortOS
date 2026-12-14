import { describe, expect, it, vi } from 'vitest';
import { getGettingStarted } from './gettingStarted.js';
import { getRecommendedLocalSetupStatus } from './recommendedLocalSetup.js';

const core = { capabilities: [{ id: 'providers', setupComplete: true }] };
const mac = { platform: 'darwin', arch: 'arm64', appleSilicon: true, totalMemoryGb: 64 };
const windows = { platform: 'win32', totalMemoryGb: 32, cuda: { status: 'available', gpus: [{ name: 'RTX 3090', vramGb: 24 }], maxVramGb: 24 } };
function fixture({ hardware = mac, providers = [], installed = null, probeError = 'ECONNREFUSED', onboarding, update, hint } = {}) {
  const readLocal = vi.fn(() => getRecommendedLocalSetupStatus({
    detectSystemCapabilities: async () => hardware, dedicatedHost: false,
    supportsManagedSplash: async () => hardware === mac,
    getAllProviders: async () => ({ providers }),
    getProviderRuntimeStatuses: async () => Object.fromEntries(['claude', 'pi', 'opencode'].map(id => [id, { id, installed: true }])),
    detectRuntimeInstallation: async () => installed,
    configuredSplashModel: async () => 'inkling2-mini',
    readPreparedSplashModels: async () => [],
    probeOpenAiModels: async () => ({ reachable: false, models: null, error: probeError }),
    runtimeSetupBlockedReason: async () => null, fileExists: async () => false,
    getFleetLlmHostStatus: () => { throw new Error('Unexpected fleet access'); },
  }));
  const observers = Object.fromEntries(['voice-call', 'voice-avatar', 'voice-realtime', 'image-gen', 'video-gen', 'local-embeddings', 'persistent-mind',
    'recovery-plan', 'federation', 'calendar', 'messages', 'mortalloom'].map(id => [id, vi.fn(async () => { throw new Error(`Unexpected ${id} probe`); })]));
  return { observers, readSettings: async () => ({ settings: { onboarding } }), bootCommit: () => 'a'.repeat(40),
    readOptional: async name => name === 'update.json' ? update : hint, readCore: vi.fn(async () => core), readLocal };
}

describe('Getting started discovery', () => {
  it.each([
    ['fresh Mac', {}, 'not_set_up', 'splash'],
    ['partial Mac', { installed: 'managed' }, 'partly_set_up', 'splash'],
    ['stopped, custom matching preset', { installed: 'managed', providers: [{ id: 'example', name: 'Custom', type: 'api', enabled: true, endpoint: 'http://localhost:8001/v1', defaultModel: 'inkling2-mini' }] }, 'configured', 'splash'],
    ['missing listing', { probeError: 'timed out' }, 'check_unavailable', 'splash'],
    ['local Windows without fleet hosting', { hardware: windows }, 'not_set_up', 'llama'],
  ])('%s', async (_label, args, state, kind) => {
    const data = await getGettingStarted({}, fixture(args));
    expect(data.recipes[1].state).toBe(state);
    expect(data.local.runtime.kind).toBe(kind);
  });
  it.each([
    ['fresh', { onboarding: { welcomeRevision: 0 } }, true],
    ['upgrade with no hint', { update: { lastUpdateResult: { success: true } } }, false],
    ['old updater with no marker', {}, false],
    ['same-version build', { hint: { commit: 'a'.repeat(40) } }, false],
    ['stale build hint', { onboarding: { welcomeRevision: 0 }, hint: { commit: 'b'.repeat(40) } }, true],
  ])('reconciles %s', async (_label, args, welcome) => {
    const result = await getGettingStarted({ dashboard: true }, fixture(args));
    expect(result.welcome).toBe(welcome);
    expect(result.recipes.filter(row => row.suggest).map(row => row.id)).toEqual(['local-coding']);
  });
  it('keeps the permanent guide available while update metadata is unreadable', async () => {
    const deps = fixture();
    deps.readOptional = vi.fn(async () => { throw new Error('unreadable'); });
    const guide = await getGettingStarted({}, deps);
    expect(guide.recipes[1].state).toBe('not_set_up');
    expect(deps.readOptional).not.toHaveBeenCalled();
  });
  it('skips all probes on restart, decline and failed update', async () => {
    for (const args of [{ update: { lastUpdateResult: { success: false } } },
      { onboarding: { welcomeRevision: 1, recipes: { provider: { presentedRevision: 1 }, 'local-coding': { decision: 'not_interested' } } } }]) {
      const deps = fixture(args);
      expect(await getGettingStarted({ dashboard: true }, deps)).toEqual({ welcome: false, recipes: [] });
      expect(deps.readLocal).not.toHaveBeenCalled();
      expect(deps.readCore).not.toHaveBeenCalled();
    }
  });
  it('keeps the broader recipes out of dashboard presentation and probes', async () => {
    const deps = fixture({ onboarding: { welcomeRevision: 1, recipes: { provider: { presentedRevision: 1 }, 'local-coding': { presentedRevision: 1 } } } });
    expect(await getGettingStarted({ dashboard: true }, deps)).toEqual({ welcome: false, recipes: [] });
    for (const probe of Object.values(deps.observers)) expect(probe).not.toHaveBeenCalled();
  });
  it('reports a failed observation as check unavailable in the permanent guide', async () => {
    const guide = await getGettingStarted({}, fixture());
    const states = Object.fromEntries(guide.recipes.map(row => [row.id, row.state]));
    expect(states).toMatchObject({ 'voice-call': 'check_unavailable', 'image-gen': 'check_unavailable', brain: 'ready_to_try', post: 'ready_to_try' });
    expect(guide.recipes.filter(row => row.suggest).map(row => row.id)).toEqual(['local-coding']);
  });
});
