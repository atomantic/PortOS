/**
 * AI providers + two-step provider→model selection.
 *
 * Use when: Any UI that picks a provider + model.
 */

import { getCreatedExecutionSelection } from '../services/executionSelectionCache.js';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { getProviders } from '../services/apiProviders.js';
import {
  filterHardwareCompatibleProviderModels,
  isProviderHardwareCompatible,
  isProviderModelHardwareCompatible,
} from '../lib/providers/providerSelection';
import {
  filterSelectableModels,
  providerModelList,
  selectableModelsForProvider,
  withStaleAntigravityPin,
} from '../lib/providers/providerModels';
import { isTuiProvider } from '../lib/providers/providerTypes';
import { isCompositeProviderId } from '../lib/providers/providerRef.js';
import useProviderCatalog from './useProviderCatalog.js';

// The provider's selectable model source, via the shared `providerModelList`:
// a signed-in ChatGPT account's own catalog when one has been fetched, else the
// provider's `models` list, else — when that list is empty (a cloud/manual
// provider configured with only a defaultModel, where `[]` is truthy so `||`
// wouldn't fall through) — its defaultModel.
//
// `withEffort` then applies any provider-specific rewrite — today that means
// Antigravity lists BASE models (`gemini-3.6-flash`) rather than one row per
// baked-in effort tier. It is OPT-IN because for a picker with no effort
// control the suffixed ids are the ONLY way to express a tier: collapsing them
// there would silently strip the capability rather than relocate it.
const sourceModels = (provider, withEffort) => {
  const models = providerModelList(provider);
  return withEffort ? selectableModelsForProvider(provider, models) : models;
};

/**
 * The provider a picker opens on. With an Auto option (`allowDefault`), only the
 * active provider or nothing. Without one, the configured active provider, else
 * the first TUI provider (the shipped agent default), else the first listed —
 * never simply whichever provider the registry happens to list first.
 */
function preferredInitialProvider(providers, activeProviderId, { allowDefault = false } = {}) {
  const active = providers.find(provider => provider.id === activeProviderId);
  if (active || allowDefault) return active || null;
  return providers.find((provider) => !(provider.executionSourceProviderId || provider.executionSelectionRoot) && isTuiProvider(provider)) || providers.find((provider) => !(provider.executionSourceProviderId || provider.executionSelectionRoot)) || null;
}

/**
 * Hook for loading AI providers and managing two-step provider > model selection.
 * @param {Object} options
 * @param {function} [options.filter] - Filter function for providers (default: enabled only)
 * @param {boolean} [options.allowDefault] - When true, the empty string is a valid
 *   "no explicit selection / use the default" choice: the hook does NOT auto-select
 *   the first provider on load (both ids stay `''`), and picking a provider resets
 *   the model to `''` (the "default model" sentinel) rather than the provider's
 *   `defaultModel`. Pair with the `emptyProviderOption`/`emptyModelOption` props on
 *   `ProviderModelSelector`.
 * @param {boolean} [options.preselectDefaults] - Seed a session override with the
 *   active provider and its configured model. If the active provider is excluded
 *   by the picker policy, leave Auto selected rather than choosing another.
 * @param {boolean} [options.silent] - Suppress the default error toast when the
 *   provider fetch fails (the empty-list fallback still applies). Use when the
 *   picker is a secondary control whose failure shouldn't interrupt the page.
 * @param {function} [options.modelFilter] - `(modelId, provider) => boolean`
 *   predicate applied to each provider's selectable model list (after the
 *   sentinel strip). Use for capability-scoped pickers (e.g. vision-only). When
 *   set, the auto-selected / provider-change model keeps the provider's
 *   `defaultModel` when it passes the filter, otherwise the first matching model. Omit for the full selectable list.
 *
 *   A `modelFilter` whose IDENTITY changes is supported and expected: a vision
 *   picker starts on the client-side id regex and widens once the server's
 *   authoritative capability list resolves (`useVisionModelIds`). The hook then
 *   re-runs its initial pick — without refetching the provider list — so a
 *   selection the first, blinder filter couldn't make isn't frozen at `''`.
 *   Once the user picks (or clears) a model, that wins and the re-pick stands
 *   down. Memoize the predicate (`useCallback`) so it only changes when its
 *   inputs do.
 * @param {boolean} [options.withEffort] - Set when the caller also renders an
 *   effort control (`ProviderModelSelector`'s `effort`/`onEffortChange`) and
 *   threads the value to the server. Providers whose CLI bakes the reasoning
 *   tier into the model id — Antigravity's `gemini-3.6-flash-low|-medium|-high`
 *   — then list BASE models instead, with effort picked separately. Leave off
 *   for a picker with no effort control: there the suffixed ids are the only
 *   way to express a tier, so collapsing them would strip the capability.
 * @param {boolean} [options.enabled] - Load the provider catalog only when true.
 *   Disabled pickers keep an empty catalog and do not issue a provider request.
 *
 * A COMPOSITE selection (`<harness>.<method>@<service>`, #7566) — restored
 * from a saved pin or emitted by the selector's compose flow — is not a
 * record in `GET /api/providers`. The hook then resolves it through the
 * shared catalog (`useProviderCatalog.resolveRef`, fetched only in that case)
 * and appends the synthesized record to `providers`, so `availableModels`
 * and `selectedProvider` describe it exactly as they would a preset.
 * @returns {{ providers, activeProviderId, selectedProviderId, selectedModel, availableModels, selectedProvider, setSelectedProviderId, setSelectedModel, loading, resolveRef }}
 */
export default function useProviderModels({ filter, allowDefault = false, preselectDefaults = false, silent = false, modelFilter, preferInitialProvider, withEffort = false, enabled = true } = {}) {
  const [providers, setProviders] = useState([]);
  const [activeProviderId, setActiveProviderId] = useState('');
  const [selectedProviderId, setSelectedProviderId] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState(null);
  const loadGenerationRef = useRef(0);
  const hasSetInitialRef = useRef(false);
  // Latched once the user picks a provider or model deliberately so later
  // capability updates never override an explicit choice.
  const userPickedProviderRef = useRef(false);
  const userPickedModelRef = useRef(false);

  // Resolve the model to pin when a provider is (auto-)selected. With a
  // modelFilter, keep the configured default when eligible. Fall back to the
  // first matching model only when the default does not qualify (for example,
  // a local text-only default in a vision picker).
  const pickInitialModel = useCallback((provider) => {
    const models = filterHardwareCompatibleProviderModels(
      filterSelectableModels(sourceModels(provider, withEffort)),
      provider,
    );
    if (provider?.splashServing) {
      const eligible = modelFilter ? models.filter((m) => modelFilter(m, provider)) : models;
      return eligible.includes(provider.defaultModel) ? provider.defaultModel : eligible[0] || '';
    }
    if (!modelFilter) {
      // Configured-default sentinels are intentionally removed from the option
      // list, but remain a valid selected value when the provider/model gate
      // says they can run. A model-specific hardware mismatch should instead
      // fall through to the first compatible real model.
      if (provider?.defaultModel && isProviderModelHardwareCompatible(provider, provider.defaultModel)) {
        return provider.defaultModel;
      }
      return models[0] || '';
    }
    const filtered = models.filter((m) => modelFilter(m, provider));
    const defaultModel = provider?.defaultModel;
    // A capability filter can permit a configured-default sentinel as the
    // selected value, even though it stays out of the explicit model list.
    return defaultModel && isProviderModelHardwareCompatible(provider, defaultModel) && modelFilter(defaultModel, provider)
      ? defaultModel : (filtered[0] || '');
  }, [modelFilter, withEffort]);

  // `load` must NOT depend on `pickInitialModel` (and so on `modelFilter`): a
  // caller whose filter identity changes when a capability list resolves would
  // otherwise re-run the whole `api.getProviders()` fetch for a change that
  // needs no new data. The ref hands the async body the freshest picker without
  // pulling it into the dependency list — synced in an effect (never mutated
  // during render), which is soon enough: `load` only reads it after awaiting
  // the fetch, and the initial value covers the mount.
  const pickInitialModelRef = useRef(pickInitialModel);
  useEffect(() => { pickInitialModelRef.current = pickInitialModel; }, [pickInitialModel]);
  const preferInitialProviderRef = useRef(preferInitialProvider);
  useEffect(() => { preferInitialProviderRef.current = preferInitialProvider; }, [preferInitialProvider]);

  const load = useCallback(async () => {
    const loadGeneration = ++loadGenerationRef.current;
    setLoading(true);
    let failure = null;
    const data = await getProviders(silent ? { silent: true } : undefined).catch((err) => {
      // Log even when `silent` suppresses the toast, so a failed fetch leaves
      // a breadcrumb (matches the prior inline console.warn behavior).
      console.warn(`⚠️ Provider list fetch failed: ${err?.message || err}`);
      failure = err instanceof Error ? err : new Error(String(err));
      return null;
    });
    if (loadGeneration !== loadGenerationRef.current) return;
    if (failure) {
      // Keep the last good list and selection; callers tell "read failed" from
      // "nothing configured" via `error`.
      setError(failure);
      setLoading(false);
      return;
    }
    setError(null);
    setActiveProviderId(typeof data?.activeProvider === 'string' ? data.activeProvider : '');
    const filterFn = filter || (p => p.enabled);
    const filtered = (data.providers || [])
      .filter(isProviderHardwareCompatible)
      .filter(filterFn);
    setProviders(filtered);
    if ((!allowDefault || preselectDefaults) && filtered.length > 0 && !hasSetInitialRef.current) {
      hasSetInitialRef.current = true;
      const initial = preferInitialProviderRef.current?.(filtered, {
        activeProviderId: data.activeProvider,
        pickInitialModel: pickInitialModelRef.current,
      }) || preferredInitialProvider(filtered, data.activeProvider, { allowDefault });
      if (initial) {
        setSelectedProviderId(initial.id);
        setSelectedModel(pickInitialModelRef.current(initial));
      }
    }
    setLoading(false);
  }, [filter, allowDefault, preselectDefaults, silent]);

  useEffect(() => {
    if (!enabled) {
      loadGenerationRef.current += 1;
      setProviders([]);
      setActiveProviderId('');
      setError(null);
      setLoading(false);
      return;
    }
    load();
    return () => { loadGenerationRef.current += 1; };
  }, [enabled, load]);

  // presets ∪ the currently saved composite, so an existing pin renders.
  const compositeSelected = isCompositeProviderId(selectedProviderId);
  const catalog = useProviderCatalog(compositeSelected);
  const providersWithSelection = useMemo(() => {
    if (!compositeSelected) {
      const created = getCreatedExecutionSelection(selectedProviderId);
      return created && !providers.some((provider) => provider.id === selectedProviderId) ? [...providers, created] : providers;
    }
    const resolved = catalog.resolveRef(selectedProviderId);
    return resolved ? [...providers, resolved] : providers;
  }, [providers, compositeSelected, selectedProviderId, catalog.resolveRef]);

  const currentProvider = useMemo(
    () => providersWithSelection.find(p => p.id === selectedProviderId),
    [providersWithSelection, selectedProviderId]
  );

  const availableModels = useMemo(
    // No selected provider (allowDefault, or the brief pre-load window) → no
    // models. Guard before falling back to `[defaultModel]`, which would be
    // `[undefined]` and surface a bogus blank option. A `modelFilter` (e.g.
    // vision-only) is applied after the sentinel strip.
    () => {
      if (!currentProvider) return [];
      // sourceModels falls back to [defaultModel] when `models` is empty (an
      // `[]` is truthy, so a bare `||` would leave the dropdown empty for a
      // cloud/manual provider configured with only a defaultModel).
      const models = filterHardwareCompatibleProviderModels(
        filterSelectableModels(sourceModels(currentProvider, withEffort)),
        currentProvider,
      );
      const filtered = modelFilter ? models.filter((m) => modelFilter(m, currentProvider)) : models;
      const defaultModel = currentProvider.defaultModel;
      if (!currentProvider.splashServing && modelFilter && defaultModel && !filtered.includes(defaultModel)
        && filterSelectableModels([defaultModel]).length
        && isProviderModelHardwareCompatible(currentProvider, defaultModel)
        && modelFilter(defaultModel, currentProvider)) filtered.push(defaultModel);
      // Legacy-pin escape hatch (see `withStaleAntigravityPin`): only relevant
      // once the list has been collapsed to base models, so it rides `withEffort`.
      return withEffort ? withStaleAntigravityPin(currentProvider, filtered, selectedModel) : filtered;
    },
    [currentProvider, modelFilter, selectedModel, withEffort]
  );

  // Re-run the initial pick when the `modelFilter`'s identity changes. Without
  // this, `hasSetInitialRef` freezes the auto-pick at whatever the FIRST filter
  // produced: a vision picker running on the client id regex alone returns `''`
  // for a backend whose only VLM the regex doesn't know (`gemma4`), and the
  // authoritative list landing a moment later never gets a say — leaving a
  // "no vision model" blocker next to a now-populated dropdown. Scoped to
  // filtered pickers (an unfiltered one pins `defaultModel`, which needs no
  // revision) and to a selection that is still the hook's own.
  useEffect(() => {
    if (allowDefault || !hasSetInitialRef.current) return;
    if (preferInitialProvider && !userPickedProviderRef.current && !userPickedModelRef.current && providers.length > 0) {
      const nextProvider = preferInitialProvider(providers, { activeProviderId, pickInitialModel })
        || preferredInitialProvider(providers, activeProviderId, { allowDefault });
      if (nextProvider && nextProvider.id !== selectedProviderId) {
        setSelectedProviderId(nextProvider.id);
        setSelectedModel(pickInitialModel(nextProvider));
        return;
      }
    }
    if (!modelFilter || userPickedModelRef.current || !currentProvider) return;
    // A capability result may make the configured default eligible after an
    // initial fallback. Only explicit user picks are sticky.
    const next = pickInitialModel(currentProvider);
    if (next !== selectedModel) setSelectedModel(next);
  }, [
    modelFilter,
    preferInitialProvider,
    allowDefault,
    providers,
    activeProviderId,
    selectedProviderId,
    currentProvider,
    availableModels,
    selectedModel,
    pickInitialModel,
  ]);

  // A user pick latches: the re-pick above never overrides it, in either
  // direction (a chosen model, or a deliberate clear).
  const handleModelChange = useCallback((model) => {
    userPickedProviderRef.current = true;
    userPickedModelRef.current = true;
    setSelectedModel(model);
  }, []);

  const handleProviderChange = useCallback((id) => {
    userPickedProviderRef.current = true;
    setSelectedProviderId(id);
    // The model that follows a provider change is auto-picked, not user-picked,
    // so it stays eligible for the re-pick above if the filter widens later.
    userPickedModelRef.current = false;
    if (allowDefault) {
      // Empty model = "use the default model" — don't pin the provider's
      // defaultModel, which would suppress the empty-sentinel choice.
      setSelectedModel('');
      return;
    }
    const p = providers.find(pr => pr.id === id) || getCreatedExecutionSelection(id);
    setSelectedModel(pickInitialModel(p));
  }, [providers, allowDefault, pickInitialModel]);

  // Convenience: combined { providerId, model } for consumers
  const selectedProvider = selectedProviderId && selectedModel
    ? { providerId: selectedProviderId, model: selectedModel }
    : null;

  return {
    providers: providersWithSelection,
    activeProviderId,
    selectedProviderId,
    selectedModel,
    availableModels,
    selectedProvider,
    setSelectedProviderId: handleProviderChange,
    setSelectedModel: handleModelChange,
    loading,
    error,
    retry: load,
    resolveRef: catalog.resolveRef,
  };
}
