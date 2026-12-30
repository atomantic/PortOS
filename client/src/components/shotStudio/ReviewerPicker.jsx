import { useEffect, useRef } from 'react';
import ProviderModelSelector from '../ProviderModelSelector.jsx';
import useProviderModels from '../../hooks/useProviderModels.js';
import { supportsImageReview } from '../../lib/providers/providerSelection.js';

/**
 * The vision model a picture check uses. `value` is `{ providerId, model }`, or null for the default: Codex
 * when it is ready, else an API provider. Any provider that can see an image with no host-writing tool is
 * offered (Claude Code and Grok included, #15576). The host stores the pick.
 */
export default function ReviewerPicker({ id, label, value, onChange, disabled = false }) {
  const {
    providers, selectedProviderId, selectedModel, availableModels, setSelectedProviderId, setSelectedModel, loading,
  } = useProviderModels({ allowDefault: true, silent: true, filter: supportsImageReview });
  // Show the stored pick; a save's answer re-renders through the host, not a second write.
  const shown = useRef(null);
  useEffect(() => {
    const key = `${value?.providerId || ''}|${value?.model || ''}`;
    if (shown.current === key) return;
    shown.current = key;
    setSelectedProviderId(value?.providerId || '');
    setSelectedModel(value?.model || '');
  }, [value?.providerId, value?.model, setSelectedProviderId, setSelectedModel]);

  // A new provider starts on its own default model.
  const pickProvider = (providerId) => {
    setSelectedProviderId(providerId);
    onChange(providerId ? { providerId, model: null } : null);
  };
  const pickModel = (model) => {
    setSelectedModel(model);
    if (selectedProviderId) onChange({ providerId: selectedProviderId, model: model || null });
  };

  return (
    <ProviderModelSelector
      id={id}
      providers={providers}
      selectedProviderId={selectedProviderId}
      selectedModel={selectedModel}
      availableModels={availableModels}
      onProviderChange={pickProvider}
      onModelChange={pickModel}
      label={label}
      emptyProviderOption="Default (Codex)"
      emptyModelOption="Default model"
      disabled={disabled}
      loading={loading}
      modelDisabled={!selectedProviderId}
      compact
    />
  );
}
