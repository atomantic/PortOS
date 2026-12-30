/**
 * Pure derivation for ProviderModelSelector: option lists, unavailable-label
 * formatting, effort gating and the saved-preset overlay merge. No React, no I/O.
 */
import {
  displayProviderModelName,
  displayProviderModels,
  effortSurvivingModel,
  effortLevelsForProvider,
  effectiveModelFor,
  filterSelectableModels,
  providerModelList,
  providerOwnModel,
  sortProviderModels,
} from '../../lib/providers/providerModels.js';
import {
  filterHardwareCompatibleProviderModels,
  isProviderHardwareCompatible,
  isProviderModelHardwareCompatible,
  selectableProviders,
} from '../../lib/providers/providerSelection.js';
import { groupProvidersByHarness } from '../../lib/providers/providerHarnesses.js';
import { isCompositeProviderId } from '../../lib/providers/providerRef.js';

// Normalize a model entry (string or `{ id, name }`) to `{ value, label }`,
// or null for a nullish entry so the caller can skip it (a provider with an
// empty/sparse model list shouldn't render a blank option or crash).
export function modelOption(m) {
  if (m == null) return null;
  if (typeof m === 'string') return { value: m, label: m };
  return { value: m.id, label: m.name || m.id };
}

// One suffix for provider and model options. Hardware wins over policy, which
// wins over a model the provider no longer lists, which wins over a
// provider-supplied reason (model options carry no reason).
export function formatUnavailableSuffix({ hardwareUnavailable, policyDisallowed, unlisted, reason }) {
  if (hardwareUnavailable) return ' (unavailable on this machine)';
  if (policyDisallowed) return ' (not permitted here)';
  if (unlisted) return ' (not listed by provider)';
  return reason ? ` (${reason})` : '';
}

// Replace-or-append by id so a re-saved preset never duplicates.
export function upsertSavedPreset(list, preset) {
  return [...list.filter((entry) => entry.id !== preset.id), preset];
}

export function providerOptionState(provider, providerAllowed) {
  const hardwareUnavailable = !isProviderHardwareCompatible(provider);
  const policyDisallowed = Boolean(providerAllowed && !providerAllowed(provider));
  const reason = provider.unavailableReason || (provider.enabled === false ? 'disabled' : null);
  return {
    unavailable: hardwareUnavailable || policyDisallowed || Boolean(reason),
    suffix: formatUnavailableSuffix({ hardwareUnavailable, policyDisallowed, reason }),
  };
}

export function modelOptionState(provider, model, value, modelAllowed, unlisted = false) {
  const hardwareUnavailable = !isProviderModelHardwareCompatible(provider, value);
  const policyDisallowed = Boolean(modelAllowed && !modelAllowed(model, provider));
  return {
    unavailable: hardwareUnavailable || policyDisallowed || unlisted,
    suffix: formatUnavailableSuffix({ hardwareUnavailable, policyDisallowed, unlisted }),
  };
}

// Models the select may offer: the caller's list (or a custom combination's own
// catalog when the caller's list does not hold it, since the caller's models then
// belong to some other provider), the pinned default, hardware/policy
// filtering, and the selected value kept visible even when it is unavailable.
// A saved model a non-empty list omits (an uninstalled Ollama model) is kept
// too, as `unlistedModel` so the view marks it unavailable: without an option
// for it the select falls back to its first entry and hides the stale pin while
// every run on it still fails model-not-found. An empty list cannot vouch
// either way, so it adds nothing.
function deriveModelOptions({ availableModels, providerFromCatalog, selectedProvider, includeDefaultModel, selectedModel, modelAllowed }) {
  const catalogModels = providerFromCatalog
    ? filterSelectableModels(providerModelList(selectedProvider).filter(Boolean))
    : Array.isArray(availableModels) ? availableModels : [];
  const defaultModel = selectedProvider?.defaultModel;
  const selectableModels = includeDefaultModel && !selectedProvider?.splashServing && defaultModel
    && !catalogModels.some((model) => modelOption(model)?.value === defaultModel)
    ? [defaultModel, ...catalogModels]
    : catalogModels;
  const compatibleModels = filterHardwareCompatibleProviderModels(selectableModels, selectedProvider)
    .filter((model) => !modelAllowed || modelAllowed(model, selectedProvider));
  const lists = (models) => models.some((model) => modelOption(model)?.value === selectedModel);
  const unlistedModel = selectedModel && (selectedProvider?.splashServing || selectedModel !== defaultModel)
    && (selectedProvider?.splashServing || selectableModels.some(modelOption)) && !lists(selectableModels)
    ? selectedModel
    : null;
  const preserveSelectedModel = selectedModel && (
    unlistedModel
    || selectedModel === defaultModel
    || !isProviderModelHardwareCompatible(selectedProvider, selectedModel)
    || (modelAllowed && !modelAllowed(selectedModel, selectedProvider))
  );
  const selectable = preserveSelectedModel && !lists(compatibleModels)
    ? [selectedModel, ...compatibleModels]
    : compatibleModels;
  const modelOptions = sortProviderModels(displayProviderModels(selectedProvider, selectable, selectedModel));
  return { modelOptions, unlistedModel };
}

// Effort select visibility: opt-in (`onEffortChange`) AND self-hiding, since
// EffortSelect renders null for a provider with no effort control.
function deriveShowEffort({ selectedProvider, effectiveModel, effort, effortAllowed, onEffortChange }) {
  const levels = effortLevelsForProvider(selectedProvider, effectiveModel);
  const hasVisibleLevel = Boolean(levels?.some((level) => !effortAllowed || effortAllowed(level, selectedProvider, effectiveModel)));
  const selectedDisallowed = Boolean(effort && effortAllowed && !effortAllowed(effort, selectedProvider, effectiveModel));
  return !!onEffortChange && (hasVisibleLevel || selectedDisallowed);
}

// Keep a saved id visible while resolving its label and when it is no longer
// offered by the caller or the install.
function unavailableProvider(id, { record, loading, error }, lookupFailure) {
  if (record) return {
    ...record,
    name: record.name || id,
    unavailableReason: record.unavailableReason || (record.enabled === false ? 'disabled' : 'not permitted here'),
  };
  const unavailableReason = loading ? 'loading provider details'
    : error ? lookupFailure : 'not available on this install';
  return { id, name: id, unavailableReason };
}

// Fail closed under a provider policy the compose flow cannot honor: a
// posture/allowlist predicate judges PRESET records, and a composed route has
// no such record to judge until the server materializes it. Only a policy that
// publishes its execution `modes` (or an explicit `composeMethods`) says what
// compose may build.
function deriveCompose({ compose, loading, providerAllowed, composeMethods, selectionPolicy }) {
  const allowedComposeMethods = composeMethods ?? selectionPolicy?.modes;
  const policyKnown = !providerAllowed || Array.isArray(allowedComposeMethods);
  const composeEnabled = compose && !loading && policyKnown
    && (!allowedComposeMethods || allowedComposeMethods.length > 0);
  return { allowedComposeMethods, composeEnabled };
}

export function deriveProviderSelectorModel(input) {
  const {
    providerList, selectedProviderId, selectedProvider, providerFromCatalog, selectedModel, effectiveModel,
    availableModels, includeDefaultModel, selectionPolicy, effort, onModelChange, onEffortChange,
    alwaysShowModel, catalog, presetLookup = {},
  } = input;
  const providerAllowed = selectionPolicy?.provider;
  const modelAllowed = selectionPolicy?.model;
  // Only offer enabled, hardware-compatible, policy-allowed providers; the
  // selected provider stays visible whatever its state (`selectableProviders`
  // is the one rule). Presets group by harness; composites go in "Custom".
  const visibleProviders = selectableProviders(providerList, { selectedId: selectedProviderId, allowed: providerAllowed });
  const presetGroups = groupProvidersByHarness(visibleProviders.filter((p) => !isCompositeProviderId(p.id)));
  const selectedRecord = providerList.find((p) => p.id === selectedProviderId)
    ?? (selectedProvider?.id === selectedProviderId ? selectedProvider : null);
  const composite = isCompositeProviderId(selectedProviderId);
  const lookup = composite ? catalog : presetLookup;
  const missingProvider = selectedProviderId && !selectedRecord
    ? unavailableProvider(selectedProviderId, lookup, composite ? 'catalog unavailable' : 'provider list unavailable') : null;
  const { modelOptions, unlistedModel } = deriveModelOptions({ availableModels, providerFromCatalog, selectedProvider, includeDefaultModel, selectedModel, modelAllowed });
  return {
    presetGroups,
    selectedComposite: composite ? selectedRecord ?? missingProvider : null,
    missingPreset: composite ? null : missingProvider,
    ...deriveCompose({ ...input, providerAllowed }),
    modelOptions,
    unlistedModel,
    // A model select with no `onModelChange` is a dead control, so the
    // callback, not the list, decides the select exists at all.
    showModel: !!onModelChange && (alwaysShowModel || modelOptions.length > 0),
    showEffort: deriveShowEffort({ selectedProvider, effectiveModel, effort, effortAllowed: selectionPolicy?.effort, onEffortChange }),
  };
}

// Picking a model with NO effort tiers (Antigravity's ladder is per-model)
// hides the effort select, so the effort is cleared with it. Returns the effort
// to apply, or `effort` unchanged when nothing needs to change.
export function effortAfterModelChange({ selectedProvider, model, effort, effortAllowed }) {
  const surviving = effortSurvivingModel(selectedProvider, model, effort);
  return surviving && effortAllowed
    && !effortAllowed(surviving, selectedProvider, effectiveModelFor(selectedProvider, model))
    ? ''
    : surviving;
}

// The "Default (<provider name>)" label for the blank provider option when a
// blank selection resolves to the install's effective provider.
export function emptyProviderLabel({ emptyProviderOption, effectiveProviderId, selectedProvider }) {
  const name = selectedProvider?.name;
  return effectiveProviderId && name && typeof emptyProviderOption === 'string' && !emptyProviderOption.includes(name)
    ? `${emptyProviderOption} — ${name}` : emptyProviderOption;
}

// The blank model option label: resolves against an explicit inherited/default
// model when supplied, falling back to the provider's own default model without
// duplicating a model name already present in `emptyModelOption`.
export function emptyModelLabel({ emptyModelOption, effectiveDefaultModel, selectedProvider }) {
  const fallbackModel = effectiveDefaultModel || providerOwnModel(selectedProvider);
  if (!fallbackModel || typeof emptyModelOption !== 'string') return emptyModelOption;
  const displayName = displayProviderModelName(selectedProvider, fallbackModel);
  return emptyModelOption.includes(displayName) || emptyModelOption.includes(fallbackModel)
    ? emptyModelOption
    : `${emptyModelOption} — ${displayName}`;
}

// Options for withModelCapabilityOptionLabel, or null when no annotation is on.
export function capabilityOptions({ annotateToolUse, annotateVision, toolUseIdsByProvider, visionIdsByProvider }) {
  if (!annotateToolUse && !annotateVision) return null;
  return {
    toolUseIdsByProvider: annotateToolUse ? toolUseIdsByProvider : null,
    visionIdsByProvider: annotateVision ? visionIdsByProvider : null,
    includeToolUse: annotateToolUse,
    includeVision: annotateVision,
  };
}
