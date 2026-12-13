import ProviderModelSelector from '../ProviderModelSelector';
import useProviderModels from '../../hooks/useProviderModels.js';
import { providerModeSelectionPolicy } from '../../lib/providers/providerSelection.js';

// Generation runs through callProviderAISimple, which refuses TUI/CLI harness
// providers, so only direct-API routes are offered (compose is limited to them too).
const DIRECT_API_POLICY = providerModeSelectionPolicy('direct-api');
const directApiFilter = (provider) => provider.enabled && DIRECT_API_POLICY.provider(provider);

/**
 * Provider and model choice for one Insights generate/refresh control. A blank
 * provider or model means "the active provider's default", which the server
 * resolves, so nothing is pinned unless the user picks.
 */
export function useInsightModelChoice() {
  const picker = useProviderModels({ allowDefault: true, silent: true, filter: directApiFilter });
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
      selectionPolicy={DIRECT_API_POLICY}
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
