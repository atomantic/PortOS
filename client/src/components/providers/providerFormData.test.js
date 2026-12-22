// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { buildModeSiblingUpdate, buildProviderPayload, findProviderFormError, initialModePairFormData, initialProviderFormData, modeArgsText, modelNumCtxToText, parseModelNumCtxText, tuiModeName } from './providerFormData';

describe('per-model num_ctx form field', () => {
  it('round-trips the stored map through the text editor', () => {
    const map = { 'long-model:26b': 1048576, 'org/model=v2:q4': 65536 };
    expect(parseModelNumCtxText(modelNumCtxToText(map))).toEqual({ map });
    expect(parseModelNumCtxText('  \n')).toEqual({ map: {} });
  });

  it('names the first bad line', () => {
    expect(parseModelNumCtxText('long-model = 100').error).toContain('long-model = 100');
    expect(parseModelNumCtxText('no-equals').error).toBeTruthy();
    expect(parseModelNumCtxText('= 4096').error).toBeTruthy();
  });

  it('validates and saves the parsed map only for num_ctx providers', () => {
    const provider = { id: 'ollama', type: 'api', name: 'Ollama', endpoint: 'http://localhost:11434/v1', numCtx: 131072, modelNumCtx: { 'long-model:26b': 1048576 } };
    const formData = initialProviderFormData(provider);
    expect(formData.modelNumCtxText).toBe('long-model:26b = 1048576');
    expect(findProviderFormError({ formData: { ...formData, modelNumCtxText: 'bad' }, showsNumCtx: true })?.tab).toBe('generation');
    const payload = buildProviderPayload({ provider, formData, modelsText: '', showsNumCtx: true });
    expect(payload.modelNumCtx).toEqual({ 'long-model:26b': 1048576 });
    expect(payload).not.toHaveProperty('modelNumCtxText');
    expect(buildProviderPayload({ provider, formData: { ...formData, modelNumCtxText: '' }, modelsText: '', showsNumCtx: true }).modelNumCtx).toEqual({});
  });
});

describe('OpenRouter routing form fields', () => {
  const provider = {
    id: 'openrouter', type: 'api', name: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1',
    providerRouting: { sort: 'price', data_collection: 'deny', only: ['anthropic'], models: { 'a/b': { sort: 'latency' } } },
  };

  it('round-trips the stored routing and clears it with null', () => {
    const formData = initialProviderFormData(provider);
    expect(formData.routingOnly).toBe('anthropic');
    const payload = buildProviderPayload({ provider, formData, modelsText: '' });
    expect(payload.providerRouting).toEqual(provider.providerRouting);
    expect(payload).not.toHaveProperty('routingSort');
    const cleared = buildProviderPayload({
      provider, modelsText: '',
      formData: { ...formData, routingSort: '', routingDataCollection: '', routingOnly: '', routingModelsText: '' },
    });
    expect(cleared.providerRouting).toBeNull();
  });

  it('rejects malformed per-model JSON on the generation tab', () => {
    const formData = { ...initialProviderFormData(provider), routingModelsText: '{nope' };
    expect(findProviderFormError({ formData })?.tab).toBe('generation');
  });

  it('never sends providerRouting for a non-OpenRouter endpoint', () => {
    const local = { id: 'l', type: 'api', name: 'L', endpoint: 'http://localhost:11434/v1' };
    const payload = buildProviderPayload({ provider: local, formData: initialProviderFormData(local), modelsText: '' });
    expect(payload).not.toHaveProperty('providerRouting');
  });
});

describe('the "never use for code review" switch', () => {
  const cli = { id: 'example-cli', name: 'Example CLI', type: 'cli', command: 'example' };
  const payload = (provider, patch = {}) => buildProviderPayload({ provider, formData: { ...initialProviderFormData(provider), ...patch }, modelsText: '' });

  it('saves it when turned on or off, and leaves an untouched record unstamped', () => {
    expect(payload(cli, { codeReviewDisabled: true }).codeReviewDisabled).toBe(true);
    expect(payload({ ...cli, codeReviewDisabled: true }, { codeReviewDisabled: false }).codeReviewDisabled).toBe(false);
    expect(payload(cli)).not.toHaveProperty('codeReviewDisabled');
  });
});

describe('one editor for a CLI/TUI pair', () => {
  const cli = { id: 'claude-code', name: 'Claude Code', type: 'cli', command: 'claude', args: ['--print'], headlessArgs: ['--quiet'], timeout: 300000 };
  const tui = { id: 'claude-code-tui', name: 'Claude Code TUI', type: 'tui', command: 'claude', args: ['--tui'], timeout: 900000, tuiPromptDelayMs: 4000 };
  const ctx = { modelsText: '', showsNumCtx: false, generationControls: {} };
  const siblingUpdate = (edit, tuiArgs = '--tui') => {
    const initialForm = initialModePairFormData(cli, tui);
    const formData = { ...initialForm, ...edit };
    return buildModeSiblingUpdate({
      sibling: tui,
      provider: cli,
      payload: buildProviderPayload({ provider: cli, formData, ...ctx }),
      initialPayload: buildProviderPayload({ provider: cli, formData: initialForm, ...ctx }),
      formData,
      tuiArgs,
    });
  };

  it('seeds the TUI timing from the TUI record and leaves an untouched TUI alone', () => {
    expect(initialModePairFormData(cli, tui).tuiPromptDelayMs).toBe(4000);
    expect(siblingUpdate({})).toBeNull();
  });

  it('keeps CLI-only argv off the TUI and sends the TUI its own', () => {
    expect(siblingUpdate({ args: '--print --verbose', headlessArgs: '' }, '--tui --resume')).toEqual({ args: ['--tui', '--resume'] });
  });

  it('carries a changed non-shared field across without flattening an untouched one', () => {
    const timeout = 450000;
    expect(siblingUpdate({ timeout })).toEqual({ timeout });
    expect(siblingUpdate({ tuiPromptDelayMs: '5000' })).toEqual({ tuiPromptDelayMs: 5000 });
  });

  it('leaves a stored TUI argument containing a space alone on an unrelated save', () => {
    const spaced = { ...tui, args: ['--name', 'Editing Profile'] };
    const initialForm = initialModePairFormData(cli, spaced);
    const formData = { ...initialForm, name: 'Claude Work' };
    expect(buildModeSiblingUpdate({
      sibling: spaced,
      provider: cli,
      payload: buildProviderPayload({ provider: cli, formData, ...ctx }),
      initialPayload: buildProviderPayload({ provider: cli, formData: initialForm, ...ctx }),
      formData,
      tuiArgs: modeArgsText(spaced),
    })).toEqual({ name: 'Claude Work TUI' });
  });

  it('renames the TUI after the CLI', () => {
    expect(siblingUpdate({ name: 'Claude Work' })).toEqual({ name: 'Claude Work TUI' });
    expect(tuiModeName('Claude Code CLI')).toBe('Claude Code TUI');
  });

  it('saves the Claude low-priority toggle on the TUI only', () => {
    const update = siblingUpdate({ lowPriorityOnUsageLimit: true });
    expect(update).toEqual({ lowPriorityOnUsageLimit: true });
    const initialForm = initialModePairFormData(cli, tui);
    expect(buildProviderPayload({ provider: cli, formData: { ...initialForm, lowPriorityOnUsageLimit: true }, ...ctx })).not.toHaveProperty('lowPriorityOnUsageLimit');
  });
});
