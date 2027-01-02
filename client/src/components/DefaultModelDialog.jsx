/**
 * Edits the default AI provider, model, and effort with snapshot and onClose.
 *
 * Editor for the default model: a provider, model and effort picker opened on
 * what runs now. A save applies to this browser, or with "Set as system
 * default" becomes the active provider's default. Loaded on first open of
 * DefaultModelWidget.
 */
import { useRef, useState } from 'react';
import Modal from './ui/Modal';
import toast from './ui/Toast';
import ProviderModelSelector from './ProviderModelSelector';
import useProviderModels from '../hooks/useProviderModels';
import { clearBrowserPick, saveDefaultModel } from '../hooks/useDefaultModel';
import { isCompositeProviderId } from '../lib/providers/providerRef.js';
import { isMoaProvider, isMoaProviderId } from '../lib/providers/providerTypes';
import { describeSelection } from './defaultModelLabel';

export default function DefaultModelDialog({ snapshot, onClose }) {
  const titleRef = useRef(null);
  const [effort, setEffort] = useState(snapshot.effort);
  const [system, setSystem] = useState(false);
  const [saving, setSaving] = useState(false);
  const {
    providers, selectedProviderId, selectedModel, availableModels, setSelectedProviderId, setSelectedModel, loading,
  } = useProviderModels({
    silent: true,
    withEffort: true,
    // Open on what runs now, not the hook's own first pick. A custom combination is never in the list.
    preferInitialProvider: (list) => list.find((p) => p.id === snapshot.providerId)
      || (isCompositeProviderId(snapshot.providerId) ? { id: snapshot.providerId } : undefined),
  });
  const [modelTouched, setModelTouched] = useState(false);
  const model = modelTouched || selectedProviderId !== snapshot.providerId ? selectedModel : snapshot.model;

  // The active provider is a saved preset, so a combination can only be this browser's pick.
  const combination = isCompositeProviderId(selectedProviderId);

  const save = async () => {
    setSaving(true);
    const record = providers.find((p) => p.id === selectedProviderId);
    const toolFreeOneShot = combination || isMoaProviderId(selectedProviderId) || isMoaProvider(record)
      ? true
      : (typeof record?.toolFreeOneShot === 'boolean' ? record.toolFreeOneShot : null);
    const pick = { providerId: selectedProviderId, providerName: record?.name, model, effort, toolFreeOneShot };
    const saved = await saveDefaultModel(pick, { system, stored: record })
      .then(() => true, (error) => { toast.error(error.message || 'Could not save the model'); return false; });
    setSaving(false);
    if (saved) onClose();
  };

  const useSystem = () => { clearBrowserPick(); onClose(); };

  return (
    <Modal open onClose={onClose} ariaLabelledBy="default-model-title" initialFocusRef={titleRef} size="lg" usePortal
      panelClassName="space-y-4 rounded-xl border border-port-border bg-port-card p-4">
      <h2 ref={titleRef} tabIndex={-1} id="default-model-title" className="text-lg font-semibold text-white">Default model</h2>
      <ProviderModelSelector
        providers={providers}
        selectedProviderId={selectedProviderId}
        selectedModel={model}
        availableModels={availableModels}
        onProviderChange={(id) => {
          setSelectedProviderId(id);
          setModelTouched(false);
          setEffort(providers.find((p) => p.id === id)?.effort || '');
        }}
        onModelChange={(value) => { setModelTouched(true); setSelectedModel(value); }}
        effort={effort}
        onEffortChange={setEffort}
        loading={loading}
        disabled={saving}
        compose={!system}
        alwaysShowModel
        emptyModelOption="Provider default"
      />
      <label className="flex items-start gap-2 text-sm text-gray-200">
        <input type="checkbox" checked={system} onChange={(event) => setSystem(event.target.checked)} disabled={saving || combination} className="mt-1" />
        <span>
          Set as system default
          <span className="block text-xs text-gray-500">
            {combination ? 'Save this combination as a preset to make it the system default.'
              : system ? 'Background agents with no model of their own follow it too.'
                : `Off: only this browser. System default is ${describeSelection(snapshot.system)}.`}
          </span>
        </span>
      </label>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {snapshot.source === 'browser' && (
          <button type="button" onClick={useSystem} disabled={saving}
            className="mr-auto min-h-[44px] rounded-lg border border-port-border px-3 py-1.5 text-xs text-gray-300 hover:border-port-accent pointer-fine:sm:min-h-0">
            Use system default
          </button>
        )}
        <button type="button" onClick={onClose} className="min-h-[44px] rounded-lg border border-port-border px-3 py-1.5 text-sm text-gray-200 hover:border-port-accent pointer-fine:sm:min-h-0">Cancel</button>
        <button type="button" onClick={save} disabled={saving || !selectedProviderId}
          className="port-btn port-btn-primary min-h-[44px] pointer-fine:sm:min-h-0">
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}
