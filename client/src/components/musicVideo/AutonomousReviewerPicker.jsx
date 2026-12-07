import ProviderModelSelector from '../ProviderModelSelector.jsx';
import useProviderModels from '../../hooks/useProviderModels.js';
import { strictToolFreeOneShotSelectionPolicy } from '../../lib/providers/providerSelection.js';
import { filterSelectableModels, providerModelList } from '../../lib/providers/providerModels.js';

export default function AutonomousReviewerPicker({ value, onChange, orchestrated, disabled }) {
  const { providers, loading } = useProviderModels({ allowDefault: true, silent: true, filter: Boolean });
  const providerId = value?.providerId || '';
  const provider = providers.find((entry) => entry.id === providerId);
  return (
    <div className="space-y-1 min-w-0">
      <ProviderModelSelector
        providers={providers}
        selectedProviderId={providerId}
        selectedModel={value?.model || ''}
        availableModels={filterSelectableModels(providerModelList(provider))}
        onProviderChange={(id) => onChange(id ? { providerId: id } : null)}
        onModelChange={(model) => onChange({ providerId, model: model || null })}
        label="Reviewer"
        modelLabel="Reviewer model"
        selectionPolicy={strictToolFreeOneShotSelectionPolicy}
        emptyProviderOption={orchestrated ? 'Auto (orchestrator, or first eligible tool-free provider)' : 'Auto (first eligible tool-free provider)'}
        emptyModelOption="Provider default"
        compose={false}
        loading={loading}
        disabled={disabled}
      />
      <p className="text-[11px] text-port-text-muted">Production review requires an API or a tool-free CLI.</p>
      {!loading && providerId && !provider && <p role="status" className="text-xs text-port-warning break-words">Saved reviewer provider {providerId} is unavailable.</p>}
    </div>
  );
}
