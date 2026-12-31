import { describe, expect, it, vi } from 'vitest';
import {
  apiProvider,
  autoFixer,
  cliProvider,
  ERROR_CATEGORIES,
  providers,
  runner,
  runPromptThroughProvider,
  setFallbackChainCache,
  toolkitState,
  tuiProvider,
  tuiRunner,
} from './fixtures/promptRunner.testFixtures.js';

// =============================================================================
// Retry-with-fallback — when a run fails and a fallback provider is
// available, swap to it transparently instead of letting the failure
// queue an "Investigate AI provider failure" task. Regression guard for
// the issue where LM Studio / Claude Code CLI failures used to create
// noisy plan tasks even with a configured fallback.
// =============================================================================

describe('promptRunner — retry-with-fallback', () => {
  // Reuse the top-level factories so the retry tests pick up future
  // changes to the canonical provider shapes — only overriding fields
  // these tests assert on (id + name, since noteFallbackHandled keys on
  // the display name).
  const fallbackApi = apiProvider({ id: 'fallback-api', name: 'Fallback API', defaultModel: 'fb-model' });
  const primaryCli = cliProvider({ id: 'primary-cli', name: 'Primary CLI', defaultModel: 'primary-model' });
  const primaryApi = apiProvider({ id: 'primary-api', name: 'Primary API', defaultModel: 'primary-model' });

  function mockToolkitWithFallback(fallback = fallbackApi) {
    // isAvailable returns true so promptRunner's "skip if toolkit already
    // marked it" gate doesn't short-circuit the mark in these tests.
    const isAvailable = vi.fn().mockReturnValue(true);
    const markUnavailable = vi.fn().mockResolvedValue(undefined);
    const markUsageLimit = vi.fn().mockResolvedValue(undefined);
    const getFallbackProvider = vi.fn().mockReturnValue(
      fallback ? { provider: fallback, source: 'provider' } : null
    );
    toolkitState.getAIToolkitInstance.mockReturnValue({
      services: { providerStatus: { isAvailable, markUnavailable, markUsageLimit, getFallbackProvider } },
    });
    providers.getAllProviders.mockResolvedValue({
      activeProvider: null,
      providers: fallback ? [primaryCli, primaryApi, fallback] : [primaryCli, primaryApi],
    });
    return { isAvailable, markUnavailable, markUsageLimit, getFallbackProvider };
  }

  it('resolves composite fallback candidates through the configured provider lookup', async () => {
    const primary = apiProvider({ id: 'openai.api@primary', name: 'Primary composite' });
    const fallback = apiProvider({ id: 'openai.api@fallback', name: 'Fallback composite' });
    const unavailable = 'openai.api@disabled';
    const status = mockToolkitWithFallback(fallback);
    providers.getAllProviders.mockResolvedValue({ providers: [] });
    providers.getProviderById.mockImplementation(async id => ({ [primary.id]: primary, [fallback.id]: fallback }[id] ?? null));
    setFallbackChainCache([{ providerId: unavailable }, { providerId: fallback.id }, { providerId: fallback.id }]);
    status.getFallbackProvider.mockImplementation((failedId, candidates) => {
      expect(failedId).toBe(primary.id);
      expect(candidates).toEqual({ [primary.id]: primary, [fallback.id]: fallback });
      return { provider: candidates[fallback.id], source: 'system' };
    });
    runner.executeApiRun
      .mockImplementationOnce(async ({ onComplete }) => onComplete({ success: false, error: 'Primary unavailable' }))
      .mockImplementationOnce(async ({ onData, onComplete }) => { onData('recovered'); onComplete({ success: true }); });

    const result = await runPromptThroughProvider({ provider: primary, prompt: 'p', source: 'test' });
    expect(result.text).toBe('recovered');
    expect(result.usedFallback).toBe(true);
    expect(providers.getProviderById.mock.calls.filter(([id]) => id === unavailable)).toHaveLength(1);
    expect(providers.getProviderById.mock.calls.filter(([id]) => id === fallback.id)).toHaveLength(1); // duplicate chain entries reuse the materialized candidate
  });

  it('refuses a stopped caller after local concurrency wait without provider fallback, benching, or escalation', async () => {
    const status = mockToolkitWithFallback();
    const local = apiProvider({ id: 'local-guard', endpoint: 'http://localhost:11434/v1' });
    let release;
    const waiting = new Promise((resolve) => { release = resolve; });
    let invoked = 0;
    runner.executeApiRun.mockImplementation(async ({ beforeExecute, onComplete }) => {
      if (beforeExecute) await beforeExecute();
      invoked += 1;
      await waiting;
      onComplete({ success: true });
    });
    const first = runPromptThroughProvider({ provider: local, prompt: 'first', source: 'test' });
    await vi.waitFor(() => expect(invoked).toBe(1));
    let active = true;
    const beforeExecute = vi.fn(() => { if (!active) throw Object.assign(new Error('Production stopped'), { code: 'PRODUCTION_NOT_RUNNING' }); });
    const second = expect(runPromptThroughProvider({ provider: local, prompt: 'second', source: 'test', beforeExecute }))
      .rejects.toMatchObject({ code: 'PRODUCTION_NOT_RUNNING', canceled: true });
    active = false;
    expect(beforeExecute).not.toHaveBeenCalled();
    release(); await first; await second;
    expect(invoked).toBe(1);
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
  });

  it('keeps an exact provider pin and skips every fallback tier when disabled', async () => {
    const status = mockToolkitWithFallback();
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'Pinned provider failed' });
    });

    await expect(runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
      allowFallback: false,
    })).rejects.toThrow('Pinned provider failed');

    expect(runner.createRun).toHaveBeenCalledWith(expect.objectContaining({ allowFallback: false }));
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
  });

  // A pin opts out of ROUTING, not out of health reporting. Leaving the mark to
  // the fallback cascade let a provider fail every pinned call for hours while
  // the Providers page stayed green and unpinned callers kept choosing it.
  it('refuses unsupported execution options before creating a run or spending on recovery', async () => {
    const status = mockToolkitWithFallback();
    await expect(runPromptThroughProvider({ provider: primaryApi, prompt: 'p', source: 'test',
      executionOptions: { serviceTier: 'fast' } })).rejects.toMatchObject({ code: 'EXECUTION_OPTIONS_UNSUPPORTED' });
    expect(runner.createRun).not.toHaveBeenCalled();
    expect(runner.executeApiRun).not.toHaveBeenCalled();
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
  });

  it('uses the pinned API provider when its saved speed is stale', async () => {
    const status = mockToolkitWithFallback();
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));
    const provider = { ...primaryApi, executionOptions: { serviceTier: 'fast' } };
    await runPromptThroughProvider({ provider, prompt: 'p', source: 'test', allowFallback: false });
    expect(runner.executeApiRun).toHaveBeenCalledWith(expect.objectContaining({
      provider: expect.objectContaining({ id: provider.id, executionOptions: {} }),
    }));
    expect(provider.executionOptions).toEqual({ serviceTier: 'fast' });
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
  });

  it('does not fall back, bench or investigate a repository-trust hold', async () => {
    const status = mockToolkitWithFallback();
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({
      success: false, error: 'Repository trust requires one-time approval',
      errorAnalysis: { category: 'startup-failure', completionReason: 'tui-repository-trust-required',
        actionable: true, permanent: true, requiresFallback: false },
    }));
    await expect(runPromptThroughProvider({ provider: primaryApi, prompt: 'p', source: 'test' }))
      .rejects.toMatchObject({ errorAnalysis: { completionReason: 'tui-repository-trust-required' } });
    expect(runner.createRun).toHaveBeenCalledTimes(1);
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
  });

  it('stops an initial policy refusal without selecting a provider or scheduling recovery', async () => {
    const status = mockToolkitWithFallback();
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({
      success: false, error: 'Policy refusal', errorAnalysis: { category: 'content-refusal' },
    }));
    await expect(runPromptThroughProvider({ provider: primaryApi, prompt: 'p', source: 'test' }))
      .rejects.toMatchObject({ errorAnalysis: { category: 'content-refusal' } });
    expect(runner.createRun).toHaveBeenCalledTimes(1);
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
  });

  it.each([false, true])('rejects caller runtime exhaustion without recovery (allowFallback=%s)', async (allowFallback) => {
    const status = mockToolkitWithFallback();
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({
      success: false, error: 'Caller runtime budget exhausted after 120000ms', timeoutBound: 'absolute',
      timeoutOrigin: 'caller-budget', runtimeBudgetMs: 120000,
      errorAnalysis: { category: 'runtime-budget-exhausted' },
    }));
    await expect(runPromptThroughProvider({ provider: primaryApi, prompt: 'p', source: 'test', allowFallback }))
      .rejects.toMatchObject({ code: 'RUN_RUNTIME_BUDGET_EXHAUSTED', timeoutBound: 'absolute',
        timeoutOrigin: 'caller-budget', runtimeBudgetMs: 120000 });
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
    expect(runner.createRun).toHaveBeenCalledTimes(1);
  });

  it('still benches the provider a pinned run failed on', async () => {
    const status = mockToolkitWithFallback();
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'CLI run timed out after 600000ms' });
    });

    await expect(runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
      allowFallback: false,
    })).rejects.toThrow('CLI run timed out after 600000ms');

    expect(status.markUnavailable).toHaveBeenCalledWith(primaryCli.id, expect.objectContaining({
      reason: 'timeout',
      // The bench covers the budget the run actually burned, so the next pinned
      // wake is refused cheaply instead of stalling for another ten minutes.
      waitTimeMs: 600000,
    }));
  });

  // A usage limit is the one marker a pinned run leaves alone: the caller that
  // cares (persistentMindSupervisor) calls markProviderUsageLimit for this same
  // failure, and its observed-block ledger write is deliberately not deduped, so
  // marking here too would record one block twice.
  it('leaves a pinned usage-limit failure to the caller that owns the marker', async () => {
    const status = mockToolkitWithFallback();
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: "You've hit your usage limit. Try again in 5 hours" });
    });

    await expect(runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
      allowFallback: false,
    })).rejects.toThrow(/usage limit/);

    expect(status.markUsageLimit).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
  });

  // Request-specific categories resolve to "don't bench" in providerCooldown, so
  // a pinned caller's bad prompt can't take a healthy provider offline.
  it('does not bench a pinned run that failed for a request-specific reason', async () => {
    const status = mockToolkitWithFallback();
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'model not found: bogus-model' });
    });

    await expect(runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
      allowFallback: false,
    })).rejects.toThrow(/model not found/);

    expect(status.markUnavailable).not.toHaveBeenCalled();
  });

  it('does not retry, bench, or escalate a canceled TUI run', async () => {
    const status = mockToolkitWithFallback();
    const primaryTui = tuiProvider({ id: 'primary-tui', name: 'Primary TUI', defaultModel: 'primary-model' });
    tuiRunner.executeTuiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({
        success: false,
        canceled: true,
        error: 'TUI interrupted by PortOS shutdown (signal 2)',
      });
    });

    await expect(runPromptThroughProvider({
      provider: primaryTui,
      prompt: 'p',
      source: 'test',
    })).rejects.toMatchObject({ code: 'RUN_CANCELED', canceled: true });

    expect(runner.executeApiRun).not.toHaveBeenCalled();
    expect(status.getFallbackProvider).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(autoFixer.noteFallbackStarted).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
  });

  it('retries with the configured fallback and resolves with usedFallback flag when primary CLI fails', async () => {
    const status = mockToolkitWithFallback();

    // First call: primary CLI fails. Second call: fallback API succeeds.
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'Process exited with code 1' });
    });
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('fallback content');
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    });

    expect(out.text).toBe('fallback content');
    expect(out.usedFallback).toBe(true);
    expect(out.fallbackFrom).toEqual({ id: 'primary-cli', name: 'Primary CLI' });
    // fallbackProvider exposes the full provider object that actually ran
    // so attribution callers (stageRunner persisting runId for history /
    // restore) can record providerId without re-picking the fallback.
    expect(out.fallbackProvider).toMatchObject({ id: 'fallback-api', name: 'Fallback API' });

    // Primary was marked unavailable before retry; fallback was looked up
    // and used; the deferred autoFixer task was cancelled.
    expect(status.markUnavailable).toHaveBeenCalledWith('primary-cli', expect.objectContaining({
      reason: expect.any(String),
    }));
    expect(status.getFallbackProvider).toHaveBeenCalledWith(
      'primary-cli', expect.any(Object), null, null,
      expect.objectContaining({ hasImages: false, requiredContextTokens: expect.any(Number) }),
    );
    // The fallback lifecycle is announced up front (so a slow fallback can't
    // outrun the backstop timer) and resolved on success.
    expect(autoFixer.noteFallbackStarted).toHaveBeenCalledWith({
      provider: 'Primary CLI',
      model: 'primary-model',
    });
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({
      provider: 'Primary CLI',
      model: 'primary-model',
    });
    expect(autoFixer.noteFallbackFailed).not.toHaveBeenCalled();
  });

  it.each([
    { fallback: { id: 'claude-code', command: 'claude', type: 'cli', effort: 'medium' }, fromRun: false, pickedEffort: null },
    { fallback: { id: 'antigravity', command: 'agy', type: 'cli' }, fromRun: true, pickedEffort: 'high' },
    { fallback: { id: 'ollama', type: 'api' }, fromRun: true, pickedEffort: null },
  ])('retries a failed Fast Codex run on $fallback.id with fallback effort', async ({ fallback: spec, fromRun, pickedEffort }) => {
    const { probeCodexModelsViaAppServer } = await import('../lib/aiToolkit/internal/codexModelListProbe.js');
    probeCodexModelsViaAppServer.mockResolvedValueOnce({
      accountType: 'chatgpt',
      config: {},
      models: [{ id: primaryCli.defaultModel, serviceTiers: [{ id: 'fast' }] }],
    });
    const fast = { serviceTier: 'fast' };
    const primary = { ...primaryCli, command: 'codex', ...(fromRun ? {} : { executionOptions: fast }) };
    const fallback = { ...fallbackApi, ...spec };
    mockToolkitWithFallback(fallback).getFallbackProvider.mockReturnValue({
      provider: fallback, source: 'system', effort: pickedEffort,
    });
    const complete = async ({ onData, onComplete }) => {
      onData('recovered');
      onComplete({ success: true });
    };
    runner.executeCliRun.mockImplementationOnce(async ({ onComplete }) => {
      onComplete({ success: false, error: 'Process exited with code 1' });
    }).mockImplementation(complete);
    runner.executeApiRun.mockImplementation(complete);

    const result = await runPromptThroughProvider({
      provider: primary, prompt: 'p', source: 'test', effort: 'xhigh',
      ...(fromRun ? { executionOptions: fast } : {}),
    });

    expect(result).toMatchObject({ text: 'recovered', usedFallback: true, provider: { id: fallback.id } });
    expect(runner.executeCliRun.mock.calls[0][0].provider).toMatchObject({ executionOptions: fast, effort: 'xhigh' });
    const fallbackDispatch = fallback.type === 'api' ? runner.executeApiRun.mock.calls[0][0] : runner.executeCliRun.mock.calls[1][0];
    expect(fallbackDispatch.provider).not.toHaveProperty('executionOptions');
    expect(fallbackDispatch.provider.effort).toBe(pickedEffort ?? fallback.effort);
    expect(fallbackDispatch).not.toHaveProperty('effort');
    expect(runner.createRun).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: fallback.id, effort: pickedEffort }));
  });

  it('resolves a function timeout against each provider that runs, fallback included', async () => {
    mockToolkitWithFallback();
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'Process exited with code 1' });
    });
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('fallback content');
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: primaryCli, prompt: 'p', source: 'test',
      timeout: (provider) => (provider.type === 'api' ? 900000 : 0),
    });

    expect(runner.executeCliRun).toHaveBeenCalledWith(expect.objectContaining({ timeout: 0 }));
    expect(runner.executeApiRun).toHaveBeenCalledWith(expect.objectContaining({ timeout: 900000 }));
  });

  it('threads screenshot capability into retry selection and the fallback run', async () => {
    const status = mockToolkitWithFallback();
    runner.executeApiRun
      .mockImplementationOnce(async ({ onComplete }) => {
        onComplete({ success: false, error: 'vision primary failed' });
      })
      .mockImplementationOnce(async ({ screenshots, onData, onComplete }) => {
        expect(screenshots).toEqual(['frame.png']);
        onData('described');
        onComplete({ success: true });
      });

    const out = await runPromptThroughProvider({
      provider: primaryApi,
      prompt: '12345678',
      source: 'test',
      screenshots: ['frame.png'],
      outputReserveTokens: 1_000,
    });

    expect(out.text).toBe('described');
    expect(status.getFallbackProvider).toHaveBeenCalledWith(
      'primary-api', expect.any(Object), null, null,
      { hasImages: true, requiredContextTokens: 1_002 },
    );
  });

  it('does NOT bench the provider on a model-not-found (request-specific bad model id), but still falls back for this call', async () => {
    const status = mockToolkitWithFallback();

    // Primary API fails with a model-not-found — a bad model id in the request,
    // not a provider outage. The provider must stay available for its other
    // (valid) models; only this call falls back.
    runner.executeApiRun
      .mockImplementationOnce(async ({ onComplete }) => {
        onComplete({ success: false, error: "model 'bogus' not found", errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
      })
      .mockImplementationOnce(async ({ onData, onComplete }) => {
        onData('fallback content');
        onComplete({ success: true });
      });

    const out = await runPromptThroughProvider({ provider: primaryApi, prompt: 'p', source: 'test' });

    expect(out.text).toBe('fallback content');
    expect(out.usedFallback).toBe(true);
    // The carve-out: the provider was NOT benched (mirrors CONTENT_REFUSAL).
    expect(status.markUnavailable).not.toHaveBeenCalled();
    // …but the failing call still recovered via the fallback.
    expect(status.getFallbackProvider).toHaveBeenCalledWith(
      'primary-api', expect.any(Object), null, null,
      expect.objectContaining({ hasImages: false, requiredContextTokens: expect.any(Number) }),
    );
  });

  it('runs the configured fallbackModel on the fallback (never the primary model) when one is pinned', async () => {
    const status = mockToolkitWithFallback();
    // Provider-level fallback that pins a specific model to run on the fallback.
    status.getFallbackProvider.mockReturnValue({
      provider: fallbackApi,
      source: 'provider',
      model: 'pinned-fb-model',
    });

    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'Process exited with code 1' });
    });
    let ranModel;
    runner.executeApiRun.mockImplementation(async ({ model, onData, onComplete }) => {
      ranModel = model;
      onData('fallback content');
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    });

    expect(out.usedFallback).toBe(true);
    // The pinned fallbackModel must reach the fallback run — NOT the primary's
    // 'primary-model' (the leak this fix closes), and NOT the fallback's own
    // 'fb-model' default (the pin must win).
    expect(ranModel).toBe('pinned-fb-model');
    expect(out.model).toBe('pinned-fb-model');
    expect(runner.patchRunMetadata.mock.calls.some(([, patch]) => Object.hasOwn(patch, 'executionOptions'))).toBe(false);
  });

  it('retries with fallback when primary API fails', async () => {
    mockToolkitWithFallback();

    let calls = 0;
    runner.executeApiRun.mockImplementation(async ({ provider: providerArg, onData, onComplete }) => {
      calls += 1;
      if (providerArg.id === 'primary-api') {
        onComplete({ success: false, error: 'upstream 500' });
      } else {
        onData('recovered');
        onComplete({ success: true });
      }
    });

    const out = await runPromptThroughProvider({
      provider: primaryApi,
      prompt: 'p',
      source: 'test',
    });

    expect(calls).toBe(2);
    expect(out.text).toBe('recovered');
    expect(out.usedFallback).toBe(true);
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledTimes(1);
  });

  it('uses runner-provided errorAnalysis when marking the failed provider', async () => {
    const status = mockToolkitWithFallback();
    const runnerErrorAnalysis = {
      hasError: true,
      category: 'usage-limit',
      message: 'Usage limit reset at 5pm',
      waitTime: 12345,
    };

    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({
        success: false,
        error: 'plain wrapper error',
        errorAnalysis: runnerErrorAnalysis,
      });
    });
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('recovered');
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    });

    expect(status.markUsageLimit).toHaveBeenCalledWith('primary-cli', {
      message: 'Usage limit reset at 5pm',
      waitTime: 12345,
    });
    expect(status.markUnavailable).not.toHaveBeenCalled();
  });

  it('does NOT suppress the investigation task when the fallback ALSO fails (both errors must surface)', async () => {
    mockToolkitWithFallback();

    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'primary boom' });
    });
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'fallback also boom' });
    });

    await expect(runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    })).rejects.toThrow(/fallback also boom/);

    // noteFallbackHandled is reserved for SUCCESSFUL fallback. When both fail,
    // the primary's suppression is released via noteFallbackFailed (the
    // fallback provider's own failure already queued its investigation task).
    expect(autoFixer.noteFallbackStarted).toHaveBeenCalledWith({ provider: 'Primary CLI', model: 'primary-model' });
    expect(autoFixer.noteFallbackFailed).toHaveBeenCalledWith({ provider: 'Primary CLI', model: 'primary-model' });
    expect(autoFixer.noteFallbackHandled).not.toHaveBeenCalled();
  });

  it('rethrows the original error when no fallback is available', async () => {
    mockToolkitWithFallback(null);

    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'no recovery path' });
    });

    await expect(runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    })).rejects.toThrow(/no recovery path/);

    expect(runner.executeApiRun).not.toHaveBeenCalled();
    expect(autoFixer.noteFallbackHandled).not.toHaveBeenCalled();
    // No retry suppressed the original event, so it remains the sole owner.
    expect(autoFixer.noteFallbackStarted).not.toHaveBeenCalled();
    expect(autoFixer.noteFallbackFailed).not.toHaveBeenCalled();
    expect(autoFixer.escalateProviderFailure).not.toHaveBeenCalled();
  });

  it('rethrows when toolkit/providerStatus is not initialized (no retry path possible)', async () => {
    // Default mock returns null toolkit — no retry attempted.
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'init not ready' });
    });

    await expect(runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    })).rejects.toThrow(/init not ready/);

    expect(autoFixer.noteFallbackHandled).not.toHaveBeenCalled();
  });

  it('strips internal effectiveProvider/effectiveModel annotations from rethrown errors', async () => {
    // No fallback → original error rethrown. The annotation fields are
    // implementation-detail-only and should never leak to callers.
    mockToolkitWithFallback(null);
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'plain failure' });
    });

    try {
      await runPromptThroughProvider({
        provider: primaryCli,
        prompt: 'p',
        source: 'test',
      });
      throw new Error('should have rejected');
    } catch (err) {
      expect(err.message).toMatch(/plain failure/);
      expect(err.effectiveProvider).toBeUndefined();
      expect(err.effectiveModel).toBeUndefined();
    }
  });

  it('skips re-marking when the toolkit already marked the provider unavailable (prevents double failureCount)', async () => {
    const status = mockToolkitWithFallback();
    // Simulate the toolkit's executeApiRun having already called markUsageLimit
    // before onComplete fired — providerStatus.isAvailable now returns false.
    status.isAvailable.mockReturnValue(false);

    runner.executeApiRun.mockImplementation(async ({ provider: providerArg, onData, onComplete }) => {
      if (providerArg.id === 'primary-api') {
        onComplete({ success: false, error: 'rate limit hit' });
      } else {
        onData('recovered');
        onComplete({ success: true });
      }
    });

    await runPromptThroughProvider({
      provider: primaryApi,
      prompt: 'p',
      source: 'test',
    });

    // Fallback still ran; investigation task still suppressed; but neither
    // markUnavailable nor markUsageLimit was called from promptRunner
    // because the toolkit's runner already marked it.
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(status.markUsageLimit).not.toHaveBeenCalled();
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledTimes(1);
  });

  it('keys noteFallbackHandled to the provider that actually ran (not the caller-intended one) when createRun proactively swapped', async () => {
    // Setup: caller asks for primary-cli, but createRun has proactively
    // swapped to a different intermediate fallback (mockedFallback in
    // runResult.provider) because primary-cli was already marked unavailable.
    // That intermediate then fails; promptRunner's catch retries with yet
    // another fallback. The cancelled-task key MUST match the intermediate
    // (what server's onRunFailed actually published) — not the caller's
    // original primary-cli.
    const intermediate = cliProvider({ id: 'intermediate-cli', name: 'Intermediate CLI', defaultModel: 'intermediate-model' });
    const finalFallback = apiProvider({ id: 'final-api', name: 'Final API', defaultModel: 'final-model' });

    const status = mockToolkitWithFallback(finalFallback);
    // Simulate createRun's proactive swap: runner.createRun returns the
    // intermediate provider rather than the caller-passed primary.
    runner.createRun.mockResolvedValueOnce({
      runId: 'run-via-intermediate',
      provider: intermediate,
    });

    runner.executeCliRun.mockImplementation(async ({ provider: providerArg, onComplete }) => {
      // Intermediate fails on first attempt.
      onComplete({ success: false, error: `intermediate boom (${providerArg.id})` });
    });
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('recovered via final');
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: primaryCli, // caller-intended primary
      prompt: 'p',
      source: 'test',
    });

    // The deferred task in autoFixer is keyed off the provider that
    // ACTUALLY failed (intermediate), so noteFallbackHandled must use that
    // — not the caller-intended primary-cli.
    expect(autoFixer.noteFallbackHandled).toHaveBeenCalledWith({
      provider: 'Intermediate CLI',
      model: 'intermediate-model',
    });
    // markUnavailable likewise applies to the failed intermediate, not
    // the primary the caller asked for.
    expect(status.markUnavailable).toHaveBeenCalledWith('intermediate-cli', expect.any(Object));
  });

  it('rethrows pre-execution failures (e.g. createRun throwing) without retry — there is no investigation task to suppress', async () => {
    const status = mockToolkitWithFallback();
    // createRun throws before any execution happens (disk error, disabled
    // provider, etc.). No onRunFailed event will fire, so no deferred
    // investigation task exists. The retry path must NOT engage.
    runner.createRun.mockRejectedValueOnce(new Error('Provider is disabled'));

    await expect(runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    })).rejects.toThrow(/Provider is disabled/);

    expect(runner.executeCliRun).not.toHaveBeenCalled();
    expect(runner.executeApiRun).not.toHaveBeenCalled();
    expect(status.markUnavailable).not.toHaveBeenCalled();
    expect(status.markUsageLimit).not.toHaveBeenCalled();
    expect(autoFixer.noteFallbackHandled).not.toHaveBeenCalled();
  });

  it('keeps the failed primary in the providersMap so provider-level fallbackProvider can be looked up', async () => {
    // Regression: an earlier attempt at the self-fallback guard removed
    // the primary from the providersMap, which broke provider-level
    // fallback selection — getFallbackProvider needs the primary entry
    // to read its `fallbackProvider` field. The guard against
    // `fallbackProvider === self` now lives in getFallbackProvider; this
    // test pins the call-site contract that the primary stays in the map.
    const status = mockToolkitWithFallback();

    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'primary boom' });
    });
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('recovered');
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    });

    // The map passed to getFallbackProvider must contain the failed
    // primary so provider-level fallbackProvider can be read from it.
    const mapPassed = status.getFallbackProvider.mock.calls[0][1];
    expect(mapPassed).toHaveProperty('primary-cli');
  });

  it('attaches the sibling key when a Tier-3 fallback pick is a gateway wrapper', async () => {
    // The fallback pick comes from the RAW provider map, which carries no
    // gateway-inherited key. Without the attach the wrapper executes with
    // no Authorization header (NVIDIA NIM 401s "Header of type `authorization`
    // was missing") despite a stored key.
    const sibling = { id: 'nvidia-nim', type: 'api', apiKey: 'nvapi-test-key' };
    const rawWrapper = {
      id: 'opencode-nvidia-nim',
      name: 'OpenCode NVIDIA NIM',
      type: 'cli',
      command: 'opencode',
      gatewayBacked: 'nvidia-nim',
      models: ['poolside/laguna-xs-2.1'],
      defaultModel: 'poolside/laguna-xs-2.1',
    };
    const status = mockToolkitWithFallback(rawWrapper);
    providers.getAllProviders.mockResolvedValue({
      activeProvider: null,
      providers: [primaryCli, primaryApi, sibling, rawWrapper],
    });

    const executedProviders = [];
    runner.executeCliRun
      .mockImplementationOnce(async ({ onComplete }) => {
        onComplete({ success: false, error: 'primary boom' });
      })
      .mockImplementationOnce(async ({ provider, onData, onComplete }) => {
        executedProviders.push(provider);
        onData('recovered');
        onComplete({ success: true });
      });

    const out = await runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    });

    expect(out.usedFallback).toBe(true);
    expect(out.fallbackProvider).toMatchObject({ id: 'opencode-nvidia-nim' });
    expect(out.fallbackProvider.apiKey).toBe('nvapi-test-key');
    expect(executedProviders).toHaveLength(1);
    expect(executedProviders[0].apiKey).toBe('nvapi-test-key');
    expect(status.markUnavailable).toHaveBeenCalledWith('primary-cli', expect.any(Object));
  });

  it('does not turn a successful fallback into a failure when noteFallbackHandled itself throws (best-effort suppression)', async () => {
    mockToolkitWithFallback();
    autoFixer.noteFallbackHandled.mockImplementation(() => {
      throw new Error('autoFixer is offline');
    });

    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'primary boom' });
    });
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('still works');
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    });

    // Fallback ran and returned its result — the suppression failure was
    // logged but did not surface as a rejection.
    expect(out.text).toBe('still works');
    expect(out.usedFallback).toBe(true);
  });

  it('routes USAGE_LIMIT failures through markUsageLimit (parses wait time)', async () => {
    const status = mockToolkitWithFallback();
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: "You've hit your usage limit. Try again in 5 hours" });
    });
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('recovered');
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    });

    expect(status.markUsageLimit).toHaveBeenCalledWith('primary-cli', expect.objectContaining({
      waitTime: expect.any(String),
    }));
    expect(status.markUnavailable).not.toHaveBeenCalled();
  });

  it('picks policy-compatible fallbacks for concurrent failures', async () => {
    const status = mockToolkitWithFallback();
    autoFixer.noteFallbackHandled.mockImplementation(() => {});
    status.getFallbackProvider.mockImplementation((_id, _providers, _vision, _context, { allowedModes }) => ({
      provider: allowedModes.includes('cli') ? primaryCli : fallbackApi,
      source: 'provider',
    }));

    const { promise: providerRead, resolve: releaseProviderRead } = Promise.withResolvers();
    providers.getAllProviders.mockReturnValue(providerRead);
    let primaryFailed = 0;
    const allPrimaryFailed = Promise.withResolvers();
    runner.executeApiRun.mockImplementation(async ({ provider, onComplete }) => {
      onComplete(provider.id === primaryApi.id
        ? { success: false, error: 'Primary failed' }
        : { success: true });
      if (provider.id === primaryApi.id && ++primaryFailed === 3) allPrimaryFailed.resolve();
    });
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

    const calls = ['any-text', ['tui', 'api', 'cli'], 'direct-api'].map((callerPolicy) =>
      runPromptThroughProvider({ provider: primaryApi, callerPolicy, prompt: 'p', source: 'test' })
    );
    const outcomes = Promise.allSettled(calls);
    // Hold the first lookup open while every primary failure reaches the shared lookup.
    await allPrimaryFailed.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseProviderRead({ activeProvider: null, providers: [primaryApi, primaryCli, fallbackApi] });

    expect(await outcomes).toEqual([primaryCli, primaryCli, fallbackApi].map((provider) => ({
      status: 'fulfilled',
      value: expect.objectContaining({ usedFallback: true, fallbackProvider: expect.objectContaining({ id: provider.id }) }),
    })));
    expect(status.getFallbackProvider).toHaveBeenCalledTimes(2);
  });

  it('coalesces a 10-concurrent-failure storm into one provider-map read + one mark-unavailable', async () => {
    // Acceptance for [coalesce-fallback-provider-failure-storm]: when a
    // stuck provider has N simultaneous in-flight calls, the per-provider
    // mark-and-pick (getAllProviders + markUnavailable) must run ONCE for
    // the whole storm — not once per failing call — while every call still
    // recovers via its own fallback run.
    const status = mockToolkitWithFallback();
    // clearAllMocks() resets call history but NOT mockImplementation, so a
    // throwing noteFallbackHandled impl set by an earlier test would leak in
    // here as best-effort-suppressed stderr. Reset it to a clean no-op.
    autoFixer.noteFallbackHandled.mockImplementation(() => {});

    // Gate the provider-map read so the first failure's mark-and-pick stays
    // in-flight long enough for all 10 failures to pile onto it. Without
    // this hold the first could settle before later calls reach their catch,
    // defeating the coalescing the test means to assert.
    let releaseGetAll;
    const getAllGate = new Promise((resolve) => { releaseGetAll = resolve; });
    providers.getAllProviders.mockReturnValue(
      getAllGate.then(() => ({ activeProvider: null, providers: [primaryCli, primaryApi, fallbackApi] }))
    );

    let primaryFailed = 0;
    const allPrimaryFailed = Promise.withResolvers();
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, error: 'storm boom' });
      if (++primaryFailed === 10) allPrimaryFailed.resolve();
    });
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('fallback content');
      onComplete({ success: true });
    });

    const calls = Array.from({ length: 10 }, () => runPromptThroughProvider({
      provider: primaryCli,
      prompt: 'p',
      source: 'test',
    }));

    // Let every call fail its primary run and register on the shared
    // in-flight mark-and-pick, THEN release the gated read.
    await allPrimaryFailed.promise;
    await new Promise((r) => setTimeout(r, 0));
    releaseGetAll();

    const results = await Promise.all(calls);

    // Every call recovered through its own fallback run.
    expect(results).toHaveLength(10);
    for (const out of results) {
      expect(out.text).toBe('fallback content');
      expect(out.usedFallback).toBe(true);
    }
    expect(runner.executeApiRun).toHaveBeenCalledTimes(10);

    // ...but the storm read the provider map and benched the provider once.
    expect(providers.getAllProviders).toHaveBeenCalledTimes(1);
    expect(status.getFallbackProvider).toHaveBeenCalledTimes(1);
    expect(status.markUnavailable).toHaveBeenCalledTimes(1);
  });
});
