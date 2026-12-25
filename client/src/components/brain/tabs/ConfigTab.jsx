import { useState, useEffect } from 'react';
import { getProviders } from '../../../services/apiProviders.js';
import { getBrainSettings, syncBrainData, updateBrainSettings } from '../../../services/apiBrain.js';
import { getEmbeddingStatus } from '../../../services/apiMemory.js';
import { filterSelectableModels } from '../../../lib/providers/providerModels';
import { isCompositeProviderId } from '../../../lib/providers/providerRef.js';
import ProviderModelSelector from '../../ProviderModelSelector';
import { formatPercent } from '../../../lib/formatters';
import {Settings,
  Save,
  Zap,
  TrendingUp,
  CheckCircle,
  Database,
  AlertTriangle,
  RefreshCw} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import toast from '../../ui/Toast';
import YoutubeIngestSettings from '../YoutubeIngestSettings';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource';
import EmbeddingSourceNotice from '../../settings/EmbeddingSourceNotice';

// Module-level so useListResource sees a stable fetcher; the pickers own the error UI.
const fetchProviders = async () => (await getProviders({ silent: true }))?.providers || [];

export default function ConfigTab({ onRefresh }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [settings, setSettings] = useState(null);
  // A failed read must not render hard-coded defaults as the stored values.
  const [settingsFailed, setSettingsFailed] = useState(false);
  const { items: providers, state: providersState, error: providersError, retry: retryProviders } = useListResource(fetchProviders);
  const [selectedProvider, setSelectedProvider] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [confidenceThreshold, setConfidenceThreshold] = useState(0.6);
  // The embedding provider/model is the shared settings.embeddings store
  // (#18296), edited only on Models → Embeddings; this tab shows it, its live
  // status and the brain re-embed action.
  const [embeddingStatus, setEmbeddingStatus] = useState(null);
  const [reprocessing, setReprocessing] = useState(false);

  useEffect(() => {
    fetchData();
  }, []);

  const fetchData = async () => {
    const [settingsData, embStatus] = await Promise.all([
      getBrainSettings({ silent: true }).catch(() => null),
      getEmbeddingStatus({ silent: true }).catch(() => null)
    ]);

    setSettingsFailed(!settingsData);

    if (settingsData) {
      setSettings(settingsData);
      setSelectedProvider(settingsData.defaultProvider || '');
      setSelectedModel(settingsData.defaultModel || '');
      setConfidenceThreshold(settingsData.confidenceThreshold ?? 0.6);
    }

    if (embStatus) setEmbeddingStatus(embStatus);

    setLoading(false);
  };

  // Picking a provider re-seeds the model, because a model from the previous
  // provider would not resolve.
  const handleProviderChange = (providerId) => {
    setSelectedProvider(providerId);
    const provider = providers.find(p => p.id === providerId);
    const models = filterSelectableModels(provider?.models);
    setSelectedModel(provider?.defaultModel || models[0] || '');
  };

  const handleReprocess = async () => {
    setReprocessing(true);
    const result = await syncBrainData({ refresh: true }, { silent: true })
      .catch(err => { toast.error(err.message || 'Reprocess failed'); return null; });
    setReprocessing(false);
    if (result) {
      toast.success(`Reprocessed embeddings: ${result.synced} synced, ${result.skipped} skipped, ${result.errors} errors`);
    }
  };

  const handleSave = async () => {
    setSaving(true);

    const updatedSettings = {
      defaultProvider: selectedProvider,
      defaultModel: selectedModel,
      confidenceThreshold: parseFloat(confidenceThreshold)
    };

    const result = await updateBrainSettings(updatedSettings, { silent: true }).catch(err => {
      toast.error(err.message || 'Failed to save settings');
      return null;
    });

    setSaving(false);

    if (result) {
      toast.success('Settings saved successfully');
      setSettings(result);
      onRefresh?.();
    }
  };

  const getAvailableModels = () => {
    if (!selectedProvider) return [];
    const provider = providers.find(p => p.id === selectedProvider);
    return filterSelectableModels(provider?.models);
  };

  const hasChanges = () => {
    if (!settings) return false;
    return (
      selectedProvider !== settings.defaultProvider ||
      selectedModel !== settings.defaultModel ||
      parseFloat(confidenceThreshold) !== settings.confidenceThreshold
    );
  };

  // One list backs both pickers, so a failed read replaces both rather than
  // offering a provider list that looks empty.
  const settingsLoadError = <ListLoadError what="Brain settings" onRetry={fetchData} />;
  const providerLoadError = (
    <ListLoadError what="AI providers" error={providersError} onRetry={retryProviders} />
  );

  if (loading || providersState === 'loading') {
    return <StackedCardsSkeleton label="Loading brain settings" cards={3} />;
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Settings className="w-5 h-5 text-port-accent" />
          <h2 className="text-lg font-semibold text-white">Configuration</h2>
        </div>
        {hasChanges() && (
          <button
            onClick={handleSave}
            disabled={saving}
            className="port-btn port-btn-primary flex gap-2"
          >
            {saving ? (
              <>
                <BrailleSpinner />
                Saving...
              </>
            ) : (
              <>
                <Save size={14} />
                Save Changes
              </>
            )}
          </button>
        )}
      </div>

      {/* Settings cards flow into columns on lg/xl, stack on mobile */}
      <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4 items-start">
      {/* AI Provider & Model Section */}
      <section className="p-4 bg-port-card border border-port-border rounded-lg space-y-4">
        <div className="flex items-center gap-2 mb-4">
          <Zap className="w-5 h-5 text-port-accent" />
          <h3 className="text-md font-semibold text-white">AI Provider & Model</h3>
        </div>

        <div className="space-y-4">
          <div>
            {settingsFailed ? settingsLoadError : providersState === 'error' ? providerLoadError : (
              <ProviderModelSelector
                id="provider"
                providers={providers}
                selectedProviderId={selectedProvider}
                selectedModel={selectedModel}
                availableModels={getAvailableModels()}
                onProviderChange={handleProviderChange}
                onModelChange={setSelectedModel}
                label="Default Provider"
                modelLabel="Default Model"
                emptyProviderOption="Select a provider..."
                emptyModelOption="Select a model..."
                alwaysShowModel
                modelDisabled={!selectedProvider || (getAvailableModels().length === 0 && !isCompositeProviderId(selectedProvider))}
                layout="stacked"
              />
            )}
            <p className="mt-1 text-xs text-gray-500">
              Used to classify captured thoughts
            </p>
          </div>
        </div>
      </section>

      {/* Embeddings — drives semantic search (pgvector). The provider/model is
          the shared settings.embeddings store (#18296), separate from the
          classification provider above and edited on Models → Embeddings. */}
      <section className="p-4 bg-port-card border border-port-border rounded-lg space-y-4">
        <div className="flex items-center gap-2 mb-1">
          <Database className="w-5 h-5 text-port-accent" />
          <h3 className="text-md font-semibold text-white">Embeddings (semantic search)</h3>
        </div>

        <EmbeddingSourceNotice />

        {/* Live backend status. Green requires a positive model-present signal
            (the backend always returns modelPresent now) — a reachable backend
            with no usable embedding model is a warning, not success, because
            embedding calls would silently return null. */}
        {embeddingStatus && !embeddingStatus.disabled && (
          embeddingStatus.available && embeddingStatus.modelPresent === true ? (
            <div className="flex items-center gap-2 text-xs text-port-success">
              <CheckCircle size={14} />
              <span>Reachable — model <span className="font-mono">{embeddingStatus.embeddingModel || '—'}</span></span>
            </div>
          ) : (
            <div className="flex items-start gap-2 text-xs text-port-warning">
              <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
              <span>
                {embeddingStatus.available
                  ? `Backend reachable but no usable embedding model ("${embeddingStatus.embeddingModel || 'none'}") — pick/install one (e.g. nomic-embed-text on Ollama) before reprocessing.`
                  : `Embedding backend unreachable: ${embeddingStatus.error || 'unknown error'}`}
              </span>
            </div>
          )
        )}

        <div className="space-y-2">
          <button
            onClick={handleReprocess}
            disabled={reprocessing || embeddingStatus?.disabled === true}
            title={embeddingStatus?.disabled ? 'Embeddings are disabled' : 'Re-embed every brain record'}
            className="flex items-center gap-2 px-3 py-2 bg-port-bg border border-port-border text-white rounded-lg text-sm hover:bg-port-card disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {reprocessing ? <BrailleSpinner /> : <RefreshCw size={14} />}
            Reprocess all embeddings
          </button>
          <p className="text-xs text-gray-500">
            Reprocess re-embeds every brain record (memories, people, projects, ideas, daily log) — run it after importing or switching models so all entries share one vector space. It drains sequentially in the background.
          </p>
        </div>
      </section>

      {/* Classification Settings */}
      <section className="p-4 bg-port-card border border-port-border rounded-lg space-y-4">
        <div className="flex items-center gap-2 mb-4">
          <TrendingUp className="w-5 h-5 text-port-accent" />
          <h3 className="text-md font-semibold text-white">Classification Settings</h3>
        </div>

        {settingsFailed ? settingsLoadError : (
        <div>
          <label htmlFor="confidence" className="block text-sm font-medium text-gray-300 mb-2">
            Confidence Threshold: {formatPercent(confidenceThreshold * 100, { decimals: 0 })}
          </label>
          <div className="flex items-center gap-4">
            <input
              id="confidence"
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={confidenceThreshold}
              onChange={(e) => setConfidenceThreshold(parseFloat(e.target.value))}
              className="flex-1 h-2 bg-port-bg rounded-lg appearance-none cursor-pointer accent-port-accent"
            />
            <span className="text-sm text-gray-400 w-12 text-right">
              {formatPercent(confidenceThreshold * 100, { decimals: 0 })}
            </span>
          </div>
          <p className="mt-2 text-xs text-gray-500">
            Thoughts classified below this confidence level will require manual review
          </p>
        </div>
        )}
      </section>

      {/* YouTube ingest — owns its own load/save (like the embeddings block
          above, its settings live in a separate store from brain settings). */}
      <YoutubeIngestSettings />
      </div>

      {/* Save button at bottom for mobile */}
      {hasChanges() && (
        <div className="flex justify-end">
          <button
            onClick={handleSave}
            disabled={saving}
            className="port-btn port-btn-primary flex gap-2"
          >
            {saving ? (
              <>
                <BrailleSpinner />
                Saving...
              </>
            ) : (
              <>
                <Save size={14} />
                Save Changes
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}
