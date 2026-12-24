import { useMemo } from 'react';
import ProviderModelSelector from '../ProviderModelSelector';
import useProviderCatalog from '../../hooks/useProviderCatalog';
import useVisionModelIds from '../../hooks/useVisionModelIds';
import { visionLocalModelFilter } from '../../lib/localModelHeuristics';
import { filterSelectableModels } from '../../lib/providers/providerModels';

/**
 * A provider > model > effort choice for a World Builder job or one run.
 * `value` is `{ providerId, model, effort }` (blank strings mean the provider's
 * default); a blank provider means `emptyLabel`, who does the job then.
 * `capability` is the providers-route flag the job needs (see `WORLD_ROLES`):
 * only providers with it are offered, as the server refuses the rest. A job that
 * looks at pictures also leaves out the models on this machine that cannot.
 */
export default function WorldAgentPicker({ label, value, onChange, emptyLabel, capability, disabled = false }) {
  const { presets, loading } = useProviderCatalog(true);
  const providers = useMemo(() => (presets || []).filter((p) => p.enabled && p[capability] === true), [presets, capability]);
  const providerId = value?.providerId || '';
  const looks = capability === 'imageReview';
  const { idsByProvider } = useVisionModelIds(looks);
  const availableModels = useMemo(() => {
    const provider = providers.find((p) => p.id === providerId);
    const models = provider ? filterSelectableModels(provider.models || [provider.defaultModel]) : [];
    return looks ? models.filter((id) => visionLocalModelFilter(id, provider, idsByProvider)) : models;
  }, [providers, providerId, looks, idsByProvider]);
  return (
    <ProviderModelSelector
      dense
      label={label}
      providers={providers}
      selectedProviderId={providerId}
      selectedModel={value?.model || ''}
      availableModels={availableModels}
      effort={value?.effort || ''}
      loading={loading}
      disabled={disabled}
      compose={false}
      emptyProviderOption={emptyLabel}
      emptyModelOption="Default model"
      onProviderChange={(next) => onChange(next ? { providerId: next, model: '', effort: '' } : null)}
      onModelChange={(model) => onChange({ ...value, providerId, model })}
      onEffortChange={(effort) => onChange({ ...value, providerId, effort })}
    />
  );
}
