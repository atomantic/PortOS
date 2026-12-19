import { useEffect, useRef, useState } from 'react';
import ProviderModelSelector from '../../../ProviderModelSelector';
import { AlertTriangle } from '../../../icons';
import useToolUseModelIds from '../../../../hooks/useToolUseModelIds.js';
import { localToolUseHint } from '../../../../lib/localModelHeuristics.js';
import { effectiveModelFor } from '../../../../lib/providers/providerModels.js';
import { providerModeSelectionPolicy } from '../../../../lib/providers/providerSelection.js';

// Compact provider/model/effort pins rendered directly on a schedule card, so
// the common "point this task at a different model and run it" loop doesn't
// require opening the config drawer. Presentational — the card owns the
// `useTaskModelPins` state so its Run button can gate on the same `saving` flag.
//
// `highlightToolUse` is on because a scheduled task IS an agent run: a task
// pinned to a local model that can't call tools narrates instead of working.
//
// `deferred` mounts a one-line summary button instead of the selects until the
// user activates it: a page with one card per task would otherwise duplicate
// every provider/model <option> per card (thousands of DOM nodes). The selects
// collapse back on Escape or when focus leaves for another control.
export default function TaskModelQuickControls({ pins, providers, loading = false, disabled = false, deferred = false }) {
  const [editing, setEditing] = useState(false);
  const rootRef = useRef(null);
  const summaryRef = useRef(null);
  const focusTarget = useRef(null);
  const { idsByProvider, loaded } = useToolUseModelIds(deferred && !pins.toolFree);

  useEffect(() => {
    const target = focusTarget.current;
    focusTarget.current = null;
    if (target === 'select') rootRef.current?.querySelector('select')?.focus();
    else if (target === 'summary') summaryRef.current?.focus();
  }, [editing]);

  const open = !deferred || editing;
  const activate = () => { focusTarget.current = 'select'; setEditing(true); };
  const collapse = (refocus) => { focusTarget.current = refocus ? 'summary' : null; setEditing(false); };
  // A dialog (the compose popover) lives outside this subtree; moving focus
  // into it must not unmount the selector that owns it.
  const onBlur = (e) => {
    const next = e.relatedTarget;
    if (!next || rootRef.current?.contains(next) || next.closest?.('[role="dialog"]') || pins.saving) return;
    collapse(false);
  };
  const onKeyDown = (e) => { if (e.key === 'Escape' && !pins.saving) { e.stopPropagation(); collapse(true); } };

  if (!open) {
    const provider = (providers || []).find((p) => p.id === pins.effectiveProviderId);
    const providerLabel = pins.providerId ? (provider?.name || pins.providerId) : pins.defaultProviderLabel;
    const summary = [providerLabel, pins.model || 'Default model', pins.effort].filter(Boolean).join(' · ');
    const toolWarn = loaded && !pins.toolFree
      && localToolUseHint(effectiveModelFor(provider, pins.model), provider, idsByProvider)?.toolCapable === false;
    return (
      <div className="px-4 py-2.5 border-t border-port-border">
        <button
          type="button"
          ref={summaryRef}
          onClick={activate}
          disabled={disabled}
          aria-label={`Change model: ${summary}`}
          className="flex w-full min-h-[36px] items-center gap-2 rounded-lg border border-port-border bg-port-bg px-3 py-1.5 text-left text-sm text-white hover:border-port-accent disabled:opacity-50"
        >
          <span className="min-w-0 flex-1 truncate">{loading ? 'Loading providers…' : summary}</span>
          {toolWarn && (
            <span className="inline-flex shrink-0 items-center gap-1 text-xs text-port-warning" title="Not a recognized tool-calling model">
              <AlertTriangle size={13} aria-hidden="true" />No known tool use
            </span>
          )}
        </button>
      </div>
    );
  }

  const {
    providerId, model, effort, executionOptions, changeExecutionOptions, effectiveProviderId, defaultProviderLabel,
    availableModels, saving, changeProvider, changeModel, changeEffort, toolFree,
  } = pins;

  return (
    <div ref={rootRef} onBlur={deferred ? onBlur : undefined} onKeyDown={deferred ? onKeyDown : undefined} className="px-4 py-2.5 border-t border-port-border">
      <ProviderModelSelector
        providers={providers || []}
        selectedProviderId={providerId}
        effectiveProviderId={effectiveProviderId}
        selectedModel={model}
        availableModels={availableModels}
        onProviderChange={changeProvider}
        onModelChange={changeModel}
        executionOptions={executionOptions} onExecutionOptionsChange={changeExecutionOptions}
        effort={effort}
        onEffortChange={changeEffort}
        emptyProviderOption={defaultProviderLabel}
        emptyModelOption="Default model"
        alwaysShowModel
        compact
        highlightToolUse={!toolFree}
        selectionPolicy={toolFree ? providerModeSelectionPolicy('direct-api') : undefined}
        loading={loading}
        disabled={disabled || saving}
      />
    </div>
  );
}
