import { useEffect, useRef } from 'react';
import { Save, X } from '../../icons';
import ProviderModelSelector from '../../ProviderModelSelector.jsx';
import AutoSizeTextarea from '../../ui/AutoSizeTextarea';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import { effortAwareModelOptions } from '../../../lib/providers/providerModels';
import { isCompositeProviderId } from '../../../lib/providers/providerRef.js';
import InstancePicker from '../InstancePicker';

export default function TaskItemInlineEditor({ task, idScope, editData, setEditData, saving = false, hasPromptField, canPinInstance, knownInstances, providers, isConfirmingDiscard, handleConfirmDiscard, cancelDiscardConfirm, handleSave, handleCancelEdit }) {
  const descriptionRef = useRef(null);
  // The Edit button that opened this editor unmounts with the toolbar, so start in the first field.
  useEffect(() => { descriptionRef.current?.focus(); }, []);
  const editProvider = providers?.find(p => p.id === editData.provider);
  const catalogResolvesProvider = !editProvider && isCompositeProviderId(editData.provider);
  const editModels = catalogResolvesProvider ? [] : effortAwareModelOptions(editProvider, editData.model);

  return (
    // A disabled fieldset locks every native control in the draft while a save is in flight.
    <fieldset disabled={saving} className="space-y-2 min-w-0 border-0 p-0 m-0" onPointerDown={e => e.stopPropagation()}>
      <AutoSizeTextarea
        ref={descriptionRef}
        value={editData.description}
        aria-label="Task description"
        onChange={e => setEditData(d => ({ ...d, description: e.target.value }))}
        className="w-full px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm min-h-[34px]"
      />
      {/* A textarea, not an input: for orchestrator tasks this holds the
          task's entire multi-line prompt, which is unreadable and
          unnavigable in a single-line field. Bounded rows + its own
          scroll so editing a long prompt doesn't stretch the card. */}
      {hasPromptField && (
        <textarea
          rows={4}
          placeholder="Prompt"
          aria-label="Task prompt"
          value={editData.prompt}
          onChange={e => setEditData(d => ({ ...d, prompt: e.target.value }))}
          className="w-full px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm font-mono resize-y overflow-auto"
        />
      )}
      <textarea
        rows={4}
        placeholder="Context"
        aria-label="Task context"
        value={editData.context}
        onChange={e => setEditData(d => ({ ...d, context: e.target.value }))}
        className="w-full px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm font-mono resize-y overflow-auto"
      />
      <ProviderModelSelector
        providers={providers}
        composeMethods={['cli', 'tui']}
        selectedProviderId={editData.provider}
        selectedModel={editData.model}
        availableModels={editModels}
        onProviderChange={provider => setEditData(d => ({
          ...d, provider, model: '', effort: '',
          ...(provider !== d.provider && Object.keys(d.executionOptions || {}).length ? { executionOptions: {} } : {}),
        }))}
        onModelChange={model => setEditData(d => ({ ...d, model }))}
        effort={editData.effort}
        onEffortChange={effort => setEditData(d => ({ ...d, effort }))}
        executionOptions={editData.executionOptions}
        onExecutionOptionsChange={executionOptions => setEditData(d => ({ ...d, executionOptions }))}
        emptyProviderOption="Auto"
        emptyModelOption="Auto"
        compact
        highlightToolUse
      />
      {canPinInstance && (
        <InstancePicker
          id={`task-target-instance-${idScope}-${task.id}`}
          value={editData.targetInstanceId}
          onChange={(next) => setEditData(d => ({ ...d, targetInstanceId: next }))}
          instances={knownInstances}
        />
      )}
      {isConfirmingDiscard(task.id) ? (
        <ConfirmButtonPair
          prompt="Discard unsaved changes?"
          confirmText="Discard"
          ariaLabel="Confirm discard task edits"
          tone="warning"
          onConfirm={handleConfirmDiscard}
          onCancel={cancelDiscardConfirm}
        />
      ) : (
        <div className="flex gap-2">
          <button
            onClick={handleSave}
            disabled={saving}
            className="flex items-center gap-1 text-sm px-3 py-2 min-h-[40px] text-port-success hover:text-port-success/80 bg-port-success/10 hover:bg-port-success/20 rounded transition-colors"
          >
            <Save size={14} aria-hidden="true" /> {saving ? 'Saving…' : 'Save'}
          </button>
          <button
            onClick={handleCancelEdit}
            disabled={saving}
            className="flex items-center gap-1 text-sm px-3 py-2 min-h-[40px] text-gray-400 hover:text-white bg-port-bg hover:bg-port-border rounded transition-colors"
          >
            <X size={14} aria-hidden="true" /> Cancel
          </button>
        </div>
      )}
    </fieldset>
  );
}
