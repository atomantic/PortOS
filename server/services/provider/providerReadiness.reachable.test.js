import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getProviderReadiness, resetProviderReadinessCache } from './providerReadiness.js';

const setupSpies = vi.hoisted(() => ({
  describeConfiguredRuntimeSetup: vi.fn(),
  runtimeSetupBlockedReason: vi.fn(),
}));
vi.mock('../localRuntimeSetup.js', async (importOriginal) => {
  const original = await importOriginal();
  setupSpies.describeConfiguredRuntimeSetup.mockImplementation(original.describeConfiguredRuntimeSetup);
  setupSpies.runtimeSetupBlockedReason.mockImplementation(original.runtimeSetupBlockedReason);
  return {
    ...original,
    describeConfiguredRuntimeSetup: setupSpies.describeConfiguredRuntimeSetup,
    runtimeSetupBlockedReason: setupSpies.runtimeSetupBlockedReason,
  };
});

const llamaProvider = () => ({
  id: 'opencode-llama-tui',
  name: 'OpenCode llama TUI',
  type: 'tui',
  command: 'opencode',
  llamaBacked: true,
  endpoint: 'http://127.0.0.1:5568/v1',
  models: ['dflash'],
  defaultModel: 'dflash',
});

beforeEach(() => {
  resetProviderReadinessCache();
  setupSpies.describeConfiguredRuntimeSetup.mockClear();
  setupSpies.runtimeSetupBlockedReason.mockClear();
});

describe('getProviderReadiness — reachable runtime fast path', () => {
  it('reports ready without consulting the runtime setup module when the runtime answers', async () => {
    const readiness = await getProviderReadiness(llamaProvider(), {
      findCommand: () => '/opt/homebrew/bin/llama-server',
      probe: async () => ({ reachable: true, models: ['dflash'], contextWindows: null, error: null }),
    });
    expect(readiness.ready).toBe(true);
    expect(setupSpies.describeConfiguredRuntimeSetup).not.toHaveBeenCalled();
    expect(setupSpies.runtimeSetupBlockedReason).not.toHaveBeenCalled();
  });

  it('still consults the runtime setup module when the runtime is not answering', async () => {
    await getProviderReadiness(llamaProvider(), {
      findCommand: () => null,
      probe: async () => ({ reachable: false, models: null, error: 'connection refused' }),
    });
    expect(setupSpies.runtimeSetupBlockedReason).toHaveBeenCalled();
    expect(setupSpies.describeConfiguredRuntimeSetup).toHaveBeenCalled();
  });
});
