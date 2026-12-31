import { buildVendorSpawnConfig } from '../../lib/provider/providerVendors.js';
import { PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE } from '../../lib/agent/agentExecutionProfiles.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { probeCodexModelsViaAppServer } from '../../lib/aiToolkit/internal/codexModelListProbe.js';
import { probeGrokModelCatalog } from '../../lib/grokModelCatalog.js';
import { getExecutionOptionCapabilities, prepareExecutionOptions } from '../../lib/provider/providerExecutionOptions.js';
import { buildCliArgs } from '../../lib/cliProviderArgs.js';
import { buildTuiInvocation } from '../../lib/tuiHandshake.js';
import { buildTuiShellLaunch } from '../../lib/tuiShellLaunch.js';
import { resolveExecutionOptions } from '../../lib/executionOptions.js';
import { executionOptionsSchema } from '../../lib/aiToolkit/internal/executionOptionsValidation.js';
import { applyTaskGenerationOverrides } from '../../lib/taskGenerationOverrides.js';

vi.mock('../../lib/aiToolkit/internal/codexModelListProbe.js', () => ({ probeCodexModelsViaAppServer: vi.fn() }));
vi.mock('../../lib/grokModelCatalog.js', () => ({ probeGrokModelCatalog: vi.fn() }));
const model = 'example-model';
const provider = { id: 'codex', command: 'codex', type: 'cli', codexAuthMode: 'chatgpt', defaultModel: model };

beforeEach(() => {
  vi.clearAllMocks();
  probeCodexModelsViaAppServer.mockResolvedValue({ accountType: 'chatgpt', requirements: null, config: {}, models: [{ id: model, serviceTiers: [{ id: 'fast' }] }] });
});

describe('execution options at dispatch', () => {
  it('preserves defaults without a runtime probe or new argv', async () => {
    const prepared = await prepareExecutionOptions(provider, model);
    expect(prepared.provider).toBe(provider);
    expect(prepared.attribution.requested).toEqual({});
    expect(probeCodexModelsViaAppServer).not.toHaveBeenCalled();
    expect(buildCliArgs(prepared.provider).join(' ')).not.toContain('service_tier');
    const interactive = buildTuiInvocation({ ...prepared.provider, type: 'tui' }, model);
    expect(interactive.args).not.toContain('features.fast_mode=false');
    expect(interactive.args).not.toContain('features.ultrafast_mode=false');
  });

  it.each([
    ['an API key login', {}, { accountType: 'apikey' }],
    ['another model provider', {}, { config: { model_provider: 'example' } }],
    ['a forced API login', {}, { config: { forced_login_method: 'api' } }],
    ['a gateway', { gatewayBacked: true }],
    ['args that pin another model', { args: ['--model', 'other-model'] }],
    ['a resumed session without a chosen model', { type: 'tui', args: ['resume', 'example-session'] }, {}, null],
  ])('refuses Fast for %s', async (_label, patch, details = {}, chosen = model) => {
    const answer = await probeCodexModelsViaAppServer();
    probeCodexModelsViaAppServer.mockResolvedValue({ ...answer, ...details });
    await expect(prepareExecutionOptions({ ...provider, codexAuthMode: undefined, ...patch }, chosen, { serviceTier: 'fast' }))
      .rejects.toMatchObject({ code: 'EXECUTION_OPTIONS_UNSUPPORTED' });
  });

  it.each([
    ['cli', 'fast', 'fast_mode'],
    ['tui', 'fast', 'fast_mode'],
    ['cli', 'ultrafast', 'ultrafast_mode'],
    ['tui', 'ultrafast', 'ultrafast_mode'],
  ])('carries a %s task’s %s speed independently of effort into verified argv', async (type, speed, feature) => {
    probeCodexModelsViaAppServer.mockResolvedValue({
      accountType: 'chatgpt', config: {}, models: [{ id: model, serviceTiers: [{ id: 'priority' }, { id: 'ultrafast' }] }],
    });
    const selected = applyTaskGenerationOverrides({ ...provider, type }, { effort: 'high', executionOptions: { serviceTier: speed } });
    const prepared = await prepareExecutionOptions(selected, model);
    const args = type === 'cli' ? buildCliArgs(prepared.provider) : buildTuiInvocation(prepared.provider, model).args;
    expect(args.filter((arg) => arg.startsWith('service_tier='))).toEqual([`service_tier="${speed}"`]);
    expect(args).toContain(`features.${feature}=true`);
    expect(args.join(' ')).toContain('model_reasoning_effort=high');
    expect(prepared.attribution).toMatchObject({ requested: { serviceTier: speed }, effective: {}, confirmation: 'requested/unconfirmed' });
    expect(provider.executionOptions).toBeUndefined();
  });

  it('carries the selected speed into the public-review recipe without changing its sandbox', async () => {
    const prepared = await prepareExecutionOptions(provider, model, { serviceTier: 'fast' });
    const { args } = buildVendorSpawnConfig(prepared.provider, { effectiveModel: model, safetyProfile: PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE });
    expect(args).toContain('service_tier="fast"');
    expect(args).toContain('workspace-write');
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('refuses stale Codex options at direct CLI and TUI boundaries for another harness', () => {
    const stale = { ...provider, id: 'claude-code', command: 'claude', executionOptions: { serviceTier: 'fast' } };
    expect(() => buildCliArgs(stale)).toThrow('unsupported by this harness');
    expect(() => buildTuiInvocation({ ...stale, type: 'tui' }, model)).toThrow('unsupported by this harness');
  });

  it('pins explicit Standard over inherited Fast, including a TUI resume', async () => {
    probeCodexModelsViaAppServer.mockResolvedValue({ accountType: 'chatgpt', config: {}, requirements: { featureRequirements: { fast_mode: false } }, models: [{ id: model, serviceTiers: [] }] });
    const prepared = await prepareExecutionOptions({ ...provider, type: 'tui', args: ['resume', 'example-session'], executionOptions: { serviceTier: 'fast' } }, model, { serviceTier: 'standard' });
    const args = buildTuiInvocation(prepared.provider, model).args;
    expect(args).toContain('service_tier="default"');
    expect(args).not.toContain('features.fast_mode=true');
    expect(args).toContain('resume');
    expect(prepared.attribution.provenance).toEqual({ serviceTier: 'run' });
  });

  it('keeps supported fallback overrides and uses the fallback default otherwise', async () => {
    const route = { ...provider, executionOptions: { serviceTier: 'standard' } };
    const context = { filterFallbackExecutionOptions: true };
    const supported = await prepareExecutionOptions(route, model, { serviceTier: 'fast' }, 'run', context);
    expect(supported.attribution).toMatchObject({
      requested: { serviceTier: 'fast' }, provenance: { serviceTier: 'run' },
    });
    probeCodexModelsViaAppServer.mockResolvedValueOnce({ accountType: 'chatgpt', config: {}, models: [{ id: model, serviceTiers: [] }] });
    const unsupported = await prepareExecutionOptions(route, model, { serviceTier: 'fast' }, 'run', context);
    expect(unsupported.attribution).toMatchObject({
      requested: { serviceTier: 'standard' }, provenance: { serviceTier: 'provider' },
    });
  });

  it('refuses conflicting provider config instead of reporting it applied', async () => {
    await expect(prepareExecutionOptions({ ...provider, args: ['-c', 'service_tier="fast"'] }, model, { serviceTier: 'standard' })).rejects.toThrow('conflicts with provider args');
  });

  it('rejects unknown options and preserves explicit Standard in precedence', () => {
    expect(executionOptionsSchema.safeParse({ arbitraryFlag: '--fast' }).success).toBe(false);
    expect(executionOptionsSchema.safeParse({ serviceTier: 'priority' }).success).toBe(false);
    expect(resolveExecutionOptions({ source: 'provider', options: { serviceTier: 'fast' } }, { source: 'task', options: { serviceTier: 'standard' } }, { source: 'run', options: {} })).toMatchObject({ requested: { serviceTier: 'standard' }, provenance: { serviceTier: 'task' } });
  });

  it.each([
    { ...provider, type: 'api' },
    { ...provider, command: 'claude' },
    { ...provider, codexAuthMode: 'api' },
  ])('drops saved speed on unsupported routes at dispatch but refuses new selections', async (route) => {
    const options = { serviceTier: 'fast' };
    const saved = { ...route, executionSelectionDefaults: options, executionOptions: options };
    Object.defineProperty(saved, 'apiKey', { value: 'fixture-key' });
    const prepared = await prepareExecutionOptions(saved, 'explicit-model', undefined, 'task');
    expect(prepared.provider).toMatchObject({ executionOptions: {}, defaultModel: model });
    expect(prepared.attribution).toMatchObject({ requested: {}, effective: {}, confirmation: 'default/unconfirmed' });
    expect(prepared.attribution).not.toHaveProperty('model');
    expect(prepared.provider.apiKey).toBe('fixture-key');
    expect(Object.keys(prepared.provider)).not.toContain('apiKey');
    expect(saved.executionOptions).toEqual(options);
    await expect(prepareExecutionOptions(route, model, options, 'selection')).rejects.toThrow('ChatGPT');
    expect(probeCodexModelsViaAppServer).not.toHaveBeenCalled();
  });

  it.each([
    ['OPENAI_BASE_URL env var', { envVars: { OPENAI_BASE_URL: 'https://api.example.com/v1' } }],
    ['splashBacked', { splashBacked: true }],
    ['llamaBacked', { llamaBacked: true }],
    ['vllmBacked', { vllmBacked: true }],
    ['sglangBacked', { sglangBacked: true }],
    ['mtplxBacked', { mtplxBacked: true }],
    ['slotstreamBacked', { slotstreamBacked: true }],
    ['customOpenaiBacked', { customOpenaiBacked: true }],
    ['non-subscription serviceId', { serviceId: 'openai' }],
  ])('refuses non-subscription Codex backend (%s) without spawning codex app-server', async (_label, patch) => {
    for (const type of ['cli', 'tui']) {
      const capabilities = await getExecutionOptionCapabilities({ ...provider, type, codexAuthMode: undefined, ...patch }, model, { fresh: true });
      expect(capabilities).toMatchObject({
        mayIgnoreUnsupported: true,
        reason: 'Speed requires a Codex CLI or TUI route explicitly authenticated with ChatGPT.',
        options: [{ key: 'serviceTier', values: [] }],
      });
    }
    expect(probeCodexModelsViaAppServer).not.toHaveBeenCalled();
  });

  it.each([
    ['launch', 'Check the configured Codex executable'],
    ['timeout', 'Retry capability inspection'],
    ['required_rpc', 'Update Codex to a compatible version'],
    ['toString', 'Refresh capabilities or update Codex'],
  ])('returns a safe capability response and refuses dispatch after a %s probe failure', async (probeFailure, action) => {
    const raw = 'synthetic private command, path and process output';
    probeCodexModelsViaAppServer.mockRejectedValue(Object.assign(new Error(raw), { probeFailure }));
    const expectedCategory = probeFailure === 'toString' ? 'unknown' : probeFailure;
    const capabilities = await getExecutionOptionCapabilities(provider, model, { fresh: true });
    expect(capabilities).toMatchObject({ probeFailure: expectedCategory, reason: expect.stringContaining(action), options: [{ values: [] }] });
    expect(JSON.stringify(capabilities)).not.toContain(raw);
    await expect(prepareExecutionOptions(provider, model, { serviceTier: 'fast' })).rejects.toMatchObject({
      code: 'EXECUTION_OPTIONS_UNSUPPORTED', probeFailure: expectedCategory, message: capabilities.reason,
    });
  });

  it.each([
    [false, 20_000, 'timeout', 1],
    [true, 12_000, 'timeout', 1],
    [true, 20_000, 'required_rpc', 1],
    [true, 20_000, 'timeout', 2],
  ])('bounds preparation probes (recovery=%s, deadline=%s, failure=%s)', async (retry, budget, probeFailure, calls) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      let attempt = 0;
      probeCodexModelsViaAppServer.mockImplementation(async (_command, _args, _provider, { timeoutMs }) => {
        attempt++;
        clock.mockReturnValue(Date.now() + (timeoutMs ?? 15_000));
        throw Object.assign(new Error('synthetic private path'), { probeFailure, probeStage: attempt === 1 ? 'initialize' : 'account/read' });
      });
      const context = retry ? { codexProbeDeadline: Date.now() + budget, reserveCodexProbeRetry: () => true } : {};
      const error = await prepareExecutionOptions(provider, model, { serviceTier: 'fast' }, 'run', context).catch(reason => reason);
      expect(error).toMatchObject({ code: 'EXECUTION_OPTIONS_UNSUPPORTED', probeFailure });
      expect(error.message).not.toContain('synthetic private path');
      if (probeFailure === 'timeout') expect(error.probeStage).toBe(calls === 2 ? 'account/read' : 'initialize');
      else expect(error).not.toHaveProperty('probeStage');
      expect(probeCodexModelsViaAppServer).toHaveBeenCalledTimes(calls);
      if (calls === 2) expect(probeCodexModelsViaAppServer.mock.calls[1][3].timeoutMs).toBe(5_000);
    } finally {
      clock.mockRestore();
    }
  });

  it('checks Ultrafast availability separately from Fast and honors managed requirements', async () => {
    const details = {
      accountType: 'chatgpt', config: {}, models: [{ id: model, serviceTiers: [{ id: 'priority' }, { id: 'ultrafast' }] }],
    };
    probeCodexModelsViaAppServer.mockResolvedValue(details);
    const options = () => getExecutionOptionCapabilities(provider, model, { fresh: true });
    expect((await options()).options[0].values).toEqual(['standard', 'fast', 'ultrafast']);
    probeCodexModelsViaAppServer.mockResolvedValue({
      ...details, requirements: { featureRequirements: { fast_mode: false } },
    });
    expect((await options()).options[0].values).toEqual(['standard', 'ultrafast']);
    probeCodexModelsViaAppServer.mockResolvedValue({
      ...details, requirements: { featureRequirements: { ultrafast_mode: false } },
    });
    expect((await options()).options[0].values).toEqual(['standard', 'fast']);
    await expect(prepareExecutionOptions(provider, model, { serviceTier: 'ultrafast' }, 'selection')).rejects.toThrow('unsupported');
  });

  it('does not treat an old runtime or unadvertised model as Fast capable', async () => {
    probeCodexModelsViaAppServer.mockResolvedValue({ accountType: 'chatgpt', config: {}, models: [{ id: model }] });
    await expect(prepareExecutionOptions(provider, model, { serviceTier: 'fast' }, 'selection')).rejects.toThrow('did not advertise');
    probeCodexModelsViaAppServer.mockResolvedValue({ accountType: 'chatgpt', config: {}, models: [{ id: model, serviceTiers: [] }] });
    const prepared = await prepareExecutionOptions(provider, model, { serviceTier: 'fast' }, 'task');
    expect(prepared.provider.executionOptions).toEqual({});
    expect(buildCliArgs(prepared.provider)).not.toContain('service_tier="fast"');
    const capabilities = await getExecutionOptionCapabilities(provider, model);
    expect(capabilities.options[0].values).toEqual(['standard']);
    expect(capabilities).not.toHaveProperty('probeFailure');
  });
});

describe('grok execution speed', () => {
  const grokModel = 'grok-4.7';
  const grokProvider = { id: 'grok-cli', command: 'grok', type: 'cli', defaultModel: grokModel };
  const catalog = {
    ids: ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-code-fast-1'],
    defaultModel: 'grok-4.7-build-fast',
  };

  beforeEach(() => {
    probeGrokModelCatalog.mockResolvedValue(catalog);
  });

  it('refuses Grok Ultrafast at selection and omits it from dispatch', async () => {
    const executionOptions = { serviceTier: 'ultrafast' };
    const capabilities = await getExecutionOptionCapabilities(grokProvider, grokModel, { fresh: true });
    expect(capabilities.options[0].values).toEqual(['standard', 'fast']);
    await expect(prepareExecutionOptions(grokProvider, grokModel, executionOptions, 'selection')).rejects.toThrow('unsupported');
    const { provider: prepared } = await prepareExecutionOptions(grokProvider, grokModel, executionOptions, 'task');
    expect(prepared.executionOptions).toEqual({});
    expect(buildCliArgs(prepared)).not.toContain('grok-4.7-build-fast');
    expect(() => buildCliArgs({ ...grokProvider, executionOptions })).toThrow('Unsupported Grok execution speed');
  });

  it('does not probe or rewrite argv when speed is unset', async () => {
    const prepared = await prepareExecutionOptions(grokProvider, grokModel);
    expect(prepared.provider).toBe(grokProvider);
    expect(probeGrokModelCatalog).not.toHaveBeenCalled();
    expect(probeCodexModelsViaAppServer).not.toHaveBeenCalled();
    const args = buildCliArgs(prepared.provider);
    expect(args).toContain(grokModel);
    expect(args.join(' ')).not.toContain('[fast=');
    expect(args).not.toContain('--fast');
    expect(args.join(' ')).not.toContain('service_tier');
  });

  it.each(['cli', 'tui'])('requests Fast as the catalog fast id on %s, keeping --effort, without a Codex flag', async (type) => {
    const prepared = await prepareExecutionOptions(
      { ...grokProvider, type, effort: 'high' },
      grokModel,
      { serviceTier: 'fast' },
    );
    const args = type === 'cli'
      ? buildCliArgs(prepared.provider)
      : buildTuiInvocation(prepared.provider, grokModel).args;
    // Grok Build 1.0.92 rejects the old `grok-4.7[fast=true]` setting as an
    // unknown model id and drops `--effort`, so Fast must be the catalog id.
    expect(args).toContain('grok-4.7-build-fast');
    expect(args.join(' ')).not.toContain('[fast=');
    expect(args).not.toContain('--fast');
    expect(args.join(' ')).not.toContain('service_tier');
    expect(prepared.provider.defaultModel).toBe(grokModel);
    expect(prepared.provider.executionOptionSupport).toMatchObject({
      modelBase: 'grok-4.7', authMode: 'grok', serviceTier: ['standard', 'fast'],
    });
    if (type === 'tui') {
      expect(args).toContain('--effort');
      expect(args).toContain('high');
      expect(args).not.toContain('grok-4.7-build-fast high');
    }
  });

  it('keeps the public-review sandbox and sends explicit Standard over an inherited Fast', async () => {
    const prepared = await prepareExecutionOptions(
      { ...grokProvider, executionOptions: { serviceTier: 'fast' } },
      grokModel,
      { serviceTier: 'standard' },
    );
    const { args } = buildVendorSpawnConfig(prepared.provider, {
      effectiveModel: grokModel,
      effort: 'high',
      safetyProfile: PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE,
    });
    expect(args).toContain(grokModel);
    expect(args).not.toContain('grok-4.7-build-fast');
    expect(args).toEqual(expect.arrayContaining(['--sandbox', 'workspace', '--permission-mode', 'acceptEdits', '--effort', 'high']));
    expect(args).not.toContain('--fast');
    expect(args.join(' ')).not.toContain('service_tier');
    expect(prepared.attribution.provenance).toEqual({ serviceTier: 'run' });
  });

  it('maps a selected flat fast id and the configured-default sentinel back to the advertised base', async () => {
    const flat = await prepareExecutionOptions(grokProvider, 'grok-4.7-build-fast', { serviceTier: 'standard' });
    expect(flat.provider.defaultModel).toBe('grok-4.7-build-fast');
    expect(buildCliArgs(flat.provider)).toContain('grok-4.7');
    expect(buildCliArgs(flat.provider)).not.toContain('grok-4.7-build-fast');

    const sentinel = await prepareExecutionOptions(
      { ...grokProvider, type: 'tui', defaultModel: 'grok-configured-default' },
      'grok-configured-default',
      { serviceTier: 'fast' },
    );
    expect(sentinel.provider.defaultModel).toBe('grok-4.7-build-fast');
    expect(sentinel.provider.executionOptionSupport.modelBase).toBe('grok-4.7');
    expect(buildTuiShellLaunch(sentinel.provider).commandLine).toContain('grok-4.7-build-fast');
    expect(buildTuiInvocation(sentinel.provider, 'grok-configured-default').args).toContain('grok-4.7-build-fast');
  });

  it('refuses a model that did not advertise a fast sibling', async () => {
    await expect(prepareExecutionOptions(grokProvider, 'grok-4.6', { serviceTier: 'fast' }, 'selection')).rejects.toThrow('did not advertise');
    await expect(prepareExecutionOptions(grokProvider, 'grok-code-fast-1', { serviceTier: 'fast' }, 'selection')).rejects.toThrow('did not advertise');
    expect(buildCliArgs({ ...grokProvider, defaultModel: 'grok-code-fast-1' })).toContain('grok-code-fast-1');
  });

  it('refuses API, gateway, bootstrap, and baked model pins without probing', async () => {
    const cases = [
      { ...grokProvider, id: 'grok', type: 'api' },
      { ...grokProvider, gatewayBacked: true },
      { ...grokProvider, credentialBootstrapId: 'boot' },
      { ...grokProvider, args: ['--model', 'grok-4.7'] },
      { ...grokProvider, args: ['grok-4.7-build-fast'] },
    ];
    for (const route of cases) {
      probeGrokModelCatalog.mockClear();
      await expect(prepareExecutionOptions(route, grokModel, { serviceTier: 'fast' }, 'selection')).rejects.toThrow(/Grok Build CLI or TUI|baked model pin/);
      expect(probeGrokModelCatalog).not.toHaveBeenCalled();
      expect(probeCodexModelsViaAppServer).not.toHaveBeenCalled();
    }
  });

  it('names a probe failure instead of treating it as a missing fast tier', async () => {
    probeGrokModelCatalog.mockResolvedValue(null);
    await expect(prepareExecutionOptions(grokProvider, grokModel, { serviceTier: 'fast' })).rejects.toThrow('could not verify');
  });

  it('refuses a tier when the launch argv already pins a model', () => {
    const pinned = {
      ...grokProvider,
      args: ['--model', 'grok-4.7'],
      executionOptions: { serviceTier: 'fast' },
      executionOptionSupport: { modelBase: 'grok-4.7' },
    };
    expect(() => buildCliArgs(pinned)).toThrow('baked model pin');
    expect(() => buildTuiInvocation({ ...pinned, type: 'tui' }, grokModel)).toThrow('baked model pin');
  });
});
