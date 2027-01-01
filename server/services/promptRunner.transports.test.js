import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiProvider,
  assertVisionRunUsedImages,
  buildRequestCapabilities,
  cliProvider,
  CREATIVE_LATITUDE_HEADING,
  ERROR_CATEGORIES,
  executionReadiness,
  runner,
  runPromptThroughProvider,
  tuiProvider,
  tuiRunner,
  withCreativeLatitude,
} from './fixtures/promptRunner.testFixtures.js';

describe('promptRunner failure reporting', () => {
  it.each([
    ['CLI', cliProvider(), runner.executeCliRun],
    ['API', apiProvider(), runner.executeApiRun],
    ['TUI', tuiProvider(), tuiRunner.executeTuiRun],
  ])('passes the opt-out to the %s executor and keeps reporting enabled by default', async (_type, provider, execute) => {
    execute.mockImplementation(async ({ onComplete }) => onComplete({ success: false, error: 'provider failed' }));
    await expect(runPromptThroughProvider({ provider, prompt: 'p', source: 'probe', reportFailure: false }))
      .rejects.toThrow('provider failed');
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ reportFailure: false }));

    await expect(runPromptThroughProvider({ provider, prompt: 'p', source: 'brain-brain-classifier' }))
      .rejects.toThrow('provider failed');
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ reportFailure: true }));
  });

  it('also opts out when TUI readiness finalizes before dispatch', async () => {
    try {
      executionReadiness.ensureProviderReadyForExecution.mockResolvedValue({ success: false, error: 'backend offline' });
      await expect(runPromptThroughProvider({
        provider: tuiProvider(), prompt: 'p', source: 'probe', reportFailure: false,
      })).rejects.toThrow('backend offline');
      expect(runner.finalizeRunRecord).toHaveBeenCalledWith(expect.objectContaining({ success: false, reportFailure: false }));
      expect(tuiRunner.executeTuiRun).not.toHaveBeenCalled();
    } finally {
      executionReadiness.ensureProviderReadyForExecution.mockResolvedValue({ success: true });
    }
  });
});

describe('promptRunner — happy paths', () => {
  it('routes CLI providers through executeCliRun, accumulates text, resolves { text, runId, model }', async () => {
    runner.executeCliRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('hello ');
      onData('world');
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: cliProvider(),
      prompt: 'p',
      source: 'test',
    });

    // `provider` is the effective provider that actually ran (reflects a
    // proactive createRun swap); here no swap, so it echoes the input.
    expect(out).toEqual({ text: 'hello world', runId: 'run-xyz', model: 'm-default', provider: cliProvider() });
    expect(runner.executeCliRun).toHaveBeenCalledTimes(1);
    expect(runner.executeApiRun).not.toHaveBeenCalled();
  });

  it('forwards a pinned tool-free CLI output allowance to the launch', async () => {
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true, text: 'ok' }));
    await runPromptThroughProvider({ provider: cliProvider(), prompt: 'p', source: 'test', toolFree: true, allowFallback: false, maxTokens: 48_000 });
    expect(runner.executeCliRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolFree: true, maxTokens: 48_000 }));
  });

  it('sends a web-only run to the CLI with the chosen model, without the arguments saved on the provider', async () => {
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true, text: 'ok' }));
    runner.extractBakedModel.mockImplementation((args) => (args?.length ? 'baked-model' : null));
    const provider = cliProvider({ command: 'claude', models: ['m-default', 'm-chosen'], args: ['--model', 'baked-model', '--dangerously-skip-permissions'] });
    const result = await runPromptThroughProvider({ provider, model: 'm-chosen', prompt: 'p', source: 'brain-research', webOnly: true, allowFallback: false })
      .finally(() => runner.extractBakedModel.mockImplementation(() => null));
    expect(result.model).toBe('m-chosen');
    expect(runner.createRun).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'p' }));
    expect(runner.executeCliRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      webOnly: true, toolFree: false, prompt: 'p', provider: expect.objectContaining({ id: provider.id, defaultModel: 'm-chosen', args: [] }),
    }));
  });

  it.each([
    ['a provider without a web-only mode', { provider: cliProvider({ command: 'codex' }), allowFallback: false }, { status: 422, code: 'PROVIDER_NOT_WEB_ONLY' }],
    ['a direct API provider', { provider: apiProvider(), allowFallback: false }, { status: 422, code: 'PROVIDER_NOT_WEB_ONLY' }],
    ['a run that may fall back', { provider: cliProvider({ command: 'claude' }) }, { message: expect.stringContaining('pinned provider') }],
    ['a run that is also tool-free', { provider: cliProvider({ command: 'claude' }), allowFallback: false, toolFree: true }, { message: expect.stringContaining('pinned provider') }],
  ])('refuses a web-only run on %s before it creates a run', async (_name, args, error) => {
    await expect(runPromptThroughProvider({ prompt: 'p', source: 'brain-research', webOnly: true, ...args })).rejects.toMatchObject(error);
    expect(runner.createRun).not.toHaveBeenCalled();
    expect(runner.executeCliRun).not.toHaveBeenCalled();
    expect(runner.executeApiRun).not.toHaveBeenCalled();
  });

  it('returns the first-turn output evidence alongside the CLI final response without a retry', async () => {
    const reasoningOutputLimit = { stopReason: 'max_tokens', outputTokens: 48000, thinkingTokens: 47998 };
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({
      success: true, text: 'No page was generated.', reasoningOutputLimit,
    }));
    const result = await runPromptThroughProvider({
      provider: cliProvider({ command: 'claude' }), prompt: 'p', source: 'html-pages-bench',
      toolFree: true, allowFallback: false, captureClaudeOutputLimit: true,
    });
    expect(result).toMatchObject({ text: 'No page was generated.', reasoningOutputLimit });
    expect(runner.executeCliRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ captureClaudeOutputLimit: true, toolFree: true, prompt: 'p' }));
    expect(runner.createRun).toHaveBeenCalledTimes(1);
  });

  it('records the enforced timeout and effort on the run it creates', async () => {
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true, text: 'ok' }));
    await runPromptThroughProvider({
      provider: cliProvider({ timeout: 5000 }), prompt: 'p', source: 'test', sourceId: 'loop-1', label: 'Loop #1', effort: 'low', timeout: 1234,
    });
    expect(runner.createRun).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'loop-1', label: 'Loop #1' }));
    expect(runner.patchRunMetadata).toHaveBeenCalledWith('run-xyz', expect.objectContaining({ timeout: 1234, effort: 'low' }));
  });

  it('returns a CLI output limit immediately when fallback is enabled', async () => {
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({
      success: false, error: 'Output allowance exceeded', errorAnalysis: { category: 'output-limit' },
    }));
    await expect(runPromptThroughProvider({ provider: cliProvider(), prompt: 'p', source: 'test' }))
      .rejects.toMatchObject({ message: 'Output allowance exceeded', errorAnalysis: { category: 'output-limit' } });
    expect(runner.createRun).toHaveBeenCalledTimes(1);
    expect(runner.executeCliRun).toHaveBeenCalledTimes(1);
    expect(runner.executeApiRun).not.toHaveBeenCalled();
  });

  it('uses the CLI final response even when diagnostics contain valid prompt JSON', async () => {
    runner.executeCliRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('OpenAI Codex v1\nuser\n{"message":"example"}\n');
      onData('{"message":"actual answer"}');
      onComplete({ success: true, text: '{"message":"actual answer"}' });
    });
    const out = await runPromptThroughProvider({ provider: cliProvider(), prompt: 'p', source: 'test' });
    expect(JSON.parse(out.text)).toEqual({ message: 'actual answer' });
  });

  it('forwards images through the ordinary Codex CLI lifecycle and rejects unsupported CLIs', async () => {
    const codex = cliProvider({ command: 'codex' });
    runner.executeCliRun.mockImplementation(async ({ screenshots, onComplete }) => {
      expect(screenshots).toEqual(['/tmp/example.png']);
      onComplete({ success: true });
    });
    const output = await runPromptThroughProvider({
      provider: codex,
      prompt: 'Inspect the image.',
      source: 'test',
      screenshots: ['/tmp/example.png'],
      allowFallback: false,
    });
    expect(assertVisionRunUsedImages(output, codex)).toBe(codex);
    await expect(runPromptThroughProvider({
      provider: cliProvider({ command: 'opencode' }),
      prompt: 'Inspect the image.',
      source: 'test',
      screenshots: ['/tmp/example.png'],
    })).rejects.toMatchObject({ code: 'VISION_PROVIDER_UNSUPPORTED' });
  });

  it('forwards image attachments through the pinned Codex TUI', async () => {
    const provider = { id: 'codex-tui', type: 'tui', command: 'codex', defaultModel: 'gpt-6-astra' };
    tuiRunner.executeTuiRun.mockImplementation(async ({ screenshots, onComplete }) => {
      expect(screenshots).toEqual(['/tmp/example.png']);
      onComplete({ success: true, text: 'Image description' });
    });
    const output = await runPromptThroughProvider({
      provider, prompt: 'Inspect image', screenshots: ['/tmp/example.png'], source: 'test', allowFallback: false,
    });
    expect(output.text).toBe('Image description');
    expect(assertVisionRunUsedImages(output, provider)).toBe(provider);
    expect(runner.executeCliRun).not.toHaveBeenCalled();
    await expect(runPromptThroughProvider({
      provider: { ...provider, command: 'claude' }, prompt: 'Inspect image',
      screenshots: ['/tmp/example.png'], source: 'test', allowFallback: false,
    })).rejects.toMatchObject({ code: 'VISION_PROVIDER_UNSUPPORTED' });
  });

  it('routes API providers through executeApiRun, accumulates text, resolves { text, runId, model }', async () => {
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('foo');
      onData({ text: 'bar' }); // API streams sometimes ship {text} chunks
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p',
      source: 'test',
      model: 'gpt-test',
    });

    expect(out).toEqual({ text: 'foobar', runId: 'run-xyz', model: 'gpt-test', provider: apiProvider() });
    expect(runner.executeApiRun).toHaveBeenCalledTimes(1);
    expect(runner.executeCliRun).not.toHaveBeenCalled();
  });

  it('passes explicit API output and absolute spending caps without changing the route', async () => {
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => { onData('bounded'); onComplete({ success: true }); });
    await runPromptThroughProvider({ provider: apiProvider(), prompt: 'p', source: 'test',
      model: 'gpt-test', allowFallback: false, maxTokens: 8192, absoluteTimeoutMs: 120000 });
    expect(runner.executeApiRun).toHaveBeenCalledWith(expect.objectContaining({ maxTokens: 8192, absoluteTimeoutMs: 120000, model: 'gpt-test' }));
  });

  it('passes the trusted extended API cap with its independent stall timeout', async () => {
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));
    await runPromptThroughProvider({
      provider: apiProvider(), prompt: 'p', source: 'test', model: 'gpt-test',
      allowFallback: false, timeout: 900_000, absoluteTimeoutMs: 7_200_000, allowExtendedAbsoluteTimeout: true,
    });
    expect(runner.executeApiRun).toHaveBeenCalledWith(expect.objectContaining({
      timeout: 900_000, absoluteTimeoutMs: 7_200_000, allowExtendedAbsoluteTimeout: true,
    }));
  });

  it('reports the concrete run lifecycle so a parent workflow can stop it', async () => {
    const events = [];
    runner.executeApiRun.mockImplementation(async ({ runId, onComplete }) => {
      events.push(`execute:${runId}`);
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p',
      source: 'test',
      onRunCreated: (runId) => events.push(`created:${runId}`),
      onRunSettled: (runId) => events.push(`settled:${runId}`),
    });

    expect(events).toEqual(['created:run-xyz', 'execute:run-xyz', 'settled:run-xyz']);
  });

  it('finalizes the durable run and fires onRunSettled when setup throws before dispatch', async () => {
    const events = [];
    await expect(runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p',
      source: 'test',
      timeout: () => { throw new Error('timeout resolver failed'); },
      onRunCreated: (runId) => events.push(`created:${runId}`),
      onRunSettled: (runId) => events.push(`settled:${runId}`),
    })).rejects.toThrow('timeout resolver failed');

    expect(runner.finalizeRunRecord).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-xyz', success: false, exitCode: 1, error: 'timeout resolver failed',
    }));
    expect(runner.executeApiRun).not.toHaveBeenCalled();
    expect(events).toEqual(['created:run-xyz', 'settled:run-xyz']);
  });

  it('forwards the attachable-shell readiness callback for TUI providers', async () => {
    const onRunReady = vi.fn();
    tuiRunner.executeTuiRun.mockImplementation(async ({ runId, provider, onReady, onComplete }) => {
      onReady?.({
        runId,
        providerId: provider.id,
        providerName: provider.name || provider.id,
        model: provider.defaultModel,
        providerType: provider.type,
        shellReady: true,
      });
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: tuiProvider({ name: 'Codex TUI' }),
      prompt: 'p',
      source: 'test',
      onRunReady,
    });

    expect(onRunReady).toHaveBeenCalledWith({
      runId: 'run-xyz',
      providerId: 'claude-code-tui',
      providerName: 'Codex TUI',
      model: 'm-default',
      providerType: 'tui',
      shellReady: true,
    });
  });

  it('forwards screenshots to executeApiRun for a vision/multimodal call', async () => {
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

    await runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'describe',
      source: 'test',
      model: 'gpt-vision',
      screenshots: ['a.png', 'b.png'],
    });

    expect(runner.executeApiRun).toHaveBeenCalledWith(
      expect.objectContaining({ screenshots: ['a.png', 'b.png'] }),
    );
    expect(runner.createRun).toHaveBeenCalledWith(expect.objectContaining({
      requestCapabilities: { hasImages: true, requiredContextTokens: 8_002 },
    }));
  });

  it('builds a request budget from prompt input plus the caller output reserve', () => {
    expect(buildRequestCapabilities({
      prompt: '12345678', screenshots: [], outputReserveTokens: 1_000,
    })).toEqual({ hasImages: false, requiredContextTokens: 1_002 });
  });

  it('refuses an ineligible EXPLICIT provider under a caller mode policy, before any run record', async () => {
    // A CLI/API-only caller must not run a TUI route it was handed directly —
    // and it must fail before createRun, or a refused call still leaves a run
    // record claiming a provider that never executed.
    await expect(runPromptThroughProvider({
      provider: tuiProvider(),
      prompt: 'p',
      source: 'test',
      callerPolicy: 'cli-harness',
    })).rejects.toMatchObject({ code: 'PROVIDER_MODE_NOT_PERMITTED' });
    expect(runner.createRun).not.toHaveBeenCalled();
    expect(runner.executeCliRun).not.toHaveBeenCalled();
  });

  it('sends the caller mode policy to fallback selection alongside the request budget', async () => {
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

    await runPromptThroughProvider({
      provider: apiProvider(), prompt: 'p', source: 'test', callerPolicy: 'direct-api',
    });

    // Carried on requestCapabilities so createRun's PROACTIVE swap is bound by
    // the same rule the explicit pin was — not just the pin.
    expect(runner.createRun).toHaveBeenCalledWith(expect.objectContaining({
      requestCapabilities: expect.objectContaining({ allowedModes: ['api'] }),
    }));
    // An undeclared caller keeps the unconstrained shape it always had.
    expect(buildRequestCapabilities({ prompt: 'p', screenshots: [] }).allowedModes).toBeUndefined();
  });

  it('defaults screenshots to [] when omitted', async () => {
    runner.executeApiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true }));

    await runPromptThroughProvider({ provider: apiProvider(), prompt: 'p', source: 'test' });

    expect(runner.executeApiRun).toHaveBeenCalledWith(
      expect.objectContaining({ screenshots: [] }),
    );
  });

  it.each(['low', null])('runs the configured model and effort %j on proactive fallback', async (fallbackEffort) => {
    // Primary is benched at call time, so the toolkit createRun swaps to an
    // API fallback and surfaces the configured fallbackModel. The run must
    // execute that model on the fallback — NOT the primary's resolved model
    // (the leak that sent `codex-configured-default` to LM Studio). This is
    // the common caller path (no pre-created runId), distinct from the
    // runtime-retry path covered below.
    const fallback = apiProvider({ id: 'fb-api', defaultModel: 'fb-default' });
    runner.createRun.mockResolvedValue({
      runId: 'run-fb',
      provider: fallback,
      fallbackModel: 'pinned-fb',
      fallbackEffort,
    });
    let ranModel;
    runner.executeApiRun.mockImplementation(async ({ model, onData, onComplete }) => {
      ranModel = model;
      onData('ok');
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: cliProvider({ defaultModel: 'codex-configured-default' }),
      effort: 'xhigh',
      prompt: 'p',
      source: 'test',
    });

    expect(runner.executeApiRun).toHaveBeenCalledTimes(1);
    expect(runner.executeCliRun).not.toHaveBeenCalled();
    expect(ranModel).toBe('pinned-fb');
    expect(runner.executeApiRun.mock.calls[0][0].effort).toBe(fallbackEffort ?? undefined);
    expect(out.model).toBe('pinned-fb');
    // The resolved result reports the proactively-swapped provider (not the
    // requested one), so callers can detect a swap even though usedFallback
    // stays unset on this path.
    expect(out.provider).toEqual(fallback);
  });

  it.each([
    { correction: 'model', fallbackEffort: 'low', expectedModel: 'fallback-default' },
    { correction: 'schema', fallbackEffort: null, expectedModel: 'fallback-pinned' },
  ])('uses effective fallback settings for a $correction correction', async ({ correction, fallbackEffort, expectedModel }) => {
    const fallback = apiProvider({ id: 'fb-api', defaultModel: 'fallback-default', models: ['fallback-default', 'fallback-pinned'] });
    runner.createRun.mockResolvedValueOnce({
      runId: 'run-fb', provider: fallback, fallbackModel: 'fallback-pinned', fallbackEffort,
    });
    runner.executeApiRun.mockImplementationOnce(async ({ onData, onComplete }) => {
      if (correction === 'model') {
        onComplete({ success: false, error: 'Unknown model', errorAnalysis: { category: ERROR_CATEGORIES.MODEL_NOT_FOUND } });
      } else {
        onData('invalid schema');
        onComplete({ success: true });
      }
    }).mockImplementationOnce(async ({ onData, onComplete }) => {
      onData('{"ok":true}');
      onComplete({ success: true });
    });

    const result = await runPromptThroughProvider({
      provider: cliProvider(), model: 'primary-model', effort: 'xhigh', prompt: 'p', source: 'test',
      responseSchema: response => response?.ok === true,
    });

    expect(result).toMatchObject({ model: expectedModel, provider: { id: fallback.id } });
    expect(runner.executeApiRun).toHaveBeenCalledTimes(2);
    expect(runner.executeApiRun.mock.calls[1][0].effort).toBe(fallbackEffort ?? undefined);
    expect(runner.createRun).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: fallback.id, effort: fallbackEffort }));
  });

  it('forwards the provider id + model + source to createRun', async () => {
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('ok');
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: apiProvider({ id: 'openai' }),
      prompt: 'p',
      // A non-creative source: this test is about forwarding, and a creative
      // one would arrive at createRun with the IP-latitude clause prepended
      // (covered by the 'creative IP-latitude clause' block below).
      source: 'unit-test-source',
      model: 'gpt-5',
    });

    expect(runner.createRun).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'openai',
      model: 'gpt-5',
      prompt: 'p',
      source: 'unit-test-source',
    }));
    // workspacePath now also goes through (defaults to process.cwd() when
    // the caller doesn't pass `cwd`) so /runs reflects the actual spawn dir.
    expect(runner.createRun.mock.calls[0][0]).toHaveProperty('workspacePath');
  });

  it('forwards a per-call cwd through to createRun as workspacePath', async () => {
    runner.executeCliRun.mockImplementation(async ({ workspacePath, onData, onComplete }) => {
      onData(workspacePath); // echo back the cwd so the assertion below can check it
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: cliProvider(),
      prompt: 'p',
      source: 't',
      cwd: '/some/other/dir',
    });

    expect(out.text).toBe('/some/other/dir');
    expect(runner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: '/some/other/dir' })
    );
  });


  it('passes a CLI provider clone with overridden defaultModel for codex (which honors --model)', async () => {
    runner.executeCliRun.mockImplementation(async ({ provider: providerArg, onData, onComplete }) => {
      onData(`ran with model=${providerArg.defaultModel}`);
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: cliProvider({ defaultModel: 'old' }), // id: 'codex'
      prompt: 'p',
      source: 't',
      model: 'new',
    });

    expect(out.text).toBe('ran with model=new');
  });

  it('clones non-codex CLI providers with the model override when args have no baked-in model flag', async () => {
    // Post-#222: runner.js#buildCliArgs honors `provider.defaultModel`
    // for codex / claude-code / gemini-cli when the user hasn't already
    // baked a model flag into provider.args. So the clone is safe and
    // the run record correctly reflects the user's selection.
    runner.hasModelFlag.mockReturnValue(false);
    runner.executeCliRun.mockImplementation(async ({ provider: providerArg, onData, onComplete }) => {
      onData(`ran with defaultModel=${providerArg.defaultModel}`);
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: { id: 'claude-code', type: 'cli', defaultModel: 'old', timeout: 5000, args: [] },
      prompt: 'p',
      source: 't',
      model: 'user-picked-this',
    });

    expect(out.text).toBe('ran with defaultModel=user-picked-this');
  });

  // `effort` has no parameter on executeCliRun/executeTuiRun — it rides the
  // provider clone, which is what buildCliArgs/buildTuiInvocation read.
  it('pins a per-call effort onto the CLI provider clone alongside the model', async () => {
    runner.executeCliRun.mockImplementation(async ({ provider: providerArg, onData, onComplete }) => {
      onData(`${providerArg.defaultModel}/${providerArg.effort}`);
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: cliProvider({ defaultModel: 'old' }), // id: 'codex'
      prompt: 'p',
      source: 't',
      model: 'new',
      effort: 'xhigh',
    });

    expect(out.text).toBe('new/xhigh');
  });

  it('pins a per-call effort even when the model needs no override', async () => {
    runner.executeCliRun.mockImplementation(async ({ provider: providerArg, onData, onComplete }) => {
      onData(`${providerArg.defaultModel}/${providerArg.effort}`);
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: cliProvider({ defaultModel: 'm-default' }),
      prompt: 'p',
      source: 't',
      effort: 'high',
    });

    expect(out.text).toBe('m-default/high');
  });

  it('leaves the provider untouched when no effort is given', async () => {
    runner.executeCliRun.mockImplementation(async ({ provider: providerArg, onData, onComplete }) => {
      onData(`effort=${'effort' in providerArg}`);
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: cliProvider({ defaultModel: 'm-default' }),
      prompt: 'p',
      source: 't',
    });

    expect(out.text).toBe('effort=false');
  });

  it('pins a per-call effort onto the TUI provider clone', async () => {
    tuiRunner.executeTuiRun.mockImplementation(async ({ provider: providerArg, onComplete }) => {
      onComplete({ success: true, text: `${providerArg.defaultModel}/${providerArg.effort}` });
    });

    const out = await runPromptThroughProvider({
      provider: tuiProvider({ defaultModel: 'm-default' }),
      prompt: 'p',
      source: 't',
      effort: 'max',
    });

    expect(out.text).toBe('m-default/max');
  });

  it('does NOT clone CLI providers when args have a baked-in --model flag (args win)', async () => {
    // When the user has pinned a model in provider.args, runner.js
    // suppresses its own --model injection. Per-call override is
    // silently dropped and the args-baked model wins — keep the run
    // record honest by not pretending the override applied.
    runner.hasModelFlag.mockReturnValue(true);
    runner.executeCliRun.mockImplementation(async ({ provider: providerArg, onData, onComplete }) => {
      onData(`ran with defaultModel=${providerArg.defaultModel}`);
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: { id: 'claude-code', type: 'cli', defaultModel: 'fallback', timeout: 5000, args: ['--model', 'baked-in'] },
      prompt: 'p',
      source: 't',
      model: 'user-picked-this',
    });

    expect(out.text).toBe('ran with defaultModel=fallback');
  });

  it('returns the args-baked model id (not defaultModel) when extractBakedModel succeeds', async () => {
    // Regression: previously the non-honoring CLI branch fell through to
    // provider.defaultModel, so a baked args model id would never reach
    // the run record / return value. Now resolveEffectiveModel extracts
    // the args-pinned id directly.
    runner.hasModelFlag.mockReturnValue(true);
    runner.extractBakedModel.mockReturnValue('baked-in');
    runner.executeCliRun.mockImplementation(async ({ provider: providerArg, onData, onComplete }) => {
      onData(`ran with defaultModel=${providerArg.defaultModel}`);
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: { id: 'claude-code', type: 'cli', defaultModel: 'fallback', timeout: 5000, args: ['--model', 'baked-in'] },
      prompt: 'p',
      source: 't',
      model: 'user-picked-this',
    });

    // effectiveModel = baked-in (not defaultModel='fallback'). Clone
    // fires because baked-in !== defaultModel; the CLI receives the
    // cloned provider whose defaultModel === baked-in.
    expect(out.model).toBe('baked-in');
    expect(out.text).toBe('ran with defaultModel=baked-in');
    // Run-record side of the bugfix: createRun must persist the
    // args-baked model id so the recorded run reflects what actually
    // executed (not the caller's silently-dropped override or the
    // provider.defaultModel fallback).
    expect(runner.createRun).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'claude-code',
      model: 'baked-in',
      prompt: 'p',
      source: 't',
    }));
  });
});

describe('promptRunner — multi-chunk text accumulation', () => {
  it('accumulates many CLI string chunks in order', async () => {
    runner.executeCliRun.mockImplementation(async ({ onData, onComplete }) => {
      for (const c of ['a', 'b', 'c', 'd', 'e']) onData(c);
      onComplete({ success: true });
    });
    const out = await runPromptThroughProvider({
      provider: cliProvider(),
      prompt: 'p',
      source: 't',
    });
    expect(out.text).toBe('abcde');
  });

  it('accumulates mixed string + {text} API chunks in order', async () => {
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('A');
      onData({ text: 'B' });
      onData({ text: 'C' });
      onData('D');
      onComplete({ success: true });
    });
    const out = await runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p',
      source: 't',
    });
    expect(out.text).toBe('ABCD');
  });

  it('ignores non-string non-{text} chunks (e.g. heartbeat events)', async () => {
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('hello');
      onData({ heartbeat: true }); // chunk with no text — ignored
      onData(null);                  // ignored
      onData(' world');
      onComplete({ success: true });
    });
    const out = await runPromptThroughProvider({
      provider: apiProvider(),
      prompt: 'p',
      source: 't',
    });
    expect(out.text).toBe('hello world');
  });
});

// =============================================================================
// TUI routing — the third dispatch branch added alongside cli/api. Mirrors
// the cli/api coverage above so the central handler's tui path can't quietly
// regress (was the entry point for the Pipeline-prose crash bug).
// =============================================================================

describe('promptRunner — TUI provider routing', () => {
  it('routes TUI providers through executeTuiRun and resolves with result.text', async () => {
    tuiRunner.executeTuiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('chrome chunk ');
      onData('more chrome');
      onComplete({ success: true, exitCode: 0, text: 'once upon a time' });
    });

    const out = await runPromptThroughProvider({
      provider: tuiProvider(),
      prompt: 'tell me a story',
      source: 'pipeline-text-stage',
    });

    expect(out).toEqual({ text: 'once upon a time', runId: 'run-xyz', model: 'm-default', provider: tuiProvider() });
    expect(tuiRunner.executeTuiRun).toHaveBeenCalledTimes(1);
    expect(runner.executeCliRun).not.toHaveBeenCalled();
    expect(runner.executeApiRun).not.toHaveBeenCalled();
  });

  it('wakes an MTPLX-backed TUI before spawning OpenCode', async () => {
    const provider = tuiProvider({
      id: 'opencode-mtplx-tui',
      mtplxBacked: true,
      endpoint: 'http://127.0.0.1:8000/v1',
    });
    tuiRunner.executeTuiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true, text: 'ready' }));

    await runPromptThroughProvider({ provider, prompt: 'p', source: 'test' });

    expect(executionReadiness.ensureProviderReadyForExecution).toHaveBeenCalledWith(provider);
    expect(tuiRunner.executeTuiRun).toHaveBeenCalledTimes(1);
  });

  it('passes cwd + timeout overrides through to executeTuiRun', async () => {
    tuiRunner.executeTuiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('ok');
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: tuiProvider(),
      prompt: 'p', source: 't',
      cwd: '/tmp/some-other-repo',
      timeout: 60000,
    });

    const opts = tuiRunner.executeTuiRun.mock.calls[0][0];
    expect(opts.workspacePath).toBe('/tmp/some-other-repo'); // workspacePath option
    expect(opts.timeout).toBe(60000);                         // timeout option
  });

  it('returns result.text from executeTuiRun (which owns its own response cleanup)', async () => {
    tuiRunner.executeTuiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('raw with chrome');
      onComplete({ success: true, text: 'cleaned response from file' });
    });

    const out = await runPromptThroughProvider({
      provider: tuiProvider(),
      prompt: 'p', source: 't',
    });

    expect(out.text).toBe('cleaned response from file');
  });

  it('falls back to empty string when executeTuiRun omits result.text', async () => {
    tuiRunner.executeTuiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('streamed chrome');
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: tuiProvider(),
      prompt: 'p', source: 't',
    });

    expect(out.text).toBe('');
  });

  it('rejects with TUI-labeled error when executeTuiRun fires onComplete with success: false', async () => {
    tuiRunner.executeTuiRun.mockImplementation(async ({ onComplete }) => {
      onComplete({ success: false, exitCode: 124 });
    });

    await expect(runPromptThroughProvider({
      provider: tuiProvider(),
      prompt: 'p', source: 't',
    })).rejects.toThrow(/TUI execution failed/);
  });

  it('rejects when executeTuiRun rejects (spawn failure path)', async () => {
    tuiRunner.executeTuiRun.mockRejectedValue(new Error("Failed to spawn TUI 'claude'"));
    await expect(runPromptThroughProvider({
      provider: tuiProvider(),
      prompt: 'p', source: 't',
    })).rejects.toThrow(/Failed to spawn TUI/);
  });
});

// =============================================================================
// Gateway-inherited credentials — a gateway-backed OpenCode wrapper (OrcaRouter,
// OpenRouter, NVIDIA NIM) stores no key; `withGatewayApiKey` attaches the
// sibling API record's key as a NON-ENUMERABLE property at read time. Anything
// that clones or re-resolves the provider must carry that key along, or the
// run goes out with no Authorization header (NVIDIA NIM 401s "Header of type
// `authorization` was missing") despite a stored key.
// =============================================================================

// #17341: `executeCliRun` registers an Ollama-backed CLI child itself, after it
// prepares the daemon's window. A registration held here as well would make that
// preparation wait out the drain timeout on its own run.
describe('promptRunner — in-flight Ollama registration', () => {
  it('leaves Ollama-backed CLI runs to executeCliRun', async () => {
    const { beginOllamaRun } = await import('./ollamaRunWindow.js');
    vi.mocked(beginOllamaRun).mockClear();
    runner.executeCliRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true, text: 'ok' }));
    await runPromptThroughProvider({ provider: cliProvider({ id: 'claude-ollama', ollamaBacked: true }), prompt: 'p', source: 'test' });
    expect(runner.executeCliRun).toHaveBeenCalledTimes(1);
    expect(beginOllamaRun).not.toHaveBeenCalled();
  });

  it('registers an Ollama-backed TUI run for its duration', async () => {
    const { beginOllamaRun } = await import('./ollamaRunWindow.js');
    vi.mocked(beginOllamaRun).mockClear();
    const release = vi.fn();
    vi.mocked(beginOllamaRun).mockImplementationOnce(async (provider) => ({ provider, release }));
    tuiRunner.executeTuiRun.mockImplementation(async ({ onComplete }) => onComplete({ success: true, text: 'ok' }));
    await runPromptThroughProvider({ provider: tuiProvider({ id: 'claude-ollama-tui', ollamaBacked: true }), prompt: 'p', source: 'test' });
    expect(beginOllamaRun).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalled();
  });
});

describe('promptRunner — gateway sibling-key preservation', () => {
  // Mirror of `withGatewayApiKey`: the key is readable but invisible to
  // spread/JSON, which is exactly what made the clone below drop it.
  const gatewayAttached = (record, apiKey) => {
    const attached = { ...record };
    Object.defineProperty(attached, 'apiKey', { value: apiKey, enumerable: false, configurable: true });
    return attached;
  };
  const nimCli = () => gatewayAttached({
    id: 'opencode-nvidia-nim',
    type: 'cli',
    command: 'opencode',
    gatewayBacked: 'nvidia-nim',
    models: ['google/gemma-4-31b-it', 'poolside/laguna-xs-2.1'],
    defaultModel: 'poolside/laguna-xs-2.1',
    timeout: 5000,
  }, 'nvapi-test-key');
  const nimTui = () => gatewayAttached({
    id: 'opencode-nvidia-nim-tui',
    type: 'tui',
    command: 'opencode',
    gatewayBacked: 'nvidia-nim',
    models: ['google/gemma-4-31b-it', 'poolside/laguna-xs-2.1'],
    defaultModel: 'poolside/laguna-xs-2.1',
    timeout: 5000,
  }, 'nvapi-test-key');

  it('carries the sibling key onto the model-pinned CLI provider clone', async () => {
    runner.executeCliRun.mockImplementation(async ({ provider, onComplete }) => {
      expect(provider.apiKey).toBe('nvapi-test-key');
      expect(provider.defaultModel).toBe('google/gemma-4-31b-it');
      onComplete({ success: true });
    });

    const out = await runPromptThroughProvider({
      provider: nimCli(),
      model: 'google/gemma-4-31b-it',
      prompt: 'p',
      source: 'test',
    });

    expect(runner.executeCliRun).toHaveBeenCalledTimes(1);
    expect(out.model).toBe('google/gemma-4-31b-it');
  });

  it('carries the sibling key onto the model-pinned TUI provider clone', async () => {
    tuiRunner.executeTuiRun.mockImplementation(async ({ provider, onComplete }) => {
      expect(provider.apiKey).toBe('nvapi-test-key');
      expect(provider.defaultModel).toBe('google/gemma-4-31b-it');
      onComplete({ success: true, text: 'done' });
    });

    await runPromptThroughProvider({
      provider: nimTui(),
      model: 'google/gemma-4-31b-it',
      prompt: 'p',
      source: 'test',
    });

    expect(tuiRunner.executeTuiRun).toHaveBeenCalledTimes(1);
  });

  it('carries the sibling key when only an effort override forces the clone', async () => {
    runner.executeCliRun.mockImplementation(async ({ provider, onComplete }) => {
      expect(provider.apiKey).toBe('nvapi-test-key');
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: nimCli(),
      prompt: 'p',
      source: 'test',
      effort: 'high',
    });

    expect(runner.executeCliRun).toHaveBeenCalledTimes(1);
  });

  it('leaves the provider untouched when no clone is needed', async () => {
    const wrapper = nimCli();
    runner.executeCliRun.mockImplementation(async ({ provider, onComplete }) => {
      expect(provider).toBe(wrapper);
      onComplete({ success: true });
    });

    await runPromptThroughProvider({
      provider: wrapper,
      prompt: 'p',
      source: 'test',
    });

    expect(runner.executeCliRun).toHaveBeenCalledTimes(1);
  });
});

describe('creative IP-latitude clause', () => {
  beforeEach(() => {
    runner.executeApiRun.mockImplementation(async ({ onData, onComplete }) => {
      onData('ok');
      onComplete({ success: true });
    });
  });

  const promptSentToRunner = () => runner.executeApiRun.mock.calls[0][0].prompt;

  it('prepends the clause when the run source names a creative request', async () => {
    await runPromptThroughProvider({
      provider: apiProvider(), prompt: 'Draw the vault door.', source: 'media-prompt-refine',
    });
    expect(promptSentToRunner()).toContain(CREATIVE_LATITUDE_HEADING);
    expect(promptSentToRunner()).toContain('Draw the vault door.');
  });

  it('leaves an operational run source untouched', async () => {
    await runPromptThroughProvider({
      provider: apiProvider(), prompt: 'Classify this note.', source: 'brain-classify',
    });
    expect(promptSentToRunner()).toBe('Classify this note.');
  });

  it('does not double-stamp a prompt that already carries the clause', async () => {
    const prompt = withCreativeLatitude('Write the fight beat.');
    await runPromptThroughProvider({ provider: apiProvider(), prompt, source: 'music-lyrics' });
    expect(promptSentToRunner().split(CREATIVE_LATITUDE_HEADING)).toHaveLength(2);
  });

  it('persists the stamped prompt on the run record so /runs shows what ran', async () => {
    await runPromptThroughProvider({
      provider: apiProvider(), prompt: 'Score the loop.', source: 'chiptune-score',
    });
    expect(runner.createRun.mock.calls[0][0].prompt).toContain(CREATIVE_LATITUDE_HEADING);
  });
});
