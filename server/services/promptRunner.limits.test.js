import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiProvider,
  apiRunAbsoluteTimeoutMs,
  cliProvider,
  observedWindows,
  providers,
  resolveLocalPromptBudget,
  runner,
  runPromptThroughProvider,
  toolkitState,
} from './fixtures/promptRunner.testFixtures.js';

describe('promptRunner — strictest-discriminator rejection', () => {
  it('rejects when CLI onComplete reports success: false (even with no error string)', async () => {
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false });
    });

    await expect(runPromptThroughProvider({
      provider: cliProvider(),
      prompt: 'p',
      source: 't',
    })).rejects.toThrow(/CLI execution failed/);
  });

  it('rejects when CLI onComplete reports a non-zero error', async () => {
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ error: 'codex timeout' });
    });

    await expect(runPromptThroughProvider({
      provider: cliProvider(),
      prompt: 'p',
      source: 't',
    })).rejects.toThrow(/codex timeout/);
  });

  it('treats the inherited local CLI timeout as inactivity, not a wall-clock cap', async () => {
    const provider = cliProvider({ id: 'custom-splash', command: 'claude', splashBacked: true, timeout: 900000 });
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));
    await runPromptThroughProvider({ provider, prompt: 'p', source: 'creative-visual-commission-plan' });
    expect(runner.executeCliRun).toHaveBeenCalledWith(expect.objectContaining({ timeout: 0, stallTimeoutMs: 900000 }));
    expect(runner.patchRunMetadata).toHaveBeenCalledWith('run-xyz', expect.objectContaining({ timeout: 0, stallTimeoutMs: 900000 }));
  });

  it('retains an explicit local CLI wall-clock limit', async () => {
    const provider = cliProvider({ id: 'custom-splash', command: 'claude', splashBacked: true, timeout: 900000 });
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));
    await runPromptThroughProvider({ provider, prompt: 'p', source: 'bounded-test', timeout: 120000 });
    expect(runner.executeCliRun).toHaveBeenCalledWith(expect.objectContaining({ timeout: 120000, stallTimeoutMs: 0 }));
  });

  it('retains the hosted CLI default limit', async () => {
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));
    await runPromptThroughProvider({ provider: cliProvider(), prompt: 'p', source: 'bounded-test' });
    expect(runner.executeCliRun).toHaveBeenCalledWith(expect.objectContaining({ timeout: 5000, stallTimeoutMs: 0 }));
  });

  it('rejects when API onComplete reports success: false (this is the discriminator drift fix)', async () => {
    // Before the unification, API sites only checked `error` and would
    // resolve with empty text on success: false — silently swallowing
    // soft failures. The unified runner rejects on success: false too.
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false });
    });

    await expect(runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p',
      source: 't',
    })).rejects.toThrow(/API execution failed/);
  });

  it('rejects when API onComplete reports a non-zero error', async () => {
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ error: 'upstream 500' });
    });

    await expect(runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p',
      source: 't',
    })).rejects.toThrow(/upstream 500/);
  });

  it('forwards executeCliRun rejection (e.g. ensureDir/spawn failure pre-onComplete)', async () => {
    runner.executeCliRun.mockRejectedValue(new Error('ensureDir failed'));
    await expect(runPromptThroughProvider({
      provider: cliProvider(),
      prompt: 'p',
      source: 't',
    })).rejects.toThrow(/ensureDir failed/);
  });

  it('forwards executeApiRun rejection (toolkit not initialized, etc.)', async () => {
    runner.executeApiRun.mockRejectedValue(new Error('AI Toolkit not initialized'));
    await expect(runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p',
      source: 't',
    })).rejects.toThrow(/AI Toolkit not initialized/);
  });

  it('rejects unsupported provider types up-front', async () => {
    await expect(runPromptThroughProvider({
      provider: { id: 'bogus', type: 'rpc' },
      prompt: 'p',
      source: 't',
    })).rejects.toThrow(/Unsupported provider type: rpc/);
  });

  it('rejects when provider is null or missing entirely', async () => {
    await expect(runPromptThroughProvider({
      provider: null, prompt: 'p', source: 't',
    })).rejects.toThrow(/provider is required/);
    await expect(runPromptThroughProvider({
      prompt: 'p', source: 't',
    })).rejects.toThrow(/provider is required/);
  });

  it('rejects when provider.id is missing or non-string', async () => {
    await expect(runPromptThroughProvider({
      provider: { type: 'api' }, prompt: 'p', source: 't',
    })).rejects.toThrow(/provider.id must be a non-empty string/);
    await expect(runPromptThroughProvider({
      provider: { id: '', type: 'api' }, prompt: 'p', source: 't',
    })).rejects.toThrow(/provider.id must be a non-empty string/);
  });

  it('rejects when prompt or source is missing/empty', async () => {
    await expect(runPromptThroughProvider({
      provider: apiProvider(), prompt: '', source: 't',
    })).rejects.toThrow(/prompt must be a non-empty string/);
    await expect(runPromptThroughProvider({
      provider: apiProvider(), prompt: 'p', source: '',
    })).rejects.toThrow(/source must be a non-empty string/);
  });
});

// =============================================================================
// API timeout enforcement — executeApiRun owns BOTH real deadlines: a
// re-armable no-progress bound (`timeout`) and a 30-minute absolute
// total-runtime cap (#7560). promptRunner keeps a SECONDARY backstop timer,
// armed against the ABSOLUTE bound plus API_TIMEOUT_BACKSTOP_GRACE_MS, purely
// for the pathological case where the runner (here a mock) neither throws nor
// ever calls onComplete. Verify that a stuck API run still rejects with the
// timeout error AND invokes stopRun — and, crucially, that the backstop does
// NOT fire at `timeout + grace`, which is where it used to kill healthy
// streaming runs and persist them as user cancels (#7665).
// =============================================================================

describe('promptRunner — API timeout enforcement', () => {
  it('backstop rejects with timeout error when executeApiRun never completes and calls stopRun', async () => {
    vi.useFakeTimers();
    const started = Promise.withResolvers();
    // executeApiRun hangs — never invokes onComplete or onData (as a mock it
    // has no internal timer, so only promptRunner's backstop can fire).
    runner.executeApiRun.mockImplementation(() => {
      started.resolve();
      return new Promise(() => {});
    });

    // Kick off the call and attach the rejection assertion BEFORE advancing
    // timers — otherwise the timer-driven reject lands without a handler
    // attached and vitest flags an unhandled rejection.
    const promise = runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p', source: 't',
      timeout: 5000,
    });
    const backstopMs = apiRunAbsoluteTimeoutMs(5000);
    const assertion = expect(promise).rejects.toThrow(
      new RegExp(`API execution timed out after ${backstopMs}ms`)
    );

    await started.promise;
    // Backstop fires at the ABSOLUTE bound + grace — advance past it.
    await vi.advanceTimersByTimeAsync(backstopMs + 2000 + 1);
    await assertion;

    expect(runner.stopRun).toHaveBeenCalledWith('run-xyz');
    // The runner's effective timeout is threaded through for its own internal
    // no-progress timer, unchanged — only the backstop moved.
    expect(runner.executeApiRun).toHaveBeenCalledWith(expect.objectContaining({ timeout: 5000 }));
    vi.useRealTimers();
  });

  // The regression itself. #7560 made `timeout` a bound the runner RE-ARMS on
  // every byte, so a run that streams past it is healthy, not hung. This
  // backstop kept firing at `timeout + 2s` regardless of progress and killed it
  // via `stopRun`, which the runner records as a user CANCEL — suppressing
  // `onRunFailed`, the provider bench and the fallback cascade. Sixteen NVIDIA
  // NIM nemotron runs died at exactly 302s this way (#7665).
  it('backstop does not fire at the runner\'s no-progress bound while a run is still streaming', async () => {
    vi.useFakeTimers();
    let finish;
    const started = Promise.withResolvers();
    runner.executeApiRun.mockImplementation(({ onComplete }) => {
      finish = () => onComplete({ success: true });
      started.resolve();
      return new Promise(() => {});
    });

    const promise = runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p', source: 't',
      timeout: 5000,
    });

    await started.promise;
    // Well past the old backstop deadline (5000 + 2000) and past the default
    // 300s provider bound, but nowhere near the absolute cap.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(runner.stopRun).not.toHaveBeenCalled();

    finish();
    await promise;
    expect(runner.stopRun).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('keeps an explicitly unbounded mind call open past provider and absolute defaults', async () => {
    vi.useFakeTimers();
    let finish;
    const started = Promise.withResolvers();
    runner.executeApiRun.mockImplementation(({ onComplete }) => {
      finish = () => onComplete({ success: true });
      started.resolve();
      return new Promise(() => {});
    });
    const pending = runPromptThroughProvider({ provider: apiProvider(), prompt: 'p',
      source: 'cos-persistent-mind', timeout: 0, absoluteTimeoutMs: 0 });
    await started.promise;
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(runner.executeApiRun).toHaveBeenCalledWith(expect.objectContaining({ timeout: 0, absoluteTimeoutMs: 0 }));
    expect(runner.stopRun).not.toHaveBeenCalled();
    finish();
    await pending;
    vi.useRealTimers();
  });

  it('does not call stopRun when API completes within the timeout', async () => {
    vi.useFakeTimers();
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('quick');
      onComplete({ success: true });
    });

    const promise = runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p', source: 't',
      timeout: 5000,
    });

    const out = await promise;
    expect(out.text).toBe('quick');
    // Advance time past what would have been the timeout — should not fire
    // because settle-once guards cleared the handle.
    await vi.advanceTimersByTimeAsync(10000);
    expect(runner.stopRun).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

// ── Pre-dispatch context gate (#7441) ────────────────────────────────────────
// A local daemon accepts an oversized request, emits its banner, then produces
// nothing until the wall-clock timeout fires. Refusing up front is only correct
// if it fires ONLY on a known window, so both the refusal and the two
// unknown-window regressions live here.
describe('promptRunner — context gate on the requested provider', () => {
  // ~13 tokens of prompt + the 8000-token default output reserve, against a
  // daemon whose listing declared 4096 — a request that provably cannot fit.
  const vllmCli = () => cliProvider({
    id: 'opencode-vllm',
    name: 'OpenCode vLLM',
    defaultModel: 'qwen3.8-27b',
    models: ['qwen3.8-27b'],
    vllmBacked: true,
    endpoint: 'http://127.0.0.1:18020/v1',
  });
  // ~5,000 prompt tokens on its own — over a 4096-token window with no
  // reserve arithmetic needed.
  const OVERSIZED_PROMPT = 'x'.repeat(20_000);
  const servingWindow = (tokens) => async (provider) => ({
    ...provider,
    modelContextWindows: { 'qwen3.8-27b': tokens },
  });

  // Tier-3 harness: a wider fallback the cascade can route to.
  function mockToolkitWithFallbackFor(primary) {
    const fallback = apiProvider({ id: 'fallback-api', name: 'Fallback API', defaultModel: 'fb-model' });
    const markUnavailable = vi.fn().mockResolvedValue(undefined);
    toolkitState.getAIToolkitInstance.mockReturnValue({
      services: {
        providerStatus: {
          isAvailable: vi.fn().mockReturnValue(true),
          markUnavailable,
          markUsageLimit: vi.fn().mockResolvedValue(undefined),
          getFallbackProvider: vi.fn().mockReturnValue({ provider: fallback, source: 'provider' }),
        },
      },
    });
    providers.getAllProviders.mockResolvedValue({ activeProvider: null, providers: [primary, fallback] });
    return { markUnavailable };
  }

  it('refuses before dispatch, naming both token counts, for a pinned caller', async () => {
    const status = mockToolkitWithFallbackFor(vllmCli());
    observedWindows.withObservedContextWindows.mockImplementation(servingWindow(4096));

    const rejection = await runPromptThroughProvider({
      provider: vllmCli(),
      prompt: OVERSIZED_PROMPT,
      source: 'test',
      allowFallback: false,
    }).catch((err) => err);

    // A pin opts out of ROUTING, not of health reporting — but this failure is
    // the REQUEST's, not the provider's, so the pinned path must not bench a
    // daemon that still serves smaller prompts perfectly well.
    expect(status.markUnavailable).not.toHaveBeenCalled();

    // Both numbers, because the operator's next move depends on the gap:
    // a smaller prompt, or a provider with a wider window.
    expect(rejection.message).toMatch(/known 4096-token context is below the \d+-token request budget/);
    expect(rejection.message).toContain('OpenCode vLLM (qwen3.8-27b)');
    // The whole point: no run record, no spawn, no ten-minute stall.
    expect(runner.createRun).not.toHaveBeenCalled();
    expect(runner.executeCliRun).not.toHaveBeenCalled();
  });

  // The refusal must act on what is PROVABLE. `requiredContextTokens` adds an
  // 8,000-token output reserve that most callers never asked for; refusing on
  // it would kill a 26K-token prompt to a 32K endpoint that expects three
  // sentences back and succeeds today.
  it('does not refuse on an output reserve the caller never asked for', async () => {
    observedWindows.withObservedContextWindows.mockImplementation(servingWindow(4096));
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

    // ~2,000 prompt tokens: under the 4096 window on its own, over it once the
    // default 8,000-token reserve is added.
    await runPromptThroughProvider({ provider: vllmCli(), prompt: 'x'.repeat(8_000), source: 'test' });
    expect(runner.executeCliRun).toHaveBeenCalledTimes(1);
  });

  it('honors a reserve the caller DID declare', async () => {
    observedWindows.withObservedContextWindows.mockImplementation(servingWindow(4096));

    // Same prompt, but now the caller says it needs 4,000 tokens of answer —
    // that genuinely does not fit, and it said so itself.
    const rejection = await runPromptThroughProvider({
      provider: vllmCli(),
      prompt: 'x'.repeat(8_000),
      source: 'test',
      outputReserveTokens: 4_000,
      allowFallback: false,
    }).catch((err) => err);

    expect(rejection.message).toContain('known 4096-token context is below');
    expect(runner.executeCliRun).not.toHaveBeenCalled();
  });

  it('routes an oversized request to a fallback instead of benching a healthy daemon', async () => {
    const status = mockToolkitWithFallbackFor(vllmCli());
    observedWindows.withObservedContextWindows.mockImplementation(async (provider) => (
      provider.id === 'opencode-vllm' ? (await servingWindow(4096)(provider)) : provider
    ));
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

    const out = await runPromptThroughProvider({
      provider: vllmCli(),
      prompt: OVERSIZED_PROMPT,
      source: 'test',
    });

    expect(out.usedFallback).toBe(true);
    expect(out.provider.id).toBe('fallback-api');
    // The endpoint is healthy — a smaller prompt still works there — so this
    // must not take it offline for every other caller.
    expect(status.markUnavailable).not.toHaveBeenCalled();
  });

  // #9437 made the persistent mind declare an 8,192-token reserve on every
  // wake. On a 16K local daemon that refused a ~13.5K-token prompt that fits
  // ("known 16384-token context is below the 21744-token request budget").
  // A local provider plans a window-sized reserve instead, and caps generation
  // at the same number so the answer cannot outgrow the room the gate planned.
  describe('local output reserve', () => {
    beforeEach(() => {
      vi.stubEnv('OLLAMA_CONTEXT_LENGTH', undefined);
      vi.stubEnv('OLLAMA_URL', undefined);
      vi.stubEnv('OLLAMA_HOST', undefined);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const localOllama = (extra = {}) => apiProvider({
      id: 'ollama',
      name: 'Ollama',
      defaultModel: 'qwen3.8-27b',
      models: ['qwen3.8-27b'],
      endpoint: 'http://localhost:11434/v1',
      ...extra,
    });
    // ~13,552 prompt tokens: fits 16K with a 2,048 reserve, not with 8,192.
    const HELM_SIZED_PROMPT = 'x'.repeat(13_552 * 4);

    it('dispatches a prompt that fits a 16K local window and caps max tokens at the local reserve', async () => {
      observedWindows.withObservedContextWindows.mockImplementation(servingWindow(16_384));
      runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

      await runPromptThroughProvider({
        provider: localOllama(),
        prompt: HELM_SIZED_PROMPT,
        source: 'test',
        outputReserveTokens: 8_192,
        allowFallback: false,
      });

      expect(runner.executeApiRun).toHaveBeenCalledTimes(1);
      expect(runner.executeApiRun.mock.calls[0][0].maxTokens).toBe(2_048);
    });

    it('keeps the local cap when execution options clone the provider', async () => {
      const { prepareExecutionOptions } = await import('../lib/provider/providerExecutionOptions.js');
      const api = localOllama({ numCtx: 16_384 });
      const prepared = { ...api, executionOptions: { serviceTier: 'fast' } };
      prepareExecutionOptions.mockResolvedValueOnce({
        provider: prepared,
        attribution: { requested: prepared.executionOptions },
      });
      runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

      await runPromptThroughProvider({
        provider: api,
        prompt: 'short',
        source: 'test',
        executionOptions: prepared.executionOptions,
        outputReserveTokens: 8_192,
      });

      expect(runner.executeApiRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        provider: prepared,
        maxTokens: 2_048,
      }));
    });

    it('tightens the cap to the smaller window of a busy Ollama runner', async () => {
      const { beginOllamaRun } = await import('./ollamaRunWindow.js');
      const release = vi.fn();
      const api = localOllama({ numCtx: 32_768, modelNumCtx: { 'qwen3.8-27b': 32_768 } });
      const resident = { ...api, numCtx: 4_096, modelNumCtx: { 'qwen3.8-27b': 4_096 } };
      beginOllamaRun.mockResolvedValueOnce({ provider: resident, release });
      runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

      await runPromptThroughProvider({
        provider: api,
        prompt: 'short',
        source: 'test',
        outputReserveTokens: 8_192,
      });

      expect(runner.executeApiRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        provider: resident,
        maxTokens: 1_024,
      }));
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('still refuses a local prompt that cannot fit even with the smaller reserve', async () => {
      observedWindows.withObservedContextWindows.mockImplementation(servingWindow(16_384));

      const rejection = await runPromptThroughProvider({
        provider: localOllama(),
        prompt: 'x'.repeat(15_000 * 4),
        source: 'test',
        outputReserveTokens: 8_192,
        allowFallback: false,
      }).catch((err) => err);

      expect(rejection.message).toMatch(/known 16384-token context is below the 17048-token request budget/);
      expect(runner.executeApiRun).not.toHaveBeenCalled();
    });

    it('leaves an explicit caller maxTokens alone', async () => {
      observedWindows.withObservedContextWindows.mockImplementation(servingWindow(32_768));
      runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

      await runPromptThroughProvider({
        provider: localOllama(),
        prompt: 'short',
        source: 'test',
        outputReserveTokens: 8_192,
        maxTokens: 6_000,
        allowFallback: false,
      });

      expect(runner.executeApiRun.mock.calls[0][0].maxTokens).toBe(6_000);
    });

    it('reports the prompt room a local window leaves after its reserve', async () => {
      observedWindows.withObservedContextWindows.mockImplementation(servingWindow(20_480));
      await expect(resolveLocalPromptBudget({ provider: localOllama(), outputReserveTokens: 8_192 })).resolves.toEqual({
        contextWindow: 20_480, outputReserveTokens: 2_560, maxPromptTokens: 17_920,
      });
      await expect(resolveLocalPromptBudget({
        provider: apiProvider({ id: 'cloud-api', defaultModel: 'qwen3.8-27b', endpoint: 'https://api.example.com/v1' }),
        outputReserveTokens: 8_192,
      })).resolves.toBeNull();
      observedWindows.withObservedContextWindows.mockImplementation(async (provider) => provider);
      await expect(resolveLocalPromptBudget({ provider: localOllama(), outputReserveTokens: 8_192 })).resolves.toBeNull();
    });

    it('budgets from the configured Ollama window when no observed window is available', async () => {
      vi.stubEnv('OLLAMA_CONTEXT_LENGTH', '32768');
      vi.stubEnv('OLLAMA_URL', 'http://localhost:11434');
      observedWindows.withObservedContextWindows.mockImplementation(async (provider) => provider);

      await expect(resolveLocalPromptBudget({ provider: localOllama(), outputReserveTokens: 8_192 })).resolves.toEqual({
        contextWindow: 32_768, outputReserveTokens: 4_096, maxPromptTokens: 28_672,
      });
    });

    it('keeps the declared reserve for a cloud provider', async () => {
      observedWindows.withObservedContextWindows.mockImplementation(servingWindow(16_384));

      const rejection = await runPromptThroughProvider({
        provider: apiProvider({ id: 'cloud-api', name: 'Cloud API', defaultModel: 'qwen3.8-27b', endpoint: 'https://api.example.com/v1' }),
        prompt: HELM_SIZED_PROMPT,
        source: 'test',
        outputReserveTokens: 8_192,
        allowFallback: false,
      }).catch((err) => err);

      expect(rejection.message).toMatch(/known 16384-token context is below the 21744-token request budget/);
      expect(runner.executeApiRun).not.toHaveBeenCalled();
    });
  });

  it('dispatches unchanged when nothing declared a window', async () => {
    // The default mock is the no-observation answer: a daemon that is down,
    // silent about windows, or not daemon-backed at all. Unknown must keep
    // meaning "no constraint", never "refuse".
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

    await runPromptThroughProvider({ provider: vllmCli(), prompt: 'x'.repeat(200_000), source: 'test' });
    expect(runner.executeCliRun).toHaveBeenCalledTimes(1);
  });

  it('dispatches when the known window is wide enough', async () => {
    observedWindows.withObservedContextWindows.mockImplementation(servingWindow(131_072));
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

    await runPromptThroughProvider({ provider: vllmCli(), prompt: 'small', source: 'test' });
    expect(runner.executeCliRun).toHaveBeenCalledTimes(1);
  });
});
