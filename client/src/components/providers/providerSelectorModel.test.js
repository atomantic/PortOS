// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  deriveProviderSelectorModel,
  formatUnavailableSuffix,
  modelOption,
  modelOptionState,
  providerOptionState,
  upsertSavedPreset,
} from './providerSelectorModel.js';

const catalog = { loading: false, error: null };
const base = (over = {}) => ({
  providerList: [{ id: 'p1', name: 'P1', enabled: true, models: ['m1', 'm2'], defaultModel: 'm1' }],
  selectedProviderId: 'p1',
  selectedProvider: { id: 'p1', name: 'P1', enabled: true, defaultModel: 'm1' },
  providerFromCatalog: false,
  selectedModel: '',
  effectiveModel: 'm1',
  availableModels: ['m1', 'm2'],
  includeDefaultModel: false,
  selectionPolicy: undefined,
  compose: true,
  loading: false,
  catalog,
  ...over,
});

describe('formatUnavailableSuffix', () => {
  it('ranks hardware over policy over reason', () => {
    expect(formatUnavailableSuffix({ hardwareUnavailable: true, policyDisallowed: true, reason: 'x' })).toBe(' (unavailable on this machine)');
    expect(formatUnavailableSuffix({ policyDisallowed: true, reason: 'x' })).toBe(' (not permitted here)');
    expect(formatUnavailableSuffix({ policyDisallowed: true, unlisted: true })).toBe(' (not permitted here)');
    expect(formatUnavailableSuffix({ unlisted: true, reason: 'x' })).toBe(' (not listed by provider)');
    expect(formatUnavailableSuffix({ reason: 'offline' })).toBe(' (offline)');
    expect(formatUnavailableSuffix({})).toBe('');
  });
});

describe('upsertSavedPreset', () => {
  it('replaces by id and appends new ids without mutating', () => {
    const list = [{ id: 'a', v: 1 }, { id: 'b', v: 1 }];
    expect(upsertSavedPreset(list, { id: 'a', v: 2 })).toEqual([{ id: 'b', v: 1 }, { id: 'a', v: 2 }]);
    expect(upsertSavedPreset(list, { id: 'c' })).toHaveLength(3);
    expect(list).toHaveLength(2);
  });
});

describe('option state', () => {
  it('modelOption normalizes strings, objects and nullish', () => {
    expect(modelOption('x')).toEqual({ value: 'x', label: 'x' });
    expect(modelOption({ id: 'x', name: 'X' })).toEqual({ value: 'x', label: 'X' });
    expect(modelOption(null)).toBeNull();
  });
  it('providerOptionState disables on policy or reason', () => {
    expect(providerOptionState({ id: 'a', name: 'A' }, () => false)).toEqual({ unavailable: true, suffix: ' (not permitted here)' });
    expect(providerOptionState({ id: 'a', name: 'A', unavailableReason: 'off' }, undefined)).toEqual({ unavailable: true, suffix: ' (off)' });
    expect(providerOptionState({ id: 'a', name: 'A' }, undefined)).toEqual({ unavailable: false, suffix: '' });
  });
  it('modelOptionState applies the model policy', () => {
    expect(modelOptionState({ id: 'a' }, 'm', 'm', () => false)).toEqual({ unavailable: true, suffix: ' (not permitted here)' });
  });
});

describe('deriveProviderSelectorModel', () => {
  it('shows the model select only with onModelChange and options', () => {
    expect(deriveProviderSelectorModel(base()).showModel).toBe(false);
    expect(deriveProviderSelectorModel(base({ onModelChange: () => {} })).showModel).toBe(true);
    expect(deriveProviderSelectorModel(base({ onModelChange: () => {}, availableModels: [] })).showModel).toBe(false);
    expect(deriveProviderSelectorModel(base({ onModelChange: () => {}, availableModels: [], alwaysShowModel: true })).showModel).toBe(true);
  });
  it('keeps a policy-disallowed selected model visible', () => {
    const out = deriveProviderSelectorModel(base({
      selectedModel: 'm2',
      selectionPolicy: { model: (m) => modelOption(m).value !== 'm2' },
    }));
    expect(out.modelOptions.map((m) => modelOption(m).value)).toContain('m2');
  });
  it('keeps a saved model the provider no longer lists visible and names it unlisted', () => {
    const out = deriveProviderSelectorModel(base({ selectedModel: 'gone' }));
    expect(out.modelOptions.map((m) => modelOption(m).value)).toContain('gone');
    expect(out.unlistedModel).toBe('gone');
    expect(modelOptionState(base().selectedProvider, 'gone', 'gone', undefined, true)).toEqual({ unavailable: true, suffix: ' (not listed by provider)' });
    // Listed models, the configured default and an empty list (nothing to vouch against) are not unlisted.
    expect(deriveProviderSelectorModel(base({ selectedModel: 'm2' })).unlistedModel).toBeNull();
    expect(deriveProviderSelectorModel(base({ selectedModel: 'm1', availableModels: ['m2'] })).unlistedModel).toBeNull();
    const empty = deriveProviderSelectorModel(base({ selectedModel: 'typed', availableModels: [] }));
    expect(empty.modelOptions).toEqual([]);
    expect(empty.unlistedModel).toBeNull();
  });
  it('fails compose closed under a provider policy without modes', () => {
    const provider = () => true;
    expect(deriveProviderSelectorModel(base({ selectionPolicy: { provider } })).composeEnabled).toBe(false);
    expect(deriveProviderSelectorModel(base({ selectionPolicy: { provider, modes: ['tui'] } })).composeEnabled).toBe(true);
    expect(deriveProviderSelectorModel(base({ selectionPolicy: { modes: [] } })).composeEnabled).toBe(false);
    expect(deriveProviderSelectorModel(base({ compose: false })).composeEnabled).toBe(false);
    expect(deriveProviderSelectorModel(base({ loading: true })).composeEnabled).toBe(false);
  });
  it.each(['missing', 'claude.cli@anthropic'])('keeps an unresolvable saved id %s visible', (id) => {
    const out = deriveProviderSelectorModel(base({ selectedProviderId: id, selectedProvider: undefined, providerList: [] }));
    const option = out.selectedComposite ?? out.missingPreset;
    expect(option).toEqual({ id, name: id, unavailableReason: 'not available on this install' });
    expect(providerOptionState(option).unavailable).toBe(true);
  });

  it('names a disabled preset from the full catalog', () => {
    const record = { id: 'p2', name: 'P2', enabled: false };
    const out = deriveProviderSelectorModel(base({
      selectedProviderId: record.id,
      presetLookup: { record },
    }));
    expect(out.missingPreset).toMatchObject(record);
    expect(providerOptionState(out.missingPreset)).toEqual({ unavailable: true, suffix: ' (disabled)' });
  });

  it('keeps a pending composite visible while loading catalog details', () => {
    const id = 'claude.cli@anthropic';
    const loading = deriveProviderSelectorModel(base({ selectedProviderId: id, selectedProvider: undefined, providerList: [], catalog: { loading: true } }));
    expect(loading.selectedComposite.unavailableReason).toBe('loading provider details');
  });
});
