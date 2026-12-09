/**
 * Editor for the global default model: Auto, or one provider, model and effort
 * for everything a person runs. Loaded on first open of DefaultModelWidget.
 */
import { useState } from 'react';
import Modal from './ui/Modal';
import toast from './ui/Toast';
import ProviderModelSelector from './ProviderModelSelector';
import useProviderModels from '../hooks/useProviderModels';
import { saveDefaultModel } from '../hooks/useDefaultModel';
import { AUTO_HINT } from './defaultModelCopy';

export default function DefaultModelDialog({ snapshot, onClose }) {
  const [mode, setMode] = useState(snapshot.mode);
  const [effort, setEffort] = useState(snapshot.effort);
  const [saving, setSaving] = useState(false);
  const {
    providers, selectedProviderId, selectedModel, availableModels, setSelectedProviderId, setSelectedModel, loading,
  } = useProviderModels({
    silent: true,
    withEffort: true,
    // Open on the saved choice, not the hook's own first pick.
    preferInitialProvider: (list) => list.find((p) => p.id === (snapshot.providerId || snapshot.activeProviderId)),
  });
  const [modelTouched, setModelTouched] = useState(false);
  const model = modelTouched ? selectedModel : (selectedProviderId === snapshot.providerId ? snapshot.model : selectedModel);

  const save = async () => {
    setSaving(true);
    const providerName = providers.find((p) => p.id === selectedProviderId)?.name;
    const saved = await saveDefaultModel({ mode, providerId: selectedProviderId, model, effort }, { providerName })
      .then(() => true, (error) => { toast.error(error.message || 'Could not save the default model'); return false; });
    setSaving(false);
    if (saved) onClose();
  };

  return (
    <Modal open onClose={onClose} ariaLabelledBy="default-model-title" size="lg" usePortal
      panelClassName="space-y-4 rounded-xl border border-port-border bg-port-card p-4">
      <h2 id="default-model-title" className="text-lg font-semibold text-white">Default model</h2>
      <fieldset className="space-y-2">
        <legend className="sr-only">How actions choose a model</legend>
        <label className="flex items-start gap-2 text-sm text-gray-200">
          <input type="radio" name="default-model-mode" checked={mode === 'auto'} onChange={() => setMode('auto')} className="mt-1" />
          <span>Auto <span className="block text-xs text-gray-500">{AUTO_HINT}</span></span>
        </label>
        <label className="flex items-start gap-2 text-sm text-gray-200">
          <input type="radio" name="default-model-mode" checked={mode === 'fixed'} onChange={() => setMode('fixed')} className="mt-1" />
          <span>Use this model for everything I run <span className="block text-xs text-gray-500">Also becomes the system default preset.</span></span>
        </label>
      </fieldset>
      {mode === 'fixed' && (
        <ProviderModelSelector
          providers={providers}
          selectedProviderId={selectedProviderId}
          selectedModel={model}
          availableModels={availableModels}
          onProviderChange={(id) => { setSelectedProviderId(id); setModelTouched(true); setSelectedModel(''); setEffort(''); }}
          onModelChange={(value) => { setModelTouched(true); setSelectedModel(value); }}
          effort={effort}
          onEffortChange={setEffort}
          loading={loading}
          disabled={saving}
          alwaysShowModel
          emptyModelOption="Provider default"
        />
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onClose} className="min-h-[44px] rounded-lg border border-port-border px-3 py-1.5 text-sm text-gray-200 hover:border-port-accent pointer-fine:sm:min-h-0">Cancel</button>
        <button type="button" onClick={save} disabled={saving || (mode === 'fixed' && !selectedProviderId)}
          className="min-h-[44px] rounded-lg bg-port-accent px-3 py-1.5 text-sm text-white hover:opacity-90 disabled:opacity-40 pointer-fine:sm:min-h-0">
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}
