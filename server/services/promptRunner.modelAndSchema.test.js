import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiProvider,
  autoFixer,
  coerceResponseToSchema,
  ERROR_CATEGORIES,
  isSchemaTypeCategory,
  normalizeResponseSchema,
  pickConfigCorrectedModel,
  providers,
  resolveEffectiveModel,
  resolveProviderAndModel,
  runner,
  runPromptThroughProvider,
  toolkitState,
} from './fixtures/promptRunner.testFixtures.js';

// =============================================================================
// pickConfigCorrectedModel — pure Tier-1 (config/env) model corrector.
// =============================================================================

describe('pickConfigCorrectedModel', () => {
  it('returns null when the provider carries no enumerable models list', () => {
    expect(pickConfigCorrectedModel({ id: 'p', defaultModel: 'x' }, 'x')).toBeNull();
    expect(pickConfigCorrectedModel({ id: 'p', models: null }, 'x')).toBeNull();
  });

  it('picks a different valid generation model, excluding the failed id', () => {
    const p = { id: 'p', models: ['broken-model', 'good-model', 'other-model'] };
    expect(pickConfigCorrectedModel(p, 'broken-model')).toBe('good-model');
  });

  it('skips embedding-only models so a generation call is never corrected onto one', () => {
    const p = { id: 'p', models: ['broken-model', 'nomic-embed-text:latest', 'qwen3.6:35b'] };
    expect(pickConfigCorrectedModel(p, 'broken-model')).toBe('qwen3.6:35b');
  });

  it('prefers the provider\'s configured models over the first listed id', () => {
    const p = { id: 'p', models: ['tiny-model', 'big-model', 'mid-model'], defaultModel: 'big-model', mediumModel: 'mid-model' };
    expect(pickConfigCorrectedModel(p, 'removed-model')).toBe('big-model');
    expect(pickConfigCorrectedModel({ ...p, fallbackModel: 'mid-model' }, 'removed-model')).toBe('mid-model');
  });

  it('skips a configured model that failed, is no longer listed, or is embedding-only', () => {
    const p = {
      id: 'p',
      models: ['tiny-model', 'nomic-embed-text:latest', 'mid-model'],
      fallbackModel: 'nomic-embed-text:latest',
      defaultModel: 'removed-model',
      mediumModel: 'gone-model',
      heavyModel: 'mid-model',
    };
    expect(pickConfigCorrectedModel(p, 'removed-model')).toBe('mid-model');
    expect(pickConfigCorrectedModel({ ...p, heavyModel: '' }, 'removed-model')).toBe('tiny-model');
  });

  it('returns null when the only alternatives are the failed id and/or embedding models', () => {
    expect(pickConfigCorrectedModel({ id: 'p', models: ['broken-model'] }, 'broken-model')).toBeNull();
    expect(pickConfigCorrectedModel({ id: 'p', models: ['broken-model', 'nomic-embed-text'] }, 'broken-model')).toBeNull();
  });
});

// =============================================================================
// Tiered fallback cascade (issue #2342) — a model-not-found failure attempts a
// deterministic Tier-1 config/env correction (retry the SAME provider with a
// valid listed model) BEFORE escalating to a Tier-3 fallback provider, and only
// an unrecovered failure escalates to a Tier-4 investigation task.
// =============================================================================

describe('promptRunner — Tier 1 config/env correction (issue #2342)', () => {
  const fallbackApi = apiProvider({ id: 'fallback-api', name: 'Fallback API', defaultModel: 'fb-model' });

  function mockToolkitWithFallback(fallback = fallbackApi) {
    const isAvailable = vi.fn().mockReturnValue(true);
    const markUnavailable = vi.fn().mockResolvedValue(undefined);
    const markUsageLimit = vi.fn().mockResolvedValue(undefined);
    const getFallbackProvider = vi.fn().mockReturnValue(fallback ? { provider: fallback, source: 'provider' } : null);
    toolkitState.getAIToolkitInstance.mockReturnValue({
      services: { providerStatus: { isAvailable, markUnavailable, markUsageLimit, getFallbackProvider } },
    });
    providers.getAllProviders.mockResolvedValue({ activeProvider: null, providers: fallback ? [fallback] : [] });
    return { isAvailable, markUnavailable, markUsageLimit, getFallbackProvider };
  }

  it('recovers a model-not-found by retrying the SAME provider with a valid listed model (never reaching Tier 3)', async () => {
    const status = mockToolkitWithFallback();
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['primary-model', 'good-model'] });

    runner.executeApiRun.mockImplementation(async ({ model, onData, onComplete }) => {
      if (model === 'primary-model') {
        onComplete({ success: false, error: "model 'primary-model' not found", errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
      } else {
        onData('corrected content');
        onComplete({ success: true });
      }
    });

    const out = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' });

    expect(out.text).toBe('corrected content');
    expect(out.usedFallback).toBe(true);
    expect(out.fixTier).toBe(1);
    expect(out.fixStrategy).toBe('config/env');
    // Recovered on the SAME provider with the corrected model — Tier 3 untouched.
    expect(out.fallbackProvider).toMatchObject({ id: 'primary-api' });
    expect(out.model).toBe('good-model');
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
    // The primary's investigation task was suppressed up front and resolved.
    expect(autoFixer.noteFallbackStarted).toHaveBeenCalledWith({ provider: 'Primary API', model: 'primary-model' });
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({ provider: 'Primary API', model: 'primary-model' });
    expect(autoFixer.noteFallbackFailed).not.toHaveBeenCalled();
  });

  it('declines Tier 1 when no alternative model exists and falls through to the Tier-3 fallback provider', async () => {
    const status = mockToolkitWithFallback();
    // Only the failed model is listed → pickConfigCorrectedModel returns null.
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['primary-model'] });

    runner.executeApiRun.mockImplementation(async ({ provider: p, onData, onComplete }) => {
      if (p.id === 'primary-api') {
        onComplete({ success: false, error: 'model missing', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
      } else {
        onData('fallback content');
        onComplete({ success: true });
      }
    });

    const out = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' });

    expect(out.text).toBe('fallback content');
    expect(out.usedFallback).toBe(true);
    expect(out.fixTier).toBe(3);
    expect(out.fixStrategy).toBe('constrained-agent-retry');
    expect(out.fallbackProvider).toMatchObject({ id: 'fallback-api' });
    // Tier 3 engaged: the fallback was looked up (MODEL_NOT_FOUND stays unbenched).
    expect(status.getFallbackProvider).toHaveBeenCalledWith(
      'primary-api', expect.any(Object), null, null,
      expect.objectContaining({ hasImages: false, requiredContextTokens: expect.any(Number) }),
    );
    expect(status.markUnavailable).not.toHaveBeenCalled();
  });

  it.each([
    { cached: [], listed: ['nomic-embed-text:latest', 'ready-chat'], retry: 'ready-chat' },
    { cached: ['old-chat'], listed: [], retry: null },
    { cached: ['old-chat'], listed: null, retry: 'old-chat' },
  ])('uses the serving Ollama catalog for a pinned digest (cached $cached, listed $listed)', async ({ cached, listed, retry }) => {
    const status = mockToolkitWithFallback();
    const endpoint = 'http://127.0.0.1:11434/v1';
    const provider = apiProvider({ id: 'ollama', name: 'Ollama', endpoint, models: cached });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      listed === null
        ? new Response(null, { status: 503 })
        : Response.json({ data: listed.map(id => ({ id })) })
    );
    runner.executeApiRun.mockImplementation(async ({ model, onData, onComplete }) => {
      if (model === 'removed-chat') {
        onComplete({ success: false, error: "model 'removed-chat' not found", errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
      } else {
        onData('digest response');
        onComplete({ success: true });
      }
    });

    try {
      const result = runPromptThroughProvider({
        provider, model: 'removed-chat', prompt: 'digest prompt', source: 'brain-brain-daily-digest',
        toolFree: true, allowFallback: false, allowModelCorrection: true,
      });
      if (retry) {
        await expect(result).resolves.toMatchObject({ model: retry, fixTier: 1, provider: { id: 'ollama' } });
        expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({ provider: 'Ollama', model: 'removed-chat' });
      } else {
        await expect(result).rejects.toThrow("model 'removed-chat' not found");
        expect(autoFixer.noteFallbackHandled).not.toHaveBeenCalled();
      }
      expect(runner.executeApiRun.mock.calls.map(([run]) => run.model)).toEqual(
        retry ? ['removed-chat', retry] : ['removed-chat'],
      );
      expect(fetch).toHaveBeenCalledExactlyOnceWith(`${endpoint}/models`, expect.objectContaining({ method: 'GET', redirect: 'error' }));
      expect(status.getFallbackProvider).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it('escalates to Tier 3 when the Tier-1 corrected retry ALSO fails, and cancels both queued tasks on recovery', async () => {
    mockToolkitWithFallback();
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['primary-model', 'good-model'] });

    runner.executeApiRun.mockImplementation(async ({ provider: p, model, onData, onComplete }) => {
      if (p.id === 'primary-api') {
        // Both the primary model AND the Tier-1 corrected model fail on this provider.
        onComplete({ success: false, error: `still broken (${model})`, errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
      } else {
        onData('fallback content');
        onComplete({ success: true });
      }
    });

    const out = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' });

    expect(out.text).toBe('fallback content');
    expect(out.fixTier).toBe(3);
    // Both the primary key and the Tier-1 corrected-model key are cancelled so a
    // fully-recovered action leaves ZERO investigation tasks.
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({ provider: 'Primary API', model: 'primary-model' });
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({ provider: 'Primary API', model: 'good-model' });
    expect(autoFixer.noteFallbackFailed).not.toHaveBeenCalled();
  });

  it('escalates once and releases both suppressed keys when the corrected retry fails and no fallback exists', async () => {
    mockToolkitWithFallback(null); // no fallback available
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['primary-model', 'good-model'] });

    runner.executeApiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'model gone', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
    });

    await expect(runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' }))
      .rejects.toThrow(/model gone/);

    // Both the primary AND the pre-suppressed corrected-retry key were
    // suppressed, so nothing incidental would surface the failure — the cascade
    // escalates exactly one investigation task explicitly, then releases both
    // keys so the in-flight set doesn't leak.
    expect(autoFixer.noteFallbackStarted).toHaveBeenCalledWith({ provider: 'Primary API', model: 'primary-model' });
    expect(autoFixer.noteFallbackStarted).toHaveBeenCalledWith({ provider: 'Primary API', model: 'good-model' });
    expect(autoFixer.escalateProviderFailure).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ provider: 'Primary API', model: 'primary-model' }),
    }));
    expect(autoFixer.noteFallbackFailed).toHaveBeenCalledWith({ provider: 'Primary API', model: 'primary-model' });
    expect(autoFixer.noteFallbackFailed).toHaveBeenCalledWith({ provider: 'Primary API', model: 'good-model' });
    expect(autoFixer.noteFallbackHandled).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).toHaveBeenCalledTimes(1);
    expect(autoFixer.noteFallbackFailed).toHaveBeenCalledTimes(2);
    // The replacement must exist before suppression is released; finally must
    // not escalate again after this explicit terminal operation.
    expect(autoFixer.escalateProviderFailure.mock.invocationCallOrder[0])
      .toBeLessThan(autoFixer.noteFallbackFailed.mock.invocationCallOrder[0]);
  });

  it('keeps correction and fallback lookup for unreported failures without opening an investigation', async () => {
    const status = mockToolkitWithFallback(null);
    const primary = apiProvider({ id: 'primary-api', defaultModel: 'primary-model', models: ['primary-model', 'good-model'] });
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'model gone', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
    });

    await expect(runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'probe', reportFailure: false }))
      .rejects.toThrow('model gone');

    expect(runner.executeApiRun.mock.calls.map(([{ model, reportFailure }]) => [model, reportFailure]))
      .toEqual([['primary-model', false], ['good-model', false]]);
    expect(status.getFallbackProvider).toHaveBeenCalled();
    expect(autoFixer.noteFallbackStarted).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
  });

  it('a pinned caller (allowFallback:false) opting into allowModelCorrection recovers a stale model on the SAME provider only', async () => {
    const status = mockToolkitWithFallback();
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['good-model'] });

    runner.executeApiRun.mockImplementation(async ({ model, onData, onComplete }) => {
      if (model === 'stale-model') {
        onComplete({ success: false, error: "model 'stale-model' not found", errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
      } else {
        onData('corrected content');
        onComplete({ success: true });
      }
    });

    const out = await runPromptThroughProvider({
      provider: primary, prompt: 'p', source: 'test', model: 'stale-model',
      toolFree: true, allowFallback: false, allowModelCorrection: true,
    });

    expect(out.text).toBe('corrected content');
    expect(out.fixTier).toBe(1);
    expect(out.model).toBe('good-model');
    expect(out.fallbackProvider).toMatchObject({ id: 'primary-api' });
    // The pin still holds: no fallback provider was ever consulted.
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(runner.executeApiRun).toHaveBeenCalledTimes(2);
    expect(runner.executeApiRun.mock.calls.every(([a]) => a.provider.id === 'primary-api')).toBe(true);
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({ provider: 'Primary API', model: 'stale-model' });
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
  });

  it('a pinned caller whose corrected retry also fails escalates once and never reaches Tier 3', async () => {
    const status = mockToolkitWithFallback();
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['good-model'] });

    runner.executeApiRun.mockImplementation(async ({ model, onComplete }) => {
      onComplete({ success: false, error: `gone (${model})`, errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
    });

    await expect(runPromptThroughProvider({
      provider: primary, prompt: 'p', source: 'test', model: 'stale-model', allowFallback: false, allowModelCorrection: true,
    })).rejects.toThrow(/gone \(stale-model\)/);

    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(runner.executeApiRun).toHaveBeenCalledTimes(2);
    expect(autoFixer.escalateProviderFailure).toHaveBeenCalledTimes(1);
    expect(autoFixer.noteFallbackFailed).toHaveBeenCalledWith({ provider: 'Primary API', model: 'stale-model' });
    expect(autoFixer.noteFallbackFailed).toHaveBeenCalledWith({ provider: 'Primary API', model: 'good-model' });
    expect(autoFixer.noteFallbackHandled).not.toHaveBeenCalled();
  });

  it('a pinned caller WITHOUT allowModelCorrection keeps the model pinned (no Tier-1 retry)', async () => {
    mockToolkitWithFallback();
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['good-model'] });

    runner.executeApiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'model gone', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
    });

    await expect(runPromptThroughProvider({
      provider: primary, prompt: 'p', source: 'test', model: 'stale-model', allowFallback: false,
    })).rejects.toThrow(/model gone/);
    expect(runner.executeApiRun).toHaveBeenCalledTimes(1);
    expect(autoFixer.noteFallbackStarted).not.toHaveBeenCalled();
  });

  it('skips Tier 1 for a CLI provider whose model flag is baked into args (override ignored)', async () => {
    // providerHonorsModelOverride is false when the CLI has a baked --model, so
    // the "corrected" model would silently be the same failed one. Tier 1 must
    // decline and the cascade fall through to the fallback provider instead.
    runner.hasModelFlag.mockReturnValue(true); // args carry a baked model flag
    const status = mockToolkitWithFallback();
    const primary = { id: 'primary-cli', name: 'Primary CLI', type: 'cli', defaultModel: 'baked-model', timeout: 5000, args: ['--model', 'baked-model'], models: ['baked-model', 'good-model'] };

    let primaryCalls = 0;
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      primaryCalls += 1;
      onComplete({ success: false, error: 'model not found', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
    });
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('fallback content');
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' });

    // No same-provider corrected retry (primary ran once), straight to Tier 3.
    expect(primaryCalls).toBe(1);
    expect(out.fixTier).toBe(3);
    expect(status.getFallbackProvider).toHaveBeenCalledWith(
      'primary-cli', expect.any(Object), null, null,
      expect.objectContaining({ hasImages: false, requiredContextTokens: expect.any(Number) }),
    );
  });

  it('does NOT attempt a Tier-1 correction for non-model failure categories', async () => {
    const status = mockToolkitWithFallback();
    // A rate-limit (Tier 3) failure must skip the config/env correction even
    // though the provider lists an alternative model.
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['primary-model', 'good-model'] });

    let primaryCalls = 0;
    runner.executeApiRun.mockImplementation(async ({ provider: p, onData, onComplete }) => {
      if (p.id === 'primary-api') {
        primaryCalls += 1;
        onComplete({ success: false, error: 'rate limited', errorAnalysis: { category: ERROR_CATEGORIES.RATE_LIMIT } });
      } else {
        onData('fallback content');
        onComplete({ success: true });
      }
    });

    const out = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' });

    // The primary provider ran exactly once (no Tier-1 corrected retry) before
    // going straight to the Tier-3 fallback.
    expect(primaryCalls).toBe(1);
    expect(out.fixTier).toBe(3);
    expect(status.getFallbackProvider).toHaveBeenCalledWith(
      'primary-api', expect.any(Object), null, null,
      expect.objectContaining({ hasImages: false, requiredContextTokens: expect.any(Number) }),
    );
  });

  it('escalates explicitly when a Tier-1 pre-execution throw leaves no survivor and no fallback exists', async () => {
    // The corrected retry throws BEFORE execution (createRun rejects), so its
    // onRunFailed never queues a task. With no fallback either, the primary's
    // pre-suppressed backstop task would be swallowed — so the cascade must
    // escalate exactly one investigation task explicitly.
    mockToolkitWithFallback(null); // no fallback
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['primary-model', 'good-model'] });

    runner.createRun
      .mockResolvedValueOnce({ runId: 'run-primary' })       // primary run
      .mockRejectedValueOnce(new Error('provider disabled')); // corrected retry: pre-execution throw
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'model gone', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
    });

    await expect(runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' }))
      .rejects.toThrow(/model gone/);

    expect(autoFixer.escalateProviderFailure).toHaveBeenCalledWith(expect.objectContaining({
      code: 'AI_PROVIDER_EXECUTION_FAILED',
      context: expect.objectContaining({ provider: 'Primary API', model: 'primary-model' }),
    }));
    expect(autoFixer.noteFallbackStarted).toHaveBeenCalledWith({ provider: 'Primary API', model: 'primary-model' });
  });

  it('escalates explicitly when the Tier-3 fallback throws before execution (no fallback task queued)', async () => {
    // A fallback that rejects in createRun (pre-execution) fires no onRunFailed,
    // so no fallback task is queued. With the primary suppressed, that would be
    // zero investigation tasks — the cascade must escalate one explicitly.
    mockToolkitWithFallback();
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model' }); // no models → Tier 1 declines

    runner.createRun
      .mockResolvedValueOnce({ runId: 'run-primary' })        // primary
      .mockRejectedValueOnce(new Error('fallback disabled')); // fallback: pre-execution throw
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'model gone', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
    });

    await expect(runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' }))
      .rejects.toThrow(/fallback disabled/);

    expect(autoFixer.escalateProviderFailure).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ provider: 'Primary API', model: 'primary-model' }),
    }));
  });

  it('keys the Tier-1 corrected-retry task on the run that actually ran when createRun proactively swaps', async () => {
    // The corrected retry's createRun proactively swaps to a different provider,
    // which then fails — its queued task is keyed on the SWAPPED provider/model,
    // so the recovery must cancel THAT key (not the pre-run guess).
    const swapped = apiProvider({ id: 'swapped-api', name: 'Swapped API', defaultModel: 'swapped-model' });
    mockToolkitWithFallback(); // fallback available for the Tier-3 recovery
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['primary-model', 'good-model'] });

    runner.createRun
      .mockResolvedValueOnce({ runId: 'run-primary' })                      // primary
      .mockResolvedValueOnce({ runId: 'run-corrected', provider: swapped }) // corrected retry swaps
      .mockResolvedValue({ runId: 'run-fb' });                             // fallback run
    runner.executeApiRun.mockImplementation(async ({ provider: p, onData, onComplete }) => {
      if (p.id === 'primary-api') {
        onComplete({ success: false, error: 'model gone', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
      } else if (p.id === 'swapped-api') {
        onComplete({ success: false, error: 'swapped also failed', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
      } else {
        onData('fallback content');
        onComplete({ success: true });
      }
    });

    const out = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' });

    expect(out.text).toBe('fallback content');
    expect(out.fixTier).toBe(3);
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({ provider: 'Swapped API', model: 'swapped-model' });
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({ provider: 'Primary API', model: 'primary-model' });
  });

  it('escalates when the fallback lookup itself throws after Tier 1 suppressed the keys', async () => {
    // coalesceFallbackMarkAndPick throwing (e.g. getFallbackProvider blowing up)
    // after Tier 1 cancelled the primary's backstop task would otherwise leave
    // zero investigation tasks — the finally safety-net must escalate one.
    const status = mockToolkitWithFallback();
    status.getFallbackProvider.mockImplementation(() => { throw new Error('provider registry corrupt'); });
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['primary-model', 'good-model'] });

    runner.executeApiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'model gone', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
    });

    await expect(runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' })).rejects.toThrow('provider registry corrupt');

    expect(autoFixer.escalateProviderFailure).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ provider: 'Primary API', model: 'primary-model' }),
    }));
    expect(autoFixer.escalateProviderFailure).toHaveBeenCalledTimes(1);
    expect(autoFixer.noteFallbackFailed.mock.calls).toEqual([
      [{ provider: 'Primary API', model: 'primary-model' }],
      [{ provider: 'Primary API', model: 'good-model' }],
    ]);
    expect(autoFixer.noteFallbackHandled).not.toHaveBeenCalled();
  });

  it('does NOT engage Tier 1 for a category-less failure even when the provider lists alternatives', async () => {
    // Regression: a failure with no errorAnalysis has category === undefined,
    // which must NOT match the model-not-found guard (the `undefined ===
    // ERROR_CATEGORIES.MODEL_NOT_SUPPORTED` footgun). The primary must run once,
    // then go straight to Tier 3 — never a same-provider model swap.
    const status = mockToolkitWithFallback();
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model', models: ['primary-model', 'good-model'] });

    let primaryCalls = 0;
    runner.executeApiRun.mockImplementation(async ({ provider: p, onData, onComplete }) => {
      if (p.id === 'primary-api') {
        primaryCalls += 1;
        onComplete({ success: false, error: 'exited with code 1' }); // no errorAnalysis
      } else {
        onData('fallback content');
        onComplete({ success: true });
      }
    });

    const out = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' });

    expect(primaryCalls).toBe(1);
    expect(out.fixTier).toBe(3);
    expect(status.getFallbackProvider).toHaveBeenCalledWith(
      'primary-api', expect.any(Object), null, null,
      expect.objectContaining({ hasImages: false, requiredContextTokens: expect.any(Number) }),
    );
  });
});

describe('resolveEffectiveModel — embedding-model skip', () => {
  it('skips an embedding-first models list when defaultModel is null (the nomic-embed-text fallback bug)', () => {
    // Mirrors the real Ollama provider: defaultModel null, embedding model
    // listed first. A generation/fallback run must NOT resolve the embedding.
    const ollama = {
      id: 'ollama', type: 'api', defaultModel: null,
      models: ['nomic-embed-text:latest', 'qwen3.6:35b', 'gpt-oss:20b'],
    };
    expect(resolveEffectiveModel(ollama, null)).toBe('qwen3.6:35b');
  });

  it('still honors an explicit defaultModel', () => {
    const p = { id: 'ollama', type: 'api', defaultModel: 'llama3.2:latest', models: ['nomic-embed-text:latest', 'llama3.2:latest'] };
    expect(resolveEffectiveModel(p, null)).toBe('llama3.2:latest');
  });

  it('falls back to models[0] only when every model is an embedding model', () => {
    const p = { id: 'ollama', type: 'api', defaultModel: null, models: ['nomic-embed-text:latest', 'mxbai-embed-large'] };
    expect(resolveEffectiveModel(p, null)).toBe('nomic-embed-text:latest');
  });

  it('skips a stale embedding-only defaultModel (older config the UI never re-edited)', () => {
    // A pre-existing local provider can carry an embedding id in defaultModel;
    // a generation/fallback run must not route to it — fall through to the
    // first generation model in the list.
    const p = { id: 'ollama', type: 'api', defaultModel: 'nomic-embed-text:latest', models: ['nomic-embed-text:latest', 'qwen3.6:35b'] };
    expect(resolveEffectiveModel(p, null)).toBe('qwen3.6:35b');
  });

  it('skips an embedding-only callerModel and falls through to a generation model', () => {
    const p = { id: 'ollama', type: 'api', defaultModel: 'qwen3.6:35b', models: ['nomic-embed-text:latest', 'qwen3.6:35b'] };
    expect(resolveEffectiveModel(p, 'nomic-embed-text:latest')).toBe('qwen3.6:35b');
  });

  it('skips a retired defaultModel missing from an enumerated non-local catalog and falls back to an offered tier or model', () => {
    const agy = {
      id: 'antigravity-cli',
      type: 'cli',
      command: 'agy',
      defaultModel: 'gemini-3.1-pro-high',
      mediumModel: 'gemini-4-neon-medium',
      models: ['antigravity-configured-default', 'gemini-4-neon-medium', 'gemini-4-neon-high'],
    };
    expect(resolveEffectiveModel(agy, null)).toBe('gemini-4-neon-medium');
    expect(resolveEffectiveModel({ ...agy, mediumModel: 'gemini-3.1-pro-low' }, null)).toBe('antigravity-configured-default');
    // A base-id Antigravity default whose suffixed tier is in the catalog stays intact.
    expect(resolveEffectiveModel({ ...agy, defaultModel: 'gemini-4-neon' }, null)).toBe('gemini-4-neon');
    // An explicit caller override is still honored rather than silently substituted.
    expect(resolveEffectiveModel(agy, 'custom-override')).toBe('custom-override');
    // Local daemons pass through because their cached models list can trail what is loaded.
    const local = { id: 'ollama', type: 'api', defaultModel: 'fresh-local:latest', models: ['other:latest'] };
    expect(resolveEffectiveModel(local, null)).toBe('fresh-local:latest');
  });
});

describe('resolveProviderAndModel', () => {
  beforeEach(() => {
    providers.getActiveProvider.mockReset();
    providers.getProviderById.mockReset();
  });

  it('uses providerId when it resolves; selectedModel falls back to defaultModel', async () => {
    providers.getProviderById.mockResolvedValue({ id: 'p-1', type: 'api', defaultModel: 'm-default' });
    const out = await resolveProviderAndModel({ providerId: 'p-1' });
    expect(providers.getProviderById).toHaveBeenCalledWith('p-1');
    expect(providers.getActiveProvider).not.toHaveBeenCalled();
    expect(out.provider?.id).toBe('p-1');
    expect(out.selectedModel).toBe('m-default');
  });

  it('caller model wins over provider.defaultModel when the provider honors overrides', async () => {
    providers.getProviderById.mockResolvedValue({ id: 'p-1', type: 'api', defaultModel: 'm-default' });
    const out = await resolveProviderAndModel({ providerId: 'p-1', model: 'm-override' });
    expect(out.selectedModel).toBe('m-override');
  });

  it('propagates a registry read failure instead of substituting the active provider', async () => {
    providers.getProviderById.mockRejectedValue(new Error('registry unreadable'));
    providers.getActiveProvider.mockResolvedValue({ id: 'active-1', type: 'api', defaultModel: 'm-default' });
    await expect(resolveProviderAndModel({ providerId: 'p-1' })).rejects.toThrow('registry unreadable');
    expect(providers.getActiveProvider).not.toHaveBeenCalled();
  });

  it('refuses an unknown chosen id with PROVIDER_NOT_FOUND naming it, never the active provider', async () => {
    providers.getProviderById.mockResolvedValue(null);
    providers.getActiveProvider.mockResolvedValue({ id: 'active-1', type: 'api', defaultModel: 'm-default' });
    const err = await resolveProviderAndModel({ providerId: 'p-missing' }).catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: 'PROVIDER_NOT_FOUND' });
    expect(err.message).toContain('"p-missing"');
    expect(err.message).toContain('/ai/presets');
    expect(providers.getActiveProvider).not.toHaveBeenCalled();
  });

  it('refuses a disabled chosen provider with PROVIDER_DISABLED naming it and where to enable it', async () => {
    providers.getProviderById.mockResolvedValue({ id: 'p-1', name: 'Example API', type: 'api', enabled: false });
    providers.getActiveProvider.mockResolvedValue({ id: 'active-1', type: 'api', defaultModel: 'm-default' });
    const err = await resolveProviderAndModel({ providerId: 'p-1' }).catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: 'PROVIDER_DISABLED' });
    expect(err.message).toContain('"Example API"');
    expect(err.message).toContain('Models → Providers (/ai/presets)');
    expect(providers.getActiveProvider).not.toHaveBeenCalled();
  });

  it('refuses an unknown MoA preset id with PROVIDER_NOT_FOUND, never the active provider', async () => {
    providers.getActiveProvider.mockResolvedValue({ id: 'active-1', type: 'api', defaultModel: 'm-default' });
    await expect(resolveProviderAndModel({ providerId: 'moa:example-missing-preset' })).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
    expect(providers.getActiveProvider).not.toHaveBeenCalled();
    expect(providers.getProviderById).not.toHaveBeenCalled();
  });

  it('refuses a disabled active provider when no id is chosen', async () => {
    providers.getActiveProvider.mockResolvedValue({ id: 'active-1', type: 'api', enabled: false });
    await expect(resolveProviderAndModel({})).rejects.toMatchObject({ code: 'PROVIDER_DISABLED' });
  });

  it('skips getProviderById entirely when no providerId is given', async () => {
    providers.getActiveProvider.mockResolvedValue({ id: 'active-1', type: 'api', defaultModel: 'm-default' });
    const out = await resolveProviderAndModel({});
    expect(providers.getProviderById).not.toHaveBeenCalled();
    expect(out.provider?.id).toBe('active-1');
  });

  it('returns { provider: null, selectedModel: null } when neither resolves', async () => {
    providers.getActiveProvider.mockResolvedValue(null);
    const out = await resolveProviderAndModel({});
    expect(out).toEqual({ provider: null, selectedModel: null });
  });
});

// =============================================================================
// Tier-2 (schema/type) request/response correction (issue #2350). At the runner
// layer a schema/type failure surfaces as a run that SUCCEEDED at the transport
// layer but whose response doesn't satisfy the caller's declared schema. The
// runner validates + coerces in place, then re-requests the SAME provider with a
// schema-corrected prompt, before falling through to a Tier-3 fallback.
// =============================================================================

describe('normalizeResponseSchema', () => {
  it('returns null for a falsy schema (feature off)', () => {
    expect(normalizeResponseSchema(null)).toBeNull();
    expect(normalizeResponseSchema(undefined)).toBeNull();
    expect(normalizeResponseSchema(0)).toBeNull();
  });
  it('wraps a bare predicate, swallowing predicate throws as false', () => {
    const pred = normalizeResponseSchema((v) => v.ok === true);
    expect(pred({ ok: true })).toBe(true);
    expect(pred({ ok: false })).toBe(false);
    expect(pred(null)).toBe(false); // predicate throws on null.ok → false, not a crash
  });
  it('adapts a Zod-style schema via safeParse', () => {
    const schema = { safeParse: (v) => ({ success: typeof v === 'string' }) };
    const pred = normalizeResponseSchema(schema);
    expect(pred('hi')).toBe(true);
    expect(pred(42)).toBe(false);
  });
  it('degrades an unrecognized truthy schema to always-true', () => {
    const pred = normalizeResponseSchema({ description: 'a loose hint' });
    expect(pred({ anything: 1 })).toBe(true);
  });
});

describe('coerceResponseToSchema', () => {
  const okShape = (v) => v && v.ok === true;
  it('pulls a fenced JSON object matching the schema', () => {
    const out = coerceResponseToSchema('```json\n{"ok":true,"n":1}\n```', okShape);
    expect(out).toEqual({ ok: true, value: { ok: true, n: 1 }, text: '{"ok":true,"n":1}' });
  });
  it('strips leading prose and extracts the JSON block', () => {
    const out = coerceResponseToSchema('Sure! Here you go:\n{"ok":true}', okShape);
    expect(out.ok).toBe(true);
    expect(out.value).toEqual({ ok: true });
  });
  it('coerces a top-level array when the schema expects one', () => {
    const out = coerceResponseToSchema('```json\n[1,2,3]\n```', (v) => Array.isArray(v));
    expect(out.ok).toBe(true);
    expect(out.value).toEqual([1, 2, 3]);
  });
  it('returns { ok:false } when no block matches the schema', () => {
    expect(coerceResponseToSchema('no json here', okShape)).toEqual({ ok: false });
    expect(coerceResponseToSchema('{"ok":false}', okShape)).toEqual({ ok: false });
    expect(coerceResponseToSchema('', okShape)).toEqual({ ok: false });
  });
});

describe('isSchemaTypeCategory', () => {
  it('recognizes the schema/type categories and rejects others', () => {
    expect(isSchemaTypeCategory('parse-error')).toBe(true);
    expect(isSchemaTypeCategory('bad-request')).toBe(true);
    expect(isSchemaTypeCategory('output-length')).toBe(true);
    expect(isSchemaTypeCategory('rate-limit')).toBe(false);
    expect(isSchemaTypeCategory('model-not-found')).toBe(false);
    expect(isSchemaTypeCategory(undefined)).toBe(false);
  });
});

describe('promptRunner — Tier 2 schema/type correction (issue #2350)', () => {
  const okShape = (v) => v && v.ok === true;
  const fallbackApi = apiProvider({ id: 'fallback-api', name: 'Fallback API', defaultModel: 'fb-model' });

  function mockToolkitWithFallback(fallback = fallbackApi) {
    const isAvailable = vi.fn().mockReturnValue(true);
    const markUnavailable = vi.fn().mockResolvedValue(undefined);
    const markUsageLimit = vi.fn().mockResolvedValue(undefined);
    const getFallbackProvider = vi.fn().mockReturnValue(fallback ? { provider: fallback, source: 'provider' } : null);
    toolkitState.getAIToolkitInstance.mockReturnValue({
      services: { providerStatus: { isAvailable, markUnavailable, markUsageLimit, getFallbackProvider } },
    });
    providers.getAllProviders.mockResolvedValue({ activeProvider: null, providers: fallback ? [fallback] : [] });
    return { isAvailable, markUnavailable, markUsageLimit, getFallbackProvider };
  }

  it('returns a schema-valid response untouched (no coercion, no fixTier)', async () => {
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('{"ok":true}');
      onComplete({ success: true });
    });
    const out = await runPromptThroughProvider({
      provider: apiProvider({ name: 'P' }), prompt: 'p', source: 'test', responseSchema: okShape,
    });
    expect(out.text).toBe('{"ok":true}');
    expect(out.fixTier).toBeUndefined();
    expect(out.coercedResponse).toBeUndefined();
  });

  it('coerces a fenced/prose-wrapped response IN PLACE (fixTier 2, no retry, no fallback lookup)', async () => {
    const status = mockToolkitWithFallback();
    let calls = 0;
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      calls += 1;
      onData('Here is your answer:\n```json\n{"ok":true,"v":9}\n```');
      onComplete({ success: true });
    });
    const out = await runPromptThroughProvider({
      provider: apiProvider({ name: 'P' }), prompt: 'p', source: 'test', responseSchema: okShape,
    });
    expect(out.text).toBe('{"ok":true,"v":9}');
    expect(out.fixTier).toBe(2);
    expect(out.fixStrategy).toBe('schema/type');
    expect(out.coercedResponse).toBe(true);
    expect(out.usedFallback).toBeUndefined(); // in-place coercion, same provider succeeded
    expect(calls).toBe(1); // no retry needed
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(autoFixer.noteFallbackStarted).not.toHaveBeenCalled();
  });

  it('uses a caller repair({ phase:"response" }) before the built-in coercion', async () => {
    const repair = vi.fn(({ phase }) => (phase === 'response' ? { text: '{"ok":true,"fixed":1}' } : null));
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('total garbage, not even close');
      onComplete({ success: true });
    });
    const out = await runPromptThroughProvider({
      provider: apiProvider({ name: 'P' }), prompt: 'p', source: 'test', responseSchema: okShape, repair,
    });
    expect(out.text).toBe('{"ok":true,"fixed":1}');
    expect(out.fixTier).toBe(2);
    expect(repair).toHaveBeenCalledWith(expect.objectContaining({ phase: 'response' }));
  });

  it('stops the correction cascade when its retry is refused by policy', async () => {
    const status = mockToolkitWithFallback();
    let attempts = 0;
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      if (++attempts === 1) { onData('not json'); onComplete({ success: true }); }
      else onComplete({ success: false, error: 'Policy refusal', errorAnalysis: { category: 'content-refusal' } });
    });
    await expect(runPromptThroughProvider({ provider: apiProvider({ name: 'P' }), prompt: 'p', source: 'test',
      responseSchema: okShape })).rejects.toMatchObject({ errorAnalysis: { category: 'content-refusal' } });
    expect(attempts).toBe(2);
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
    expect(autoFixer.noteFallbackFailed).not.toHaveBeenCalled();
  });

  it('stops the correction cascade when its retry exhausts a caller runtime budget', async () => {
    const status = mockToolkitWithFallback();
    let attempts = 0;
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      if (++attempts === 1) { onData('not json'); onComplete({ success: true }); }
      else onComplete({ success: false, error: 'Caller runtime budget exhausted',
        errorAnalysis: { category: 'runtime-budget-exhausted' } });
    });
    await expect(runPromptThroughProvider({ provider: apiProvider({ name: 'P' }), prompt: 'p', source: 'test',
      responseSchema: okShape, absoluteTimeoutMs: 120000 })).rejects.toMatchObject({ code: 'RUN_RUNTIME_BUDGET_EXHAUSTED' });
    expect(attempts).toBe(2);
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
    expect(autoFixer.noteFallbackFailed).not.toHaveBeenCalled();
  });

  it('re-requests the SAME provider with a schema-strengthened prompt when the response is uncoercible', async () => {
    const status = mockToolkitWithFallback();
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'm1' });
    const prompts = [];
    runner.executeApiRun.mockImplementation(async ({ prompt, onData, onComplete }) => {
      prompts.push(prompt);
      if (prompts.length === 1) { onData('not json'); onComplete({ success: true }); }
      else { onData('{"ok":true}'); onComplete({ success: true }); }
    });
    const out = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test', responseSchema: okShape });

    expect(out.text).toBe('{"ok":true}');
    expect(out.fixTier).toBe(2);
    expect(out.usedFallback).toBe(true);
    expect(out.fallbackProvider).toMatchObject({ id: 'primary-api' });
    // Re-request went to the SAME provider with a strengthened prompt.
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('previous response could not be parsed');
    // Tier-3 never engaged; the healthy provider was NOT benched for an off-shape response.
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
    // The primary's incidental task was suppressed up front and resolved.
    expect(autoFixer.noteFallbackStarted).toHaveBeenCalledWith({ provider: 'Primary API', model: 'm1' });
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({ provider: 'Primary API', model: 'm1' });
    expect(autoFixer.noteFallbackFailed).not.toHaveBeenCalled();
  });

  it('prefers a caller repair({ phase:"request" }) prompt for the Tier-2 re-request', async () => {
    mockToolkitWithFallback();
    const repair = vi.fn(({ phase }) => (phase === 'request' ? { prompt: 'CORRECTED REQUEST' } : null));
    const prompts = [];
    runner.executeApiRun.mockImplementation(async ({ prompt, onData, onComplete }) => {
      prompts.push(prompt);
      if (prompts.length === 1) { onData('nope'); onComplete({ success: true }); }
      else { onData('{"ok":true}'); onComplete({ success: true }); }
    });
    const out = await runPromptThroughProvider({
      provider: apiProvider({ name: 'P' }), prompt: 'p', source: 'test', responseSchema: okShape, repair,
    });
    expect(out.fixTier).toBe(2);
    expect(prompts[1]).toBe('CORRECTED REQUEST');
  });

  it('falls through to a Tier-3 fallback provider when the Tier-2 re-request is still off-schema', async () => {
    const status = mockToolkitWithFallback();
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'm1' });
    runner.executeApiRun.mockImplementation(async ({ provider: p, onData, onComplete }) => {
      if (p.id === 'primary-api') { onData('never valid'); onComplete({ success: true }); }
      else { onData('{"ok":true}'); onComplete({ success: true }); }
    });
    const out = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test', responseSchema: okShape });

    expect(out.text).toBe('{"ok":true}');
    expect(out.fixTier).toBe(3);
    expect(out.fallbackProvider).toMatchObject({ id: 'fallback-api' });
    expect(status.getFallbackProvider).toHaveBeenCalledWith(
      'primary-api', expect.any(Object), null, null,
      expect.objectContaining({ hasImages: false, requiredContextTokens: expect.any(Number) }),
    );
    // Schema/type failure never benches the primary (it's response-specific, not an outage).
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({ provider: 'Primary API', model: 'm1' });
  });

  it('skips the generic Tier-2 retry when reasoning exhausted the output token limit (length + usedReasoningAsFallback)', async () => {
    mockToolkitWithFallback();
    const primary = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'm1' });
    const attemptedProviders = [];
    runner.executeApiRun.mockImplementation(async ({ provider: p, onData, onComplete }) => {
      attemptedProviders.push(p.id);
      if (p.id === 'primary-api') {
        onData({ text: 'still reasoning when cut off', isReasoning: true });
        onComplete({ success: true, finishReason: 'length', usedReasoningAsFallback: true });
      } else {
        onData('{"ok":true}');
        onComplete({ success: true, finishReason: 'stop' });
      }
    });

    const out = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test', responseSchema: okShape });

    expect(out.text).toBe('{"ok":true}');
    expect(out.fixTier).toBe(3);
    expect(out.fallbackProvider).toMatchObject({ id: 'fallback-api' });
    // Primary ran once; Tier 2 declined the futile identical retry and escalated straight to Tier 3.
    expect(attemptedProviders).toEqual(['primary-api', 'fallback-api']);
  });

  it('escalates and throws when even the Tier-3 fallback returns an uncoercible response', async () => {
    mockToolkitWithFallback();
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('never ever valid json'); // every provider returns off-schema
      onComplete({ success: true });
    });
    await expect(runPromptThroughProvider({
      provider: apiProvider({ id: 'primary-api', name: 'Primary API' }), prompt: 'p', source: 'test', responseSchema: okShape,
    })).rejects.toThrow(/did not match the declared schema/);

    expect(autoFixer.escalateProviderFailure).toHaveBeenCalledTimes(1);
    expect(autoFixer.noteFallbackHandled).not.toHaveBeenCalled();
  });

  it('leaves a messy response untouched when NO responseSchema is declared (regression)', async () => {
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('```json\n{"ok":true}\n```');
      onComplete({ success: true });
    });
    const out = await runPromptThroughProvider({ provider: apiProvider(), prompt: 'p', source: 'test' });
    expect(out.text).toBe('```json\n{"ok":true}\n```'); // no coercion without a schema
    expect(out.fixTier).toBeUndefined();
  });
});

describe('trusted custom free model pin', () => {
  const provider = { id: 'preview', type: 'api', noProviderFallback: true, defaultModel: 'stealth/preview', models: ['stealth/preview', 'paid/model'] };
  it('never changes a disappeared default to the available paid model', () => {
    expect(resolveEffectiveModel(provider, null)).toBe('stealth/preview');
    expect(() => resolveEffectiveModel({ ...provider, models: ['paid/model'] }, null)).toThrow(/pinned model/);
    expect(() => resolveEffectiveModel(provider, 'retired/free')).toThrow(/pinned model/);
    expect(() => resolveEffectiveModel({ ...provider, models: [] }, null)).toThrow(/pinned model/);
  });
});
