import { useCallback } from 'react';
import useProviderModels from '../../hooks/useProviderModels.js';
import useVisionModelIds from '../../hooks/useVisionModelIds.js';
import { supportsImageReview } from '../../lib/providers/providerSelection.js';
import { visionLocalModelFilter } from '../../lib/localModelHeuristics.js';
import ProviderModelSelector from '../ProviderModelSelector.jsx';
import ListLoadError from '../ui/ListLoadError.jsx';

export function useImageVerificationReviewer(enabled = true) {
  const { idsByProvider, loaded } = useVisionModelIds(enabled);
  const modelFilter = useCallback(
    (model, provider) => visionLocalModelFilter(model, provider, idsByProvider),
    [idsByProvider],
  );
  const picker = useProviderModels({ allowDefault: true, filter: supportsImageReview, modelFilter, enabled, silent: true });
  const { providers, selectedProviderId, selectedModel, availableModels } = picker;
  const provider = providers.find(({ id }) => id === selectedProviderId);
  const reviewer = provider && availableModels.includes(selectedModel)
    ? { providerId: provider.id, model: selectedModel }
    : undefined;
  return { ...picker, reviewer, ready: !selectedProviderId || Boolean(reviewer), visionLoaded: loaded };
}

export default function ImageVerificationReviewerPicker({ picker, disabled }) {
  const {
    providers, selectedProviderId, selectedModel, availableModels, setSelectedProviderId,
    setSelectedModel, loading, error, retry, visionLoaded,
  } = picker;

  return (
    <>
      <ProviderModelSelector
        providers={providers}
        selectedProviderId={selectedProviderId}
        selectedModel={selectedModel}
        availableModels={availableModels}
        onProviderChange={setSelectedProviderId}
        onModelChange={setSelectedModel}
        label="Vision reviewer provider"
        modelLabel="Vision reviewer model"
        emptyProviderOption="Auto (Default Reviewer)"
        emptyModelOption="Choose model"
        loading={loading}
        disabled={disabled}
        compose={false}
        compact
        dense
      />
      {selectedProviderId && !availableModels.length && (
        <span className="text-xs text-gray-400">
          {visionLoaded ? 'No vision models available for this provider' : 'Loading vision models…'}
        </span>
      )}
      {error && <ListLoadError what="vision reviewers" error={error} onRetry={retry} retrying={loading} />}
    </>
  );
}
