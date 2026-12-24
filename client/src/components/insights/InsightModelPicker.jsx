import ProviderModelSelector from '../ProviderModelSelector';
import useProviderModels from '../../hooks/useProviderModels.js';

/**
 * Provider and model choice for one Insights generate/refresh control. A blank
 * provider or model means "the active provider's default", which the server
 * resolves, so nothing is pinned unless the user picks.
 */
export function useInsightModelChoice() {
  const picker = useProviderModels({ allowDefault: true, silent: true });
  return {
    providerId: picker.selectedProviderId || undefined,
    model: picker.selectedModel || undefined,
    picker,
  };
}

export default function InsightModelPicker({ choice, disabled = false, label = 'AI provider', modelLabel = 'Model' }) {
  const { picker } = choice;
  return (
    <ProviderModelSelector
      compact
      label={label}
      modelLabel={modelLabel}
      providers={picker.providers}
      loading={picker.loading}
      selectedProviderId={picker.selectedProviderId}
      selectedModel={picker.selectedModel}
      availableModels={picker.availableModels}
      onProviderChange={picker.setSelectedProviderId}
      onModelChange={picker.setSelectedModel}
      emptyProviderOption="Active provider"
      emptyModelOption="Default model"
      disabled={disabled}
    />
  );
}
