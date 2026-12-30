import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getMemoryStats: vi.fn(),
  getLoadedOllamaModelsAt: vi.fn(),
  getLoadedLmStudioModelsAt: vi.fn(),
  probeOpenAiModels: vi.fn(),
  preparePersistentMindContext: vi.fn(),
  readPersistentMindMemories: vi.fn(),
  resolvePersistentMindPromptBudget: vi.fn(),
}));

vi.mock('../../lib/memoryStats.js', () => ({ getMemoryStats: mocks.getMemoryStats }));
vi.mock('../../lib/openAiModelsProbe.js', () => ({ probeOpenAiModels: mocks.probeOpenAiModels }));
vi.mock('../ollamaManager.js', () => ({
  getLoadedModelsAt: mocks.getLoadedOllamaModelsAt,
}));
vi.mock('../lmStudioManager.js', () => ({
  getLoadedModelsAt: mocks.getLoadedLmStudioModelsAt,
  modelIdsReferToSameRepo: (left, right) => String(left).split('/').pop().toLowerCase() === String(right).split('/').pop().toLowerCase(),
}));
vi.mock('./persistentMindContext.js', () => ({
  preparePersistentMindContext: mocks.preparePersistentMindContext,
  readPersistentMindMemories: mocks.readPersistentMindMemories,
}));
vi.mock('./persistentMindPromptBudget.js', () => ({
  resolvePersistentMindPromptBudget: mocks.resolvePersistentMindPromptBudget,
}));

import {
  inspectPersistentMindRuntime,
  persistentMindModelMatches,
} from './persistentMindRuntime.js';

import { localRuntimeForProvider } from '../../lib/localProviderRuntime.js';
import { assemblePersistentMindContext } from '../../lib/persistent/persistentMindTrajectory.js';
import { readPersistentMindVisibility } from './persistentMindVisibility.js';

describe('persistent mind runtime telemetry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getMemoryStats.mockResolvedValue({ total: 1000, used: 400, free: 600 });
    mocks.getLoadedOllamaModelsAt.mockResolvedValue({ models: [], error: null });
    mocks.getLoadedLmStudioModelsAt.mockResolvedValue({ models: [], error: null });
    mocks.probeOpenAiModels.mockResolvedValue({ reachable: true, models: [], error: null });
    mocks.readPersistentMindMemories.mockResolvedValue([{ id: 'memory-1' }]);
    mocks.preparePersistentMindContext.mockResolvedValue({ chars: 1200, approximateTokens: 300, summaryState: 'ready' });
    mocks.resolvePersistentMindPromptBudget.mockResolvedValue(null);
  });

  it('only treats the configured local endpoints as directly observable backends', () => {
    expect(localRuntimeForProvider({ id: 'ollama', endpoint: 'http://localhost:11434/v1' })?.kind).toBe('ollama');
    expect(localRuntimeForProvider({ id: 'lmstudio', endpoint: 'http://localhost:1234/v1' })?.kind).toBe('lmstudio');
    expect(localRuntimeForProvider({ command: 'opencode', llamaBacked: true, endpoint: 'http://localhost:5568/v1' })?.kind).toBe('llama');
    expect(localRuntimeForProvider({ id: 'ollama', endpoint: 'http://example.com:11434/v1' })).toBeNull();
    expect(localRuntimeForProvider({ id: 'codex' })).toBeNull();
  });

  it('reconciles Ollama latest tags and LM Studio repository ids', () => {
    expect(persistentMindModelMatches('ollama', 'Qwen3:latest', { id: 'qwen3' })).toBe(true);
    expect(persistentMindModelMatches('lmstudio', 'publisher/example-model', { id: 'other/example-model' })).toBe(true);
    expect(persistentMindModelMatches('ollama', 'qwen3', { id: 'other-model' })).toBe(false);
  });

  it('reports active inference, exact context size, memory usage, and local model residency', async () => {
    mocks.getLoadedOllamaModelsAt.mockResolvedValue({
      models: [{ id: 'QWEN3', sizeVram: 200, expiresAt: '2026-08-27T13:00:00.000Z' }],
      error: null,
    });
    const runtime = await inspectPersistentMindRuntime({
      state: { activeTurn: { id: 'turn-1', startedAt: '2026-08-27T12:00:00.000Z', providerId: 'ollama', model: 'qwen3' } },
      profile: { providerId: 'ollama', model: 'configured-model' },
      prompt: { identity: 'Resident mind', instructions: 'Stay grounded.' },
      provider: { id: 'ollama', endpoint: 'http://localhost:11500/v1' },
    });

    expect(runtime).toMatchObject({
      inference: {
        active: true,
        turnId: 'turn-1',
        providerId: 'ollama',
        model: 'qwen3',
        residency: { status: 'loaded', backend: 'ollama', loaded: true, memoryBytes: 200 },
      },
      context: { chars: 1200, maxChars: 32000, approximateTokens: 300, summaryState: 'ready', memoryCount: 1 },
      system: { memory: { total: 1000, used: 400, free: 600, usagePercent: 40 } },
    });
    expect(mocks.preparePersistentMindContext).toHaveBeenCalledWith({
      identity: 'Resident mind', instructions: 'Stay grounded.', memories: [{ id: 'memory-1' }],
    });
    expect(mocks.getLoadedOllamaModelsAt).toHaveBeenCalledWith('http://localhost:11500/v1');
  });

  it('does not misreport a failed local residency probe as an unloaded model', async () => {
    mocks.getLoadedOllamaModelsAt.mockResolvedValue({ models: [], error: 'Ollama unavailable' });
    const runtime = await inspectPersistentMindRuntime({
      state: { activeTurn: null },
      profile: { providerId: 'ollama', model: 'qwen3' },
      prompt: {},
      provider: { id: 'ollama', endpoint: 'http://localhost:11434/v1' },
    });
    expect(runtime.inference.residency).toMatchObject({ status: 'unknown', loaded: null });
  });

  it('uses an LM Studio provider endpoint for its residency probe', async () => {
    mocks.getLoadedLmStudioModelsAt.mockResolvedValue({
      models: [{ id: 'publisher/example-model' }],
      error: null,
    });
    const runtime = await inspectPersistentMindRuntime({
      state: { activeTurn: null },
      profile: { providerId: 'lmstudio', model: 'publisher/example-model' },
      prompt: {},
      provider: { id: 'lmstudio', endpoint: 'http://localhost:12400/v1' },
    });

    expect(mocks.getLoadedLmStudioModelsAt).toHaveBeenCalledWith('http://localhost:12400/v1', { timeout: 1500 });
    expect(runtime.inference.residency).toMatchObject({ status: 'loaded', backend: 'lmstudio', loaded: true });
  });

  it('reports model residency for other local OpenAI-compatible runtimes', async () => {
    mocks.probeOpenAiModels.mockResolvedValue({ reachable: true, models: ['dflash'], error: null });
    const runtime = await inspectPersistentMindRuntime({
      state: { activeTurn: null },
      profile: { providerId: 'opencode-llama', model: 'dflash' },
      prompt: {},
      provider: {
        id: 'opencode-llama',
        command: 'opencode',
        llamaBacked: true,
        endpoint: 'http://localhost:5568/v1',
      },
    });

    expect(mocks.probeOpenAiModels).toHaveBeenCalledWith('http://localhost:5568/v1', { apiKey: '' });
    expect(runtime.inference.residency).toMatchObject({ status: 'loaded', backend: 'llama', loaded: true });
  });

  it('reuses a pre-assembled context without re-reading memories or rebuilding context', async () => {
    mocks.getLoadedOllamaModelsAt.mockResolvedValue({
      models: [{ id: 'qwen3', sizeVram: 512 }],
      error: null,
    });
    const runtime = await inspectPersistentMindRuntime({
      state: { activeTurn: null },
      profile: { providerId: 'ollama', model: 'qwen3' },
      prompt: { identity: 'Resident mind', instructions: 'Stay grounded.' },
      provider: { id: 'ollama', endpoint: 'http://localhost:11434/v1' },
      context: { chars: 2400, approximateTokens: 600, summaryState: 'current', memoryCount: 4 },
    });

    expect(mocks.readPersistentMindMemories).not.toHaveBeenCalled();
    expect(mocks.preparePersistentMindContext).not.toHaveBeenCalled();
    expect(mocks.resolvePersistentMindPromptBudget).not.toHaveBeenCalled();
    expect(mocks.getMemoryStats).toHaveBeenCalledTimes(1);
    expect(mocks.getLoadedOllamaModelsAt).toHaveBeenCalledTimes(1);
    expect(runtime.context).toEqual({
      chars: 2400,
      maxChars: 32000,
      approximateTokens: 600,
      summaryState: 'current',
      memoryCount: 4,
    });
    expect(runtime.inference.residency).toMatchObject({ status: 'loaded', backend: 'ollama', loaded: true, memoryBytes: 512 });

    const withOverride = await inspectPersistentMindRuntime({
      state: { activeTurn: null },
      profile: { providerId: 'codex', model: 'example-model' },
      context: { chars: 800, maxChars: 16000, approximateTokens: 200, summaryState: 'ready' },
      memoryCount: 7,
    });
    expect(withOverride.context).toEqual({
      chars: 800,
      maxChars: 16000,
      approximateTokens: 200,
      summaryState: 'ready',
      memoryCount: 7,
    });

    const withoutMemoryCount = await inspectPersistentMindRuntime({
      state: { activeTurn: null },
      profile: { providerId: 'codex', model: 'example-model' },
      context: { chars: 800, approximateTokens: 200, summaryState: 'ready' },
    });
    expect(withoutMemoryCount.context.memoryCount).toBeNull();
  });

  it('forwards local provider contextMaxChars to context assembly and reports it as context.maxChars', async () => {
    const provider = { id: 'ollama', endpoint: 'http://localhost:11434/v1', contextWindow: 131_072 };
    mocks.resolvePersistentMindPromptBudget.mockResolvedValue({
      contextWindow: 131_072,
      outputReserveTokens: 8_192,
      maxPromptChars: 442_368,
      contextMaxChars: 110_592,
    });
    const runtime = await inspectPersistentMindRuntime({
      state: { activeTurn: null },
      profile: { providerId: 'ollama', model: 'qwen3' },
      prompt: { identity: 'Resident mind', instructions: 'Stay grounded.' },
      provider,
    });

    expect(mocks.resolvePersistentMindPromptBudget).toHaveBeenCalledWith({ provider, model: 'qwen3' });
    expect(mocks.preparePersistentMindContext).toHaveBeenCalledWith({
      identity: 'Resident mind',
      instructions: 'Stay grounded.',
      memories: [{ id: 'memory-1' }],
      maxChars: 110_592,
    });
    expect(runtime.context.maxChars).toBe(110_592);
  });

  it('reports the budget a real assembled context enforced, without re-resolving the budget', async () => {
    const context = assemblePersistentMindContext({
      identity: 'Resident mind',
      instructions: 'Stay grounded.',
      maxChars: 12_902,
    });
    expect(context.maxChars).toBe(12_902);

    const runtime = await inspectPersistentMindRuntime({
      state: { activeTurn: null },
      profile: { providerId: 'ollama', model: 'qwen3' },
      provider: { id: 'ollama', endpoint: 'http://localhost:11434/v1' },
      context,
    });

    expect(runtime.context.maxChars).toBe(12_902);
    expect(runtime.context.chars).toBe(context.chars);
    expect(mocks.resolvePersistentMindPromptBudget).not.toHaveBeenCalled();
    expect(mocks.preparePersistentMindContext).not.toHaveBeenCalled();
  });

  it('computes visibility pressure against the assembled budget rather than the 32000 default', async () => {
    const context = assemblePersistentMindContext({
      identity: 'Resident mind',
      instructions: 'i'.repeat(11_000),
      maxChars: 12_902,
    });
    // 0.75 of the budget is "elevated"; the same text is "nominal" against 32000.
    expect(context.chars / 12_902).toBeGreaterThanOrEqual(0.75);
    expect(context.chars / 32_000).toBeLessThan(0.75);

    const visibility = await readPersistentMindVisibility({
      root: {},
      state: { activeTurn: null },
      profile: { providerId: 'codex', model: 'example-model' },
      provider: { id: 'codex' },
      context,
      apps: [],
      runtime: undefined,
      now: 0,
    });

    expect(visibility.runtime.context).toMatchObject({ maxChars: 12_902, pressure: 'elevated' });
  });

  it('falls back to the default trajectory maxContextChars when the prompt budget is null or non-positive', async () => {
    const provider = { id: 'codex' };
    mocks.resolvePersistentMindPromptBudget.mockResolvedValueOnce(null);
    const nullBudgetRuntime = await inspectPersistentMindRuntime({
      state: { activeTurn: null },
      profile: { providerId: 'codex', model: 'example-model' },
      prompt: { identity: 'Resident mind', instructions: 'Stay grounded.' },
      provider,
    });

    expect(mocks.preparePersistentMindContext).toHaveBeenLastCalledWith({
      identity: 'Resident mind',
      instructions: 'Stay grounded.',
      memories: [{ id: 'memory-1' }],
    });
    expect(nullBudgetRuntime.context.maxChars).toBe(32_000);

    mocks.resolvePersistentMindPromptBudget.mockResolvedValueOnce({
      contextWindow: 8_192,
      outputReserveTokens: 2_048,
      maxPromptChars: 0,
      contextMaxChars: 0,
    });
    const zeroBudgetRuntime = await inspectPersistentMindRuntime({
      state: { activeTurn: null },
      profile: { providerId: 'codex', model: 'example-model' },
      prompt: { identity: 'Resident mind', instructions: 'Stay grounded.' },
      provider,
    });

    expect(mocks.preparePersistentMindContext).toHaveBeenLastCalledWith({
      identity: 'Resident mind',
      instructions: 'Stay grounded.',
      memories: [{ id: 'memory-1' }],
    });
    expect(zeroBudgetRuntime.context.maxChars).toBe(32_000);
  });

  describe('active-turn freshness', () => {
    // Injected clock: the contract is "measured against the server clock at
    // observedAt", so a real sleep would prove nothing a fake one does not.
    const OBSERVED_AT = '2026-09-01T00:03:00.000Z';
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(OBSERVED_AT));
    });
    afterEach(() => vi.useRealTimers());

    const inspectTurn = (activeTurn) => inspectPersistentMindRuntime({
      state: { activeTurn },
      profile: { providerId: 'codex', model: 'example-model' },
      prompt: {},
      provider: null,
    });

    it('ages the claimed turn against the observation clock rather than a caller clock', async () => {
      const runtime = await inspectTurn({
        id: 'turn-1',
        startedAt: '2026-09-01T00:00:00.000Z',
        heartbeatAt: '2026-09-01T00:02:55.000Z',
        model: 'example-model',
      });

      expect(runtime.observedAt).toBe(OBSERVED_AT);
      expect(runtime.inference.heartbeatAt).toBe('2026-09-01T00:02:55.000Z');
      expect(runtime.inference.elapsedMs).toBe(180_000);
      expect(runtime.inference.heartbeatAgeMs).toBe(5_000);
      expect(runtime.inference.heartbeatStale).toBe(false);
    });

    it('flags a heartbeat past the warning threshold while the watchdog has not fired', async () => {
      const runtime = await inspectTurn({
        id: 'turn-1',
        startedAt: '2026-09-01T00:00:00.000Z',
        heartbeatAt: '2026-09-01T00:00:30.000Z',
        model: 'example-model',
      });

      expect(runtime.inference.heartbeatAgeMs).toBe(150_000);
      expect(runtime.inference.heartbeatStale).toBe(true);
    });

    it('reports no measurement rather than a zero age for an unparseable stamp', async () => {
      const runtime = await inspectTurn({
        id: 'turn-1',
        startedAt: 'not-a-date',
        heartbeatAt: 'not-a-date',
        model: 'example-model',
      });

      expect(runtime.inference.elapsedMs).toBeNull();
      expect(runtime.inference.heartbeatAgeMs).toBeNull();
      expect(runtime.inference.heartbeatStale).toBe(false);
    });

    it('leaves every freshness field empty when no turn is claimed', async () => {
      const runtime = await inspectTurn(null);

      expect(runtime.inference).toMatchObject({
        active: false,
        heartbeatAt: null,
        elapsedMs: null,
        heartbeatAgeMs: null,
        heartbeatStale: false,
      });
    });
  });
});
