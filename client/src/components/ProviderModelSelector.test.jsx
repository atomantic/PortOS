import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// The tool-use annotation unions the server's authoritative capability list into
// the client id regex, so the picker fetches it whenever `highlightToolUse` is on.
const getToolUseModels = vi.fn();
vi.mock('../services/apiLocalLlm', () => ({ getToolUseModels: (...a) => getToolUseModels(...a) }));

vi.mock('../services/apiCore.js', () => ({ request: vi.fn().mockResolvedValue({ options: [] }) }));
vi.mock('../services/apiProviders.js', async (importOriginal) => ({
  ...await importOriginal(),
  getProviders: vi.fn().mockResolvedValue({ providers: [] }),
}));

import { request } from '../services/apiCore.js';
import { getProviders } from '../services/apiProviders.js';
import ProviderModelSelector from './ProviderModelSelector';
import { __resetToolUseModelIdsCache } from '../hooks/useToolUseModelIds.js';
import { __resetProviderCatalogCache } from '../hooks/useProviderCatalog.js';
import SHIPPED_PROVIDERS from '../../../data.reference/providers.json';
import { selectableModelsForProvider } from '../lib/providers/providerModels.js';
import { COMPOSE_OPTION_VALUE, providerModeSelectionPolicy } from '../lib/providers/providerSelection.js';

// The preset-first select ends in a "Custom combination…" action entry
// (#7566); these assertions are about the PRESET rows, so drop it.
const presetOptions = (select) => [...select.querySelectorAll('option')].filter((o) => o.value !== COMPOSE_OPTION_VALUE);

const PROVIDERS = [
  { id: 'p1', name: 'Provider One' },
  { id: 'p2', name: 'Provider Two' },
];

function renderSelector(props = {}) {
  return render(
    <ProviderModelSelector
      providers={PROVIDERS}
      selectedProviderId="p1"
      selectedModel="m1"
      availableModels={['m1', 'm2']}
      onProviderChange={() => {}}
      onModelChange={() => {}}
      {...props}
    />
  );
}

describe('ProviderModelSelector', () => {
  it.each(['inkling2-mini', 'unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_M'])('shows one Splash option and preserves the %s pin', (selectedModel) => {
    const models = ['unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_M', 'inkling2-mini'];
    renderSelector({ providers: [{ id: 'splash', name: 'Splash', splashBacked: true, models, enabled: true }],
      selectedProviderId: 'splash', availableModels: models, selectedModel });
    const select = screen.getByRole('combobox', { name: 'Model' });
    expect(within(select).getAllByRole('option').map(option => option.textContent)).toEqual(['inkling2-mini']);
    expect(select).toHaveValue(selectedModel);
  });

  it('saves speed as a real provider reference for legacy consumers and restores their model and effort pins', async () => {
    const preset = { id: 'selection-example', name: 'Fast requested', type: 'cli', command: 'codex', executionSourceProviderId: 'codex', executionOptions: { serviceTier: 'fast' }, executionSelectionOptions: { serviceTier: 'fast' } };
    request.mockImplementation(async (_url, options) => options?.method === 'POST' ? preset : { options: [{ key: 'serviceTier', label: 'Speed', values: ['standard', 'fast'] }] });
    const onProviderChange = vi.fn();
    const onModelChange = vi.fn();
    const onEffortChange = vi.fn();
    const props = { providers: [{ id: 'codex', name: 'Codex', type: 'cli', command: 'codex', executionOptionKeys: ['serviceTier'] }], selectedProviderId: 'codex', selectedModel: 'm1', effort: 'high', onProviderChange, onModelChange, onEffortChange };
    let view;
    await act(async () => { view = renderSelector(props); });
    await act(async () => { fireEvent.change(screen.getByLabelText('Speed'), { target: { value: 'fast' } }); });
    expect(onProviderChange).toHaveBeenCalledWith(preset.id);
    expect(request).toHaveBeenCalledWith(expect.stringContaining('/execution-options/selection'), expect.objectContaining({ body: JSON.stringify({ model: 'm1', executionOptions: { serviceTier: 'fast' } }) }));
    await act(async () => { view.rerender(<ProviderModelSelector {...props} selectedProviderId={preset.id} availableModels={['m1']} />); });
    expect(onModelChange).toHaveBeenLastCalledWith('m1');
    expect(onEffortChange).toHaveBeenLastCalledWith('high');
    expect(screen.getByLabelText('Speed').value).toBe('fast');
    request.mockResolvedValue({ options: [] });
  });

  describe('pending execution selection saves', () => {
    const providers = [
      { id: 'codex', name: 'Codex', type: 'cli', command: 'codex', executionOptionKeys: ['serviceTier'] },
      { id: 'other', name: 'Other' },
    ];
    const preset = { id: 'selection-pending', name: 'Fast selection', type: 'cli', command: 'codex', executionSourceProviderId: 'codex', executionOptions: { serviceTier: 'fast' } };
    const catalog = {
      harnesses: [{ id: 'codex', label: 'Codex', modes: ['cli'], enabled: true, executionOptionKeys: ['serviceTier'] }],
      services: [{ slug: 'openai', label: 'OpenAI', enabled: true, credentialVia: 'stored', catalog: { models: ['m1', 'm2'] } }],
      bootstraps: [], compatibility: { codex: ['openai'] }, effortLevels: { codex: ['low', 'high'] },
      effortLevelsByModel: {}, presets: providers,
    };

    beforeEach(() => {
      __resetProviderCatalogCache();
      request.mockReset();
    });
    afterEach(() => { request.mockReset().mockResolvedValue({ options: [] }); });

    async function startSave(action = 'speed') {
      let finish;
      const saved = new Promise((resolve) => { finish = resolve; });
      request.mockImplementation((url, options) => {
        if (options?.method === 'POST') return saved;
        return Promise.resolve(url === '/providers/catalog' ? catalog : { options: [{ key: 'serviceTier', label: 'Speed', values: ['standard', 'fast'] }] });
      });
      const handlers = { onProviderChange: vi.fn(), onModelChange: vi.fn(), onEffortChange: vi.fn() };
      const props = { providers, selectedProviderId: 'codex', selectedModel: 'm1', effort: 'high', availableModels: ['m1', 'm2'], ...handlers };
      let view;
      await act(async () => { view = renderSelector(props); });
      if (action === 'compose') {
        fireEvent.change(screen.getByLabelText('Provider'), { target: { value: COMPOSE_OPTION_VALUE } });
        const dialog = within(await screen.findByRole('dialog'));
        await waitFor(() => expect(dialog.getByLabelText('Harness').disabled).toBe(false));
        fireEvent.change(dialog.getByLabelText('Harness'), { target: { value: 'codex' } });
        fireEvent.change(dialog.getByLabelText('Method'), { target: { value: 'cli' } });
        await act(async () => { fireEvent.change(dialog.getByLabelText('Service'), { target: { value: 'openai' } }); });
        await act(async () => { fireEvent.change(dialog.getByLabelText('Model'), { target: { value: 'm1' } }); });
        await act(async () => { fireEvent.change(dialog.getByLabelText('Speed'), { target: { value: 'fast' } }); });
        await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Use once' })); });
      } else await act(async () => { fireEvent.change(screen.getByLabelText('Speed'), { target: { value: 'fast' } }); });
      expect(request).toHaveBeenCalledWith(expect.stringContaining('/execution-options/selection'), expect.objectContaining({ method: 'POST' }));
      return { ...handlers, props, ...view, finish: () => act(async () => { finish(preset); await saved; }) };
    }

    it.each([
      ['provider', { selectedProviderId: 'other' }],
      ['model', { selectedModel: 'm2' }],
      ['effort', { effort: 'low' }],
    ])('preserves an external %s edit made while saving speed', async (_field, changed) => {
      const { props, rerender, finish, onProviderChange, onModelChange, onEffortChange } = await startSave();
      rerender(<ProviderModelSelector {...props} {...changed} />);
      await finish();
      expect(onProviderChange).not.toHaveBeenCalled();
      expect(onModelChange).not.toHaveBeenCalled();
      expect(onEffortChange).not.toHaveBeenCalled();
      expect(screen.getByLabelText('Provider').value).toBe(changed.selectedProviderId || props.selectedProviderId);
    });

    it.each([
      ['Model', 'm2', 'onModelChange'],
      ['Thinking effort', 'low', 'onEffortChange'],
    ])('preserves a newer %s pick before the caller reflects it', async (label, value, callback) => {
      const run = await startSave();
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
      expect(run[callback]).toHaveBeenCalledWith(value);
      await run.finish();
      expect(run.onProviderChange).not.toHaveBeenCalled();
    });

    it('preserves a provider chosen while a composed execution selection is saving', async () => {
      const run = await startSave('compose');
      fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'other' } });
      await run.finish();
      expect(run.onProviderChange.mock.calls).toEqual([['other']]);
      expect(run.onModelChange).not.toHaveBeenCalled();
      expect(run.onEffortChange).not.toHaveBeenCalled();
    });

    it.each(['speed', 'compose'])('does not select a saved %s route after unmount', async (action) => {
      const run = await startSave(action);
      run.unmount();
      await run.finish();
      expect(run.onProviderChange).not.toHaveBeenCalled();
      expect(run.onModelChange).not.toHaveBeenCalled();
      expect(run.onEffortChange).not.toHaveBeenCalled();
    });
  });

  it('alphabetizes string and named model options without changing the selected model or catalog', () => {
    const models = Object.freeze(['Zulu', { id: 'z-id', name: 'alpha' }, 'Beta']);
    const onModelChange = vi.fn();
    renderSelector({ availableModels: models, selectedModel: 'Beta', emptyModelOption: 'Default model', onModelChange });
    const select = screen.getByRole('combobox', { name: 'Model' });
    expect([...select.options].map(option => option.textContent)).toEqual(['Default model', 'alpha', 'Beta', 'Zulu']);
    expect(select.value).toBe('Beta');
    expect(onModelChange).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: 'z-id' } });
    expect(onModelChange).toHaveBeenCalledWith('z-id');
  });

  it('shows inherited provider, model and effort without writing overrides on mount', async () => {
    const onProviderChange = vi.fn();
    const onModelChange = vi.fn();
    const onEffortChange = vi.fn();
    await act(async () => { renderSelector({
      providers: [{ id: 'codex', name: 'Codex', type: 'cli', command: 'codex', defaultModel: 'gpt-5', effort: 'high' }],
      selectedProviderId: '', effectiveProviderId: 'codex', selectedModel: '',
      availableModels: ['gpt-5'], emptyProviderOption: 'Auto', emptyModelOption: 'Default model',
      effort: '', onProviderChange, onModelChange, onEffortChange,
    }); });
    expect(screen.getByRole('option', { name: 'Auto — Codex' }).selected).toBe(true);
    expect(screen.getByRole('option', { name: 'Default model — gpt-5' }).selected).toBe(true);
    expect(screen.getByRole('option', { name: 'Default effort — high' }).selected).toBe(true);
    expect(onProviderChange).not.toHaveBeenCalled();
    expect(onModelChange).not.toHaveBeenCalled();
    expect(onEffortChange).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('combobox', { name: 'Thinking effort' }), { target: { value: 'low' } });
    expect(onEffortChange).toHaveBeenCalledWith('low');
  });

  it('lets a required form pin a default omitted from the catalog without changing it on mount', () => {
    const onModelChange = vi.fn();
    const props = {
      providers: [{ id: 'codex', name: 'Codex', defaultModel: 'gpt-6-astra' }],
      selectedProviderId: 'codex', selectedModel: '',
      availableModels: ['another-model'], emptyModelOption: 'Select a model', includeDefaultModel: true,
      onModelChange,
    };
    const { rerender } = renderSelector(props);
    const select = screen.getByRole('combobox', { name: 'Model' });
    expect(select.value).toBe('');
    expect(onModelChange).not.toHaveBeenCalled();
    expect(screen.getByRole('option', { name: 'gpt-6-astra', exact: true }).disabled).toBe(false);
    fireEvent.change(select, { target: { value: 'gpt-6-astra' } });
    expect(onModelChange).toHaveBeenCalledWith('gpt-6-astra');
    rerender(<ProviderModelSelector {...props} selectedModel="gpt-6-astra" onProviderChange={() => {}} />);
    expect(select.value).toBe('gpt-6-astra');
  });

  it('does not duplicate catalog defaults or offer a policy-disallowed default', () => {
    const props = {
      providers: [{ id: 'p1', defaultModel: 'm1' }], selectedProviderId: 'p1',
      selectedModel: '', availableModels: [{ id: 'm1', name: 'Model One' }], includeDefaultModel: true,
      emptyModelOption: 'Default model', onProviderChange: () => {}, onModelChange: () => {},
    };
    const { rerender } = renderSelector(props);
    expect(screen.getAllByRole('option').filter(option => option.value === 'm1')).toHaveLength(1);
    rerender(<ProviderModelSelector {...props} availableModels={['m2']}
      selectionPolicy={{ model: model => model !== 'm1' }} />);
    expect(screen.getAllByRole('option').some(option => option.value === 'm1')).toBe(false);
  });

  it('preserves caller-filtered catalogs unless the form opts into default pins', () => {
    renderSelector({ providers: [{ id: 'p1', defaultModel: 'text-only' }], availableModels: ['vision-model'], selectedModel: '' });
    expect(screen.getAllByRole('option').some(option => option.value === 'text-only')).toBe(false);
  });

  it('renders only the provider options by default (no empty sentinel)', () => {
    renderSelector();
    const options = screen.getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Provider One', 'Provider Two', 'Custom combination…', 'm1', 'm2']);
  });

  it('keeps both execution modes independently selectable when the settings page groups their card', () => {
    const onProviderChange = vi.fn();
    const executionModes = [{ id: 'example-cli', type: 'cli' }, { id: 'example-tui', type: 'tui' }];
    renderSelector({ providers: [
      { id: 'example-cli', name: 'Example CLI', type: 'cli', enabled: true, executionModes },
      { id: 'example-tui', name: 'Example TUI', type: 'tui', enabled: true, executionModes },
    ], selectedProviderId: 'example-cli', onProviderChange });
    const select = screen.getByRole('combobox', { name: 'Provider' });
    expect(presetOptions(select).map(option => [option.value, option.textContent])).toEqual([
      ['example-cli', 'Example CLI'], ['example-tui', 'Example TUI'],
    ]);
    fireEvent.change(select, { target: { value: 'example-tui' } });
    expect(onProviderChange).toHaveBeenCalledWith('example-tui');
  });

  it('renders every current Codex fallback choice, including GPT-6.3 Astra, GPT-6.2 Sol, and GPT-6.1 Terra', () => {
    const codexProvider = SHIPPED_PROVIDERS.providers.codex;
    const codexModels = codexProvider.models;
    expect(codexModels).toEqual(expect.arrayContaining(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-luna']));
    expect(codexProvider).toMatchObject({
      defaultModel: 'gpt-6.1-terra',
      lightModel: 'gpt-6-luna',
      mediumModel: 'gpt-6.1-terra',
      heavyModel: 'gpt-6.2-sol',
      ultraModel: 'gpt-6.3-astra',
    });
    renderSelector({
      providers: [{ id: 'codex', name: 'Codex CLI', type: 'cli', models: codexModels }],
      selectedProviderId: 'codex',
      selectedModel: codexProvider.defaultModel,
      availableModels: codexModels,
    });
    const modelSelect = screen.getAllByRole('combobox')[1];
    expect([...modelSelect.querySelectorAll('option')].map((option) => option.value)).toEqual([...codexModels].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })));
    expect(modelSelect.value).toBe('gpt-6.1-terra');
  });

  it('renders every current Antigravity fallback choice, including Gemini 4 Neon, Carbon, and Helium', () => {
    const agyProvider = SHIPPED_PROVIDERS.providers['antigravity-cli'];
    const agyModels = agyProvider.models;
    expect(agyModels).toEqual(expect.arrayContaining([
      'gemini-4-neon-medium',
      'gemini-4-neon-xhigh',
      'gemini-4-carbon-medium',
      'gemini-4-carbon-high',
      'gemini-4-hydrogen-xhigh',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'gemini-helium-medium',
    ]));
    expect(agyModels).not.toContain('gemini-pro-orchestrator-g1-pro');
    expect(agyProvider).toMatchObject({
      defaultModel: 'gemini-4-neon-medium',
      lightModel: 'gemini-helium-medium',
      mediumModel: 'gemini-4-neon-medium',
      heavyModel: 'gemini-4-neon-high',
      ultraModel: 'gemini-4-neon-xhigh',
    });
    renderSelector({
      providers: [{ id: 'antigravity-cli', name: 'Antigravity CLI', type: 'cli', models: agyModels }],
      selectedProviderId: 'antigravity-cli',
      selectedModel: 'gemini-4-neon-medium',
      availableModels: agyModels,
    });
    const modelSelect = screen.getAllByRole('combobox')[1];
    expect([...modelSelect.querySelectorAll('option')].map((option) => option.value)).toEqual([...agyModels].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })));
    expect(modelSelect.value).toBe('gemini-4-neon-medium');
  });

  it('offers Gemini 4 Neon base model with xhigh effort from shipped Antigravity catalog', () => {
    const provider = { ...SHIPPED_PROVIDERS.providers['antigravity-cli'], command: 'agy' };
    renderSelector({
      providers: [provider],
      selectedProviderId: 'antigravity-cli',
      selectedModel: 'gemini-4-neon',
      availableModels: selectableModelsForProvider(provider, provider.models),
      effort: 'xhigh',
      onEffortChange: () => {},
    });
    const modelOptions = [...screen.getByLabelText('Model').options].map((option) => option.value);
    expect(modelOptions).toContain('gemini-4-neon');
    expect(modelOptions).toContain('gemini-4-carbon');
    expect(modelOptions).toContain('gemini-pro-orchestrator-neon');
    expect(modelOptions).toContain('gemini-pro-orchestrator');
    expect(modelOptions).toContain('gemini-helium');
    expect([...screen.getByLabelText('Thinking effort').options].map((option) => option.value)).toEqual([
      '', 'low', 'medium', 'high', 'xhigh',
    ]);
    expect(screen.getByLabelText('Thinking effort').value).toBe('xhigh');
  });

  it('prepends empty options with value "" when emptyProviderOption/emptyModelOption are set', () => {
    renderSelector({ emptyProviderOption: 'Use default', emptyModelOption: 'Default model' });
    const providerSelect = screen.getAllByRole('combobox')[0];
    const firstProviderOption = providerSelect.querySelector('option');
    expect(firstProviderOption.value).toBe('');
    expect(firstProviderOption.textContent).toBe('Use default');

    const modelSelect = screen.getAllByRole('combobox')[1];
    const firstModelOption = modelSelect.querySelector('option');
    expect(firstModelOption.value).toBe('');
    expect(firstModelOption.textContent).toBe('Default model');
  });

  it('hides the model select when availableModels is empty (default)', () => {
    renderSelector({ availableModels: [] });
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
  });

  it('renders the model select even when empty if alwaysShowModel is set', () => {
    renderSelector({ availableModels: [], alwaysShowModel: true, emptyModelOption: 'Default model' });
    const combos = screen.getAllByRole('combobox');
    expect(combos).toHaveLength(2);
    expect(combos[1].querySelector('option').textContent).toBe('Default model');
  });

  it('normalizes object-shaped model entries to value/label', () => {
    renderSelector({
      availableModels: [{ id: 'mid', name: 'Pretty Name' }, { id: 'bare' }],
      selectedModel: 'mid',
    });
    const modelSelect = screen.getAllByRole('combobox')[1];
    const opts = [...modelSelect.querySelectorAll('option')];
    expect(opts.map((o) => o.value)).toEqual(['bare', 'mid']);
    // `{ id }` with no name falls back to the id as the label.
    expect(opts.map((o) => o.textContent)).toEqual(['bare', 'Pretty Name']);
  });

  it('skips nullish model entries instead of crashing (sparse/empty provider list)', () => {
    // useProviderModels can pass `[undefined]` for a provider with no models;
    // modelOption must tolerate it and the map must skip it.
    expect(() =>
      renderSelector({ availableModels: [undefined, 'm2', null], selectedModel: 'm2', alwaysShowModel: true })
    ).not.toThrow();
    const modelSelect = screen.getAllByRole('combobox')[1];
    expect([...modelSelect.querySelectorAll('option')].map((o) => o.value)).toEqual(['m2']);
  });

  it('fires onProviderChange/onModelChange with the selected value', () => {
    const onProviderChange = vi.fn();
    const onModelChange = vi.fn();
    renderSelector({ onProviderChange, onModelChange });
    const [providerSelect, modelSelect] = screen.getAllByRole('combobox');
    fireEvent.change(providerSelect, { target: { value: 'p2' } });
    expect(onProviderChange).toHaveBeenCalledWith('p2');
    fireEvent.change(modelSelect, { target: { value: 'm2' } });
    expect(onModelChange).toHaveBeenCalledWith('m2');
  });

  it('clears an inherited Codex speed override after a new preset is accepted', async () => {
    const onProviderChange = vi.fn();
    const onExecutionOptionsChange = vi.fn();
    const onModelChange = vi.fn();
    const props = {
      providers: [
        { id: 'codex', name: 'Codex', type: 'cli', command: 'codex' },
        { id: 'claude', name: 'Claude Code', type: 'tui', command: 'claude' },
      ],
      selectedProviderId: '', effectiveProviderId: 'codex', emptyProviderOption: 'Default',
      executionOptions: { serviceTier: 'standard' },
      onProviderChange, onExecutionOptionsChange, onModelChange,
    };
    let view;
    await act(async () => { view = renderSelector(props); });
    await act(async () => { fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'claude' } }); });
    expect(onProviderChange).toHaveBeenCalledExactlyOnceWith('claude');
    expect(onExecutionOptionsChange).not.toHaveBeenCalled();
    await act(async () => { view.rerender(<ProviderModelSelector {...props} selectedProviderId="claude" effectiveProviderId={undefined} />); });
    expect(onExecutionOptionsChange).toHaveBeenCalledExactlyOnceWith({});
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it('filters out disabled providers from the dropdown', () => {
    renderSelector({
      providers: [
        { id: 'p1', name: 'Provider One' },
        { id: 'p2', name: 'Provider Two', enabled: false },
        { id: 'p3', name: 'Provider Three', enabled: true },
      ],
    });
    const providerSelect = screen.getAllByRole('combobox')[0];
    const labels = presetOptions(providerSelect).map((o) => o.textContent);
    expect(labels).toEqual(['Provider One', 'Provider Three']);
  });

  it('keeps a disabled provider visible when it is the current selection', () => {
    renderSelector({
      selectedProviderId: 'p2',
      providers: [
        { id: 'p1', name: 'Provider One' },
        { id: 'p2', name: 'Provider Two', enabled: false },
      ],
    });
    const providerSelect = screen.getAllByRole('combobox')[0];
    const labels = presetOptions(providerSelect).map((o) => o.textContent);
    expect(labels).toEqual(['Provider One', 'Provider Two (disabled)']);
    expect(providerSelect).toHaveValue('p2');
    expect(screen.getByRole('option', { name: 'Provider Two (disabled)' })).toBeDisabled();
  });

  it.each([
    { providers: [{ id: 'saved', name: 'Saved provider', enabled: false }], label: 'Saved provider (disabled)' },
    { providers: [], label: 'saved (not available on this install)' },
  ])('keeps the saved preset selected for $label', async ({ providers, label }) => {
    getProviders.mockResolvedValueOnce({ providers });
    const onProviderChange = vi.fn();
    renderSelector({ selectedProviderId: 'saved', emptyProviderOption: 'Default (active provider)', onProviderChange });
    const providerSelect = screen.getByLabelText('Provider');
    expect(providerSelect).toHaveValue('saved');
    expect(await screen.findByRole('option', { name: label })).toBeDisabled();
    expect(providerSelect).toHaveValue('saved');
    expect(onProviderChange).not.toHaveBeenCalled();
    fireEvent.change(providerSelect, { target: { value: 'p2' } });
    expect(onProviderChange).toHaveBeenCalledExactlyOnceWith('p2');
  });

  it('applies one selection policy to providers, models, and effort options', async () => {
    const policy = {
      provider: (provider) => provider.id === 'local',
      model: (model) => (typeof model === 'string' ? model : model.id) === 'safe-model',
      effort: (level) => level === 'low',
    };
    await act(async () => { renderSelector({
      providers: [{ id: 'local', name: 'Local', type: 'cli', command: 'codex', models: ['gpt-5'] }, { id: 'cloud', name: 'Cloud' }],
      selectedProviderId: 'local',
      selectedModel: 'safe-model',
      availableModels: [{ id: 'safe-model', capabilities: ['chat'] }, { id: 'tool-model', capabilities: ['tools'] }],
      effort: 'low',
      onEffortChange: () => {},
      selectionPolicy: policy,
    }); });

    const [providerSelect, modelSelect, effortSelect] = screen.getAllByRole('combobox');
    expect(presetOptions(providerSelect).map((option) => option.value)).toEqual(['local']);
    expect([...modelSelect.options].map((option) => option.value)).toEqual(['safe-model']);
    expect([...effortSelect.options].map((option) => option.value)).toEqual(['', 'low']);
  });

it('keeps a saved TUI pin visible with a reason under a CLI/API-only caller policy', () => {
    // Acceptance for #6368: an ineligible saved value is never hidden and never
    // silently replaced — the user must be able to SEE what is pinned and why it
    // cannot run before choosing something else. The sibling CLI route stays a
    // separate, selectable option, so collapsing the pair would fail this too.
    renderSelector({
      providers: [
        { id: 'claude-code', name: 'Claude Code', type: 'cli' },
        { id: 'claude-code-tui', name: 'Claude Code TUI', type: 'tui' },
        { id: 'ollama', name: 'Ollama', type: 'api' },
      ],
      selectedProviderId: 'claude-code-tui',
      availableModels: [],
      selectionPolicy: providerModeSelectionPolicy('cli-harness'),
    });
    const providerSelect = screen.getAllByRole('combobox')[0];
    const options = presetOptions(providerSelect);
    // The eligible CLI route and the INELIGIBLE SAVED PIN are both offered;
    // an ineligible route nobody pinned is simply not offered at all.
    expect(options.map((option) => option.value)).toEqual(['claude-code', 'claude-code-tui']);
    expect(options.find((option) => option.value === 'claude-code').disabled).toBe(false);
    const pinned = options.find((option) => option.value === 'claude-code-tui');
    expect(pinned.disabled).toBe(true);
    expect(pinned.textContent).toMatch(/not permitted/i);
    // The select still SHOWS the saved pin rather than snapping to a legal one.
    expect(providerSelect.value).toBe('claude-code-tui');
  });

  it('keeps a disallowed saved model visible only as a disabled stale option', () => {
    renderSelector({
      providers: [{ id: 'local', name: 'Local' }],
      selectedProviderId: 'local',
      selectedModel: 'tool-model',
      availableModels: ['safe-model', 'tool-model'],
      selectionPolicy: { model: (model) => model !== 'tool-model' },
    });
    const modelSelect = screen.getAllByRole('combobox')[1];
    expect([...modelSelect.options].map((option) => option.value)).toEqual(['safe-model', 'tool-model']);
    expect(modelSelect.querySelector('option[value="tool-model"]').disabled).toBe(true);
    expect(modelSelect.querySelector('option[value="tool-model"]').textContent).toMatch(/not permitted/i);
  });

  it('keeps a saved model the provider no longer lists visible as a disabled stale option', () => {
    renderSelector({ selectedModel: 'removed-model', availableModels: ['m1', 'm2'] });
    const modelSelect = screen.getAllByRole('combobox')[1];
    expect(modelSelect.value).toBe('removed-model');
    const stale = modelSelect.querySelector('option[value="removed-model"]');
    expect(stale.disabled).toBe(true);
    expect(stale.textContent).toMatch(/not listed by provider/);
  });

  it('hides incompatible providers and models while preserving selected pins', () => {
    renderSelector({
      providers: [
        { id: 'p1', name: 'Provider One', modelHardwareCompatibility: { 'too-large': { state: 'unavailable' } } },
        { id: 'p2', name: 'Provider Two', hardwareCompatibility: { state: 'unavailable' } },
        { id: 'p3', name: 'Provider Three' },
      ],
      selectedModel: 'too-large',
      availableModels: ['too-large', 'small'],
    });
    const [providerSelect, modelSelect] = screen.getAllByRole('combobox');
    expect(presetOptions(providerSelect).map((option) => option.value)).toEqual(['p1', 'p3']);
    expect([...modelSelect.querySelectorAll('option')].map((option) => option.value)).toEqual(['small', 'too-large']);
    expect(modelSelect.querySelector('option[value="too-large"]').disabled).toBe(true);
  });

  it('stacks the selects vertically when layout="stacked"', () => {
    const { container } = renderSelector({ layout: 'stacked' });
    expect(container.firstChild.className).toContain('flex-col');
  });

  describe('highlightToolUse (agent pickers)', () => {
    const OLLAMA = [{ id: 'ollama', name: 'Ollama' }];
    const modelLabels = () =>
      [...screen.getAllByRole('combobox')[1].querySelectorAll('option')].map((o) => o.textContent);

    beforeEach(() => {
      vi.clearAllMocks();
      __resetToolUseModelIdsCache();
      // Default: the capability scan finds nothing extra, so every assertion
      // below is about the id regex unless the case says otherwise.
      getToolUseModels.mockResolvedValue({ models: [] });
    });

    const file = `local-gguf-${'a'.repeat(64)}`;
    const models = [file, `local/${file}`];
    function renderSplash(selectedModel, localLabels) {
      const provider = {
        id: 'custom-splash', name: 'Local preset', type: 'cli', command: 'claude', enabled: true,
        splashBacked: true, models, defaultModel: file, splashServing: { available: true, models, localLabels },
      };
      renderSelector({
        providers: [provider], selectedProviderId: provider.id, selectedModel, availableModels: models,
        emptyModelOption: 'Default model', highlightToolUse: true, alwaysShowModel: true,
      });
    }

    it.each(['', file, `local/${file}`])('recognizes a served Inkling GGUF and preserves the "%s" selection', async selected => {
      renderSplash(selected, { [file]: 'example/Inkling-2-Mini:Q4' });
      await waitFor(() => expect(modelLabels()).toEqual([
        'Default model — Inkling-2-Mini:Q4', 'Inkling-2-Mini:Q4 · 🔧 tool use',
      ]));
      expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue(selected);
      expect(screen.queryByText(/recognized tool-calling model/i)).not.toBeInTheDocument();
    });

    it('keeps the warning for an unknown family even when the repository owner matches', async () => {
      renderSplash('', { [file]: 'inkling/Example:Q4' });
      expect(await screen.findByText(/recognized tool-calling model/i)).toHaveTextContent('Example:Q4');
      expect(modelLabels()[1]).toBe('Example:Q4 · ⚠ no known tool use');
    });

    it('never borrows recognition from another GGUF or displays a full digest', async () => {
      renderSplash('', { [`local-gguf-${'b'.repeat(64)}`]: 'example/Inkling-2-Mini:Q4' });
      expect(await screen.findByText(/recognized tool-calling model/i)).toHaveTextContent('Local GGUF · aaaaaaaaaa');
      expect(modelLabels().join(' ')).not.toContain(file);
    });

    it('marks local model options with a tool-use indicator', async () => {
      renderSelector({
        providers: OLLAMA,
        selectedProviderId: 'ollama',
        selectedModel: 'qwen3.6:35b',
        availableModels: ['qwen3.6:35b', 'gemma3:4b'],
        highlightToolUse: true,
      });
      await waitFor(() =>
        expect(modelLabels()).toEqual(['gemma3:4b · ⚠ no known tool use', 'qwen3.6:35b · 🔧 tool use']));
    });

    it('warns when the selected LOCAL model cannot call tools', async () => {
      renderSelector({
        providers: OLLAMA,
        selectedProviderId: 'ollama',
        selectedModel: 'gemma3:4b',
        availableModels: ['qwen3.6:35b', 'gemma3:4b'],
        highlightToolUse: true,
      });
      expect(await screen.findByText(/recognized tool-calling model/i)).toBeInTheDocument();
    });

    it('warns on the provider default when the model selection is blank', async () => {
      // "Default model" (blank) isn't a no-op — the resolver runs the provider's
      // defaultModel, which here is a non-tool local model.
      renderSelector({
        providers: [{ id: 'ollama', name: 'Ollama', defaultModel: 'gemma3:4b' }],
        selectedProviderId: 'ollama',
        selectedModel: '',
        availableModels: ['qwen3.6:35b', 'gemma3:4b'],
        alwaysShowModel: true,
        emptyModelOption: 'Default model',
        highlightToolUse: true,
      });
      expect(await screen.findByText(/recognized tool-calling model/i)).toBeInTheDocument();
    });

    it('does not warn when the selected local model is tool-capable', async () => {
      renderSelector({
        providers: OLLAMA,
        selectedProviderId: 'ollama',
        selectedModel: 'qwen3.6:35b',
        availableModels: ['qwen3.6:35b', 'gemma3:4b'],
        highlightToolUse: true,
      });
      await waitFor(() => expect(getToolUseModels).toHaveBeenCalled());
      expect(screen.queryByText(/recognized tool-calling model/i)).not.toBeInTheDocument();
    });

    it('is a no-op for cloud providers (ids do not encode family)', async () => {
      renderSelector({
        providers: [{ id: 'openai', name: 'OpenAI', endpoint: 'https://api.openai.com/v1' }],
        selectedProviderId: 'openai',
        selectedModel: 'gpt-4o',
        availableModels: ['gpt-4o', 'o1'],
        highlightToolUse: true,
      });
      await waitFor(() => expect(getToolUseModels).toHaveBeenCalled());
      expect(modelLabels()).toEqual(['gpt-4o', 'o1']);
      expect(screen.queryByText(/recognized tool-calling model/i)).not.toBeInTheDocument();
    });

    it('leaves options unannotated when highlightToolUse is off (default)', () => {
      renderSelector({
        providers: OLLAMA,
        selectedProviderId: 'ollama',
        selectedModel: 'gemma3:4b',
        availableModels: ['qwen3.6:35b', 'gemma3:4b'],
      });
      expect(modelLabels()).toEqual(['gemma3:4b', 'qwen3.6:35b']);
      expect(screen.queryByText(/recognized tool-calling model/i)).not.toBeInTheDocument();
      // An unannotated picker must not pay for the capability scan either.
      expect(getToolUseModels).not.toHaveBeenCalled();
    });

    it('trusts the server over the id regex for a family the regex predates', async () => {
      // `phi4-mini` reports Ollama's `tools` capability but matches no
      // TOOL_USE_RE alternative — the mislabel this union exists to fix.
      getToolUseModels.mockResolvedValue({
        models: [{ providerId: 'ollama', id: 'phi4-mini:latest', toolUse: true }],
      });
      renderSelector({
        providers: OLLAMA,
        selectedProviderId: 'ollama',
        selectedModel: 'phi4-mini:latest',
        availableModels: ['phi4-mini:latest', 'gemma3:4b'],
        highlightToolUse: true,
      });
      await waitFor(() =>
        expect(modelLabels()).toEqual(['gemma3:4b · ⚠ no known tool use', 'phi4-mini:latest · 🔧 tool use']));
      expect(screen.queryByText(/recognized tool-calling model/i)).not.toBeInTheDocument();
    });

    it('asserts nothing until the capability scan settles', async () => {
      let resolveScan;
      getToolUseModels.mockReturnValue(new Promise((r) => { resolveScan = r; }));
      renderSelector({
        providers: OLLAMA,
        selectedProviderId: 'ollama',
        selectedModel: 'phi4-mini:latest',
        availableModels: ['phi4-mini:latest'],
        highlightToolUse: true,
      });
      // Mid-scan the regex would say "⚠ no known tool use" — showing it here
      // just to retract it a beat later is the bug, so hold the annotation.
      expect(modelLabels()).toEqual(['phi4-mini:latest']);
      expect(screen.queryByText(/recognized tool-calling model/i)).not.toBeInTheDocument();

      resolveScan({ models: [{ providerId: 'ollama', id: 'phi4-mini:latest', toolUse: true }] });
      await waitFor(() => expect(modelLabels()).toEqual(['phi4-mini:latest · 🔧 tool use']));
    });

    it('falls back to the id regex when the capability scan fails', async () => {
      getToolUseModels.mockRejectedValue(new Error('ollama down'));
      renderSelector({
        providers: OLLAMA,
        selectedProviderId: 'ollama',
        selectedModel: 'gemma3:4b',
        availableModels: ['qwen3.6:35b', 'gemma3:4b'],
        highlightToolUse: true,
      });
      // A failed scan still settles, so the annotation appears — regex-only is
      // the best answer available, not a reason to go silent forever.
      await waitFor(() =>
        expect(modelLabels()).toEqual(['gemma3:4b · ⚠ no known tool use', 'qwen3.6:35b · 🔧 tool use']));
      expect(screen.getByText(/recognized tool-calling model/i)).toBeInTheDocument();
    });
  });

  describe('effort select', () => {
    const AGY = [{
      id: 'antigravity-cli',
      name: 'Antigravity',
      command: 'agy',
      models: ['gemini-3.6-flash-high', 'gemini-3.6-flash-medium', 'gemini-3.6-flash-low', 'gemini-3.1-pro-high', 'gemini-3.1-pro-low', 'claude-sonnet-4-6'],
    }];

    const renderEffort = (props = {}) => renderSelector({
      providers: AGY,
      selectedProviderId: 'antigravity-cli',
      selectedModel: 'gemini-3.6-flash',
      availableModels: ['gemini-3.6-flash', 'gemini-3.1-pro', 'claude-sonnet-4-6'],
      effort: '',
      onEffortChange: () => {},
      ...props,
    });

    it('is absent unless onEffortChange is supplied', () => {
      renderEffort({ effort: undefined, onEffortChange: undefined });
      expect(screen.getAllByRole('combobox')).toHaveLength(2);
      expect(screen.queryByLabelText('Thinking effort')).not.toBeInTheDocument();
    });

    it('renders a labeled effort select for an effort-capable provider', () => {
      renderEffort();
      const effortSelect = screen.getByLabelText('Thinking effort');
      const options = [...effortSelect.querySelectorAll('option')].map((o) => o.value);
      expect(options).toEqual(['', 'low', 'medium', 'high']);
    });

    it('offers one Hydrogen model with a separately selectable saved xhigh effort', () => {
      const provider = { ...AGY[0], models: [...AGY[0].models, ...['low', 'medium', 'high', 'xhigh'].map(level => `gemini-4-hydrogen-${level}`)] };
      const onEffortChange = vi.fn();
      renderEffort({
        providers: [provider], selectedModel: 'gemini-4-hydrogen', effort: 'xhigh', onEffortChange,
        availableModels: selectableModelsForProvider(provider, provider.models),
      });
      const modelOptions = [...screen.getAllByRole('combobox')[1].querySelectorAll('option')].map(option => option.value);
      expect(modelOptions.filter(model => model.startsWith('gemini-4-hydrogen'))).toEqual(['gemini-4-hydrogen']);
      const effortSelect = screen.getByLabelText('Thinking effort');
      expect([...effortSelect.options].map(option => option.value)).toEqual(['', 'low', 'medium', 'high', 'xhigh']);
      expect(effortSelect.value).toBe('xhigh');
      fireEvent.change(effortSelect, { target: { value: 'high' } });
      fireEvent.change(effortSelect, { target: { value: 'xhigh' } });
      expect(onEffortChange).toHaveBeenLastCalledWith('xhigh');
    });

    it('narrows the options to the tiers the selected Antigravity model offers', () => {
      // agy rejects `--model gemini-3.1-pro --effort medium`.
      renderEffort({ selectedModel: 'gemini-3.1-pro' });
      const options = [...screen.getByLabelText('Thinking effort').querySelectorAll('option')].map((o) => o.value);
      expect(options).toEqual(['', 'low', 'high']);
    });

    it('preserves the legacy ladder on the configured-default sentinel', () => {
      // The sentinel is the shipped agy defaultModel, so the picker auto-selects
      // it — the effort control must not hide until a model is chosen.
      renderEffort({ selectedModel: 'antigravity-configured-default' });
      const options = [...screen.getByLabelText('Thinking effort').querySelectorAll('option')].map((o) => o.value);
      expect(options).toEqual(['', 'low', 'medium', 'high']);
    });

    it('hides itself (label and all) for an Antigravity model with no tiers', () => {
      renderEffort({ selectedModel: 'claude-sonnet-4-6' });
      expect(screen.queryByLabelText('Thinking effort')).not.toBeInTheDocument();
      expect(screen.queryByText('Thinking effort')).not.toBeInTheDocument();
    });

    it('clears unsupported effort when switching to a model with no tiers', () => {
      const onModelChange = vi.fn();
      const onEffortChange = vi.fn();
      const view = renderEffort({ effort: 'high', onModelChange, onEffortChange });

      fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: 'claude-sonnet-4-6' } });

      expect(onModelChange).toHaveBeenCalledWith('claude-sonnet-4-6');
      expect(onEffortChange).toHaveBeenCalledWith('');
      view.rerender(<ProviderModelSelector
        providers={AGY}
        selectedProviderId="antigravity-cli"
        selectedModel="claude-sonnet-4-6"
        availableModels={['gemini-3.6-flash', 'gemini-3.1-pro', 'claude-sonnet-4-6']}
        effort=""
        onEffortChange={onEffortChange}
        onModelChange={onModelChange}
      />);
      expect(screen.queryByLabelText('Thinking effort')).not.toBeInTheDocument();
    });

    it('hides itself for a provider with no effort control', () => {
      renderSelector({
        providers: [{ id: 'ollama', name: 'Ollama', endpoint: 'http://localhost:11434' }],
        selectedProviderId: 'ollama',
        selectedModel: 'qwen3',
        availableModels: ['qwen3'],
        effort: '',
        onEffortChange: () => {},
      });
      expect(screen.queryByLabelText('Thinking effort')).not.toBeInTheDocument();
    });

    it('reports the picked level to onEffortChange', () => {
      const onEffortChange = vi.fn();
      renderEffort({ onEffortChange });
      fireEvent.change(screen.getByLabelText('Thinking effort'), { target: { value: 'high' } });
      expect(onEffortChange).toHaveBeenCalledWith('high');
    });
  });
});

describe('ProviderModelSelector — provider list still loading', () => {
  it('names the in-flight fetch instead of offering the empty sentinel as the only choice', () => {
    // Mid-fetch `providers` is [], so "Default (active provider)" would be the
    // select's only option — a slow control that reads as a broken one.
    renderSelector({ providers: [], selectedProviderId: '', emptyProviderOption: 'Default (active provider)', loading: true });
    const provider = screen.getByLabelText('Provider');
    expect([...provider.options].map((o) => o.textContent)).toEqual(['Loading providers…']);
    expect(provider.disabled).toBe(true);
  });

  it('says so even when the caller forces a selection, since there is nothing else to show', () => {
    renderSelector({ providers: [], selectedProviderId: '', loading: true });
    expect(screen.getByRole('option', { name: 'Loading providers…' })).toBeTruthy();
  });

  it('disables the model select too, so a pin cannot be retargeted against a list that has not arrived', () => {
    renderSelector({ loading: true });
    expect(screen.getByLabelText('Model').disabled).toBe(true);
  });

  it('restores the caller\'s own sentinel once the list settles', () => {
    renderSelector({ selectedProviderId: '', emptyProviderOption: 'Default (active provider)' });
    const provider = screen.getByLabelText('Provider');
    expect(screen.getByRole('option', { name: 'Default (active provider)' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Loading providers…' })).toBeNull();
    expect(provider.disabled).toBe(false);
  });
});

// A provider-only picker keeps its own model field (a table cell, a free-text
// pin the selector has no shape for). Rendering a model select there hands the
// user a control whose `onChange` reaches nobody — and a COMPOSITE resolved
// from the shared catalog supplies its own model list, so the list alone could
// conjure that dead select beside the caller's live one (#7585).
describe('ProviderModelSelector provider-only mode', () => {
  it('renders no model select when the caller wired no onModelChange', () => {
    render(
      <ProviderModelSelector
        providers={PROVIDERS}
        selectedProviderId="p1"
        availableModels={['m1', 'm2']}
        onProviderChange={() => {}}
      />
    );
    expect(screen.getByLabelText('Provider')).toBeTruthy();
    expect(screen.queryByLabelText('Model')).toBeNull();
  });

  it('honors alwaysShowModel only when the model change is actually wired', () => {
    const { rerender } = render(
      <ProviderModelSelector
        providers={PROVIDERS}
        selectedProviderId="p1"
        alwaysShowModel
        emptyModelOption="Default model"
        onProviderChange={() => {}}
      />
    );
    expect(screen.queryByLabelText('Model')).toBeNull();

    rerender(
      <ProviderModelSelector
        providers={PROVIDERS}
        selectedProviderId="p1"
        alwaysShowModel
        emptyModelOption="Default model"
        onProviderChange={() => {}}
        onModelChange={() => {}}
      />
    );
    expect(screen.getByLabelText('Model')).toBeTruthy();
  });

  it('names the model select for its form, so two pickers on a page stay distinguishable', () => {
    renderSelector({ modelLabel: 'Embedding Model' });
    expect(screen.getByLabelText('Embedding Model')).toBeTruthy();
    expect(screen.queryByLabelText('Model')).toBeNull();
  });
});

describe('ProviderModelSelector inline error recovery', () => {
  it('renders an inline warning and Retry button instead of silent Auto fallback when loading fails', () => {
    const onRetry = vi.fn();
    const { rerender } = renderSelector({
      providers: [],
      selectedProviderId: '',
      availableModels: [],
      emptyProviderOption: 'Auto (default)',
      error: new Error('Provider registry unavailable'),
      onRetry,
    });

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Could not load AI providers');
    expect(alert.textContent).toContain('Provider registry unavailable');
    expect(screen.queryByLabelText('Provider')).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <ProviderModelSelector
        providers={PROVIDERS}
        selectedProviderId="p1"
        selectedModel="m1"
        availableModels={['m1', 'm2']}
        onProviderChange={() => {}}
        onModelChange={() => {}}
        emptyProviderOption="Auto (default)"
        error={null}
        onRetry={onRetry}
      />
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByLabelText('Provider')).toHaveValue('p1');
  });

  it('preserves backward compatibility when error and onRetry are omitted', () => {
    renderSelector();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByLabelText('Provider')).toHaveValue('p1');
  });
});
