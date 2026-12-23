import { useId, useLayoutEffect, useRef } from 'react';
import useProviderModels from '../../hooks/useProviderModels';
import { updateCosConfig } from '../../services/apiAgents.js';
import useLocalModels from '../../hooks/useLocalModels';
import { modelCapabilityInfo } from '../../lib/localModelHeuristics.js';
import ModelCapabilitySummary from '../models/ModelCapabilitySummary.jsx';
import ProviderModelSelector from '../ProviderModelSelector';
import toast from '../ui/Toast';
import { mindProviderSelectionPolicy } from '../../lib/mindThinkingPresets.js';
import { supportsToolFreeOneShot, supportsStrictToolFreeOneShot } from '../../lib/providers/providerSelection.js';
import LocalPersistentMindSetupCard from '../settings/LocalPersistentMindSetupCard.jsx';
import useMindConfigDraft from './mind/useMindConfigDraft.js';
import MindDraftServerChanged from './mind/MindDraftServerChanged.jsx';

const DEFAULT_PROFILE = {
  schemaVersion: 1,
  enabled: false,
  allowSandboxedProviderTools: false,
  providerId: '',
  model: '',
  effort: '',
  thinkingInterface: 'text',
  wakeIntervalMinutes: 30,
};

const WAKE_INTERVAL_OPTIONS = [
  [0, 'Continuous (no delay)'],
  [1, 'Up to 1 minute after each turn'],
  [5, 'Up to 5 minutes after each turn'],
  [15, 'Up to 15 minutes after each turn'],
  [30, 'Up to 30 minutes after each turn'],
  [60, 'Up to 1 hour after each turn'],
  [120, 'Up to 2 hours after each turn'],
  [240, 'Up to 4 hours after each turn'],
  [480, 'Up to 8 hours after each turn'],
  [1_440, 'Up to 1 day after each turn'],
  [10_080, 'Up to 1 week after each turn'],
];

// The Mind status response additionally carries effectiveModel/ready/readyError.
// Only persisted profile fields belong in the editable draft and strict config write.
const normalizeProfile = (profile) => ({
  ...Object.fromEntries(Object.entries(DEFAULT_PROFILE).map(([key, value]) => [key, profile?.[key] ?? value])),
  providerId: profile?.providerId || '',
  model: profile?.model || '',
  effort: profile?.effort || '',
});

export default function PersistentMindProfileControls({
  profile,
  disabled = false,
  onSaved,
  onSavingChange,
}) {
  const enabledId = useId();
  const wakeIntervalId = useId();
  const providerToolsId = useId();
  const {
    providers,
    availableModels,
    retry: reloadProviders,
    setSelectedProviderId,
    setSelectedModel,
  } = useProviderModels({ allowDefault: true, withEffort: true, silent: true });
  const {
    capabilitiesByBackend,
    recommendations,
    loading: localModelsLoading,
  } = useLocalModels();
  const form = useMindConfigDraft({ id: 'profile', server: normalizeProfile(profile), onSavingChange });
  const { values: draft, saving } = form;
  // Two saves can start in one tick (a model change that clears an incompatible
  // effort), so the newest draft is mirrored synchronously, ahead of the render.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const publishedProfileRef = useRef(draft);
  const selectedProvider = providers.find((provider) => provider.id === draft.providerId) || null;
  // Persistent mind requires an explicit model pin. Keep the capability panel
  // on the stored value instead of previewing the provider default, which could
  // make an invalid/unpinned profile look runnable.
  const capabilityModel = draft.model;
  const capabilityInfo = modelCapabilityInfo(selectedProvider, capabilityModel, {
    capabilitiesByBackend,
    recommendations,
    loading: localModelsLoading,
  });
  const selectionPolicy = mindProviderSelectionPolicy(draft.allowSandboxedProviderTools);
  const blockedProvider = selectedProvider && !selectionPolicy.provider(selectedProvider);
  const readOnlyProvider = supportsToolFreeOneShot(selectedProvider) && !supportsStrictToolFreeOneShot(selectedProvider);

  // Keeps the provider hook's selection on the draft, whether the change was an
  // edit, a rollback or an adopted server value. The setters are deliberately not
  // dependencies: simple host-page test mocks return fresh functions every render.
  // A layout effect, so the hook's selection is in step with the draft the
  // selectors render, never one commit behind it.
  useLayoutEffect(() => {
    setSelectedProviderId(draft.providerId);
    setSelectedModel(draft.model);
  }, [draft.providerId, draft.model]);

  const save = (patch) => form.runSave(async () => {
    const current = draftRef.current;
    const providerChanged = patch.providerId !== undefined && patch.providerId !== current.providerId;
    const next = {
      ...current,
      ...patch,
      ...(providerChanged && patch.model === undefined ? { model: '' } : {}),
      ...(providerChanged && patch.effort === undefined ? { effort: '' } : {}),
    };
    const previous = current;
    draftRef.current = next;
    form.replace(next);
    try {
      await updateCosConfig({ persistentMindProfile: next }, { silent: true });
      toast.success('Persistent mind profile updated');
      // Only the newest saved snapshot is published, so an earlier response
      // cannot reset a later optimistic update.
      if (draftRef.current === next) {
        publishedProfileRef.current = next;
        form.markSaved(next);
        onSaved?.(next);
      }
    } catch (error) {
      if (draftRef.current === next) {
        draftRef.current = previous;
        form.replace(previous);
        if (publishedProfileRef.current !== previous) {
          publishedProfileRef.current = previous;
          onSaved?.(previous);
        }
      }
      toast.error(error.message);
    }
  });

  return (
    <div className="space-y-3">
      <MindDraftServerChanged draft={form} />
      {!disabled && !draft.providerId && !draft.model && <LocalPersistentMindSetupCard
        compact
        onApplied={(result) => {
          if (result?.providerId) void reloadProviders();
          if (!result?.profile) return;
          const next = normalizeProfile(result.profile);
          draftRef.current = next;
          publishedProfileRef.current = next;
          form.load(next);
          onSaved?.(next);
        }}
      />}
      <div className="flex items-start justify-between gap-4">
        <div>
          <label htmlFor={enabledId} className="text-sm text-port-text">Enable persistent mind profile</label>
          <p className="mt-0.5 text-xs text-port-text-muted">
            Pins text reasoning to one AI provider and model. Saving this profile never starts a turn or downloads a model.
          </p>
        </div>
        <input
          id={enabledId}
          type="checkbox"
          checked={draft.enabled}
          disabled={disabled || saving}
          onChange={(event) => save({ enabled: event.target.checked })}
          className="mt-1 h-4 w-4 accent-port-accent disabled:opacity-50"
        />
      </div>
      <div className="flex items-start justify-between gap-4">
        <div>
          <label htmlFor={providerToolsId} className="text-sm text-port-text">Allow read-only provider tools</label>
          <p id={`${providerToolsId}-help`} className="mt-0.5 text-xs text-port-text-muted">
            Include sandboxed CLI providers such as Codex CLI. They can read accessible local files during unattended turns and include their contents in replies.
          </p>
        </div>
        <input
          id={providerToolsId}
          aria-describedby={`${providerToolsId}-help`}
          type="checkbox"
          checked={draft.allowSandboxedProviderTools}
          disabled={disabled || saving}
          onChange={(event) => save({ allowSandboxedProviderTools: event.target.checked })}
          className="mt-1 h-4 w-4 accent-port-accent disabled:opacity-50"
        />
      </div>
      <ProviderModelSelector
        providers={providers}
        selectionPolicy={selectionPolicy}
        modelDisabled={Boolean(blockedProvider)}
        selectedProviderId={draft.providerId}
        selectedModel={draft.model}
        availableModels={availableModels}
        effort={draft.effort}
        disabled={disabled || saving || !draft.enabled}
        emptyProviderOption="Select an AI provider"
        emptyModelOption="Select a model" includeDefaultModel
        alwaysShowModel
        highlightToolUse
        layout="stacked"
        label="AI provider"
        onProviderChange={(providerId) => {
          // Pin the provider's own default so a provider pick alone is runnable;
          // the model select still changes it.
          const defaultModel = providers.find((provider) => provider.id === providerId)?.defaultModel;
          const model = typeof defaultModel === 'string' ? defaultModel : '';
          setSelectedProviderId(providerId);
          setSelectedModel(model);
          save({ providerId, model });
        }}
        onModelChange={(model) => {
          setSelectedModel(model);
          save({ model });
        }}
        onEffortChange={(effort) => save({ effort })}
      />
      <div>
        <label htmlFor={wakeIntervalId} className="block text-sm font-medium text-port-text">Wake cadence</label>
        <select
          id={wakeIntervalId}
          aria-describedby={`${wakeIntervalId}-help`}
          value={draft.wakeIntervalMinutes}
          disabled={disabled || saving || !draft.enabled}
          onChange={(event) => save({ wakeIntervalMinutes: Number(event.target.value) })}
          className="mt-1 w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text disabled:cursor-not-allowed disabled:opacity-50"
        >
          {!WAKE_INTERVAL_OPTIONS.some(([minutes]) => minutes === draft.wakeIntervalMinutes) && (
            <option value={draft.wakeIntervalMinutes}>Up to {draft.wakeIntervalMinutes} minutes after each turn</option>
          )}
          {WAKE_INTERVAL_OPTIONS.map(([minutes, label]) => <option key={minutes} value={minutes}>{label}</option>)}
        </select>
        <p id={`${wakeIntervalId}-help`} className="mt-1 text-xs text-port-text-muted">
          The wait starts when the previous turn finishes. Continuous makes the next self-directed turn eligible immediately.
          With a timed setting, the mind can request an earlier wake. Queued messages can also wake it early.
          Shorter waits use the selected provider more often.
        </p>
      </div>
      <ModelCapabilitySummary
        provider={selectedProvider}
        model={capabilityModel}
        {...capabilityInfo}
      />
      {blockedProvider && (
        <p role="status" className="rounded border border-port-error/30 bg-port-error/10 px-3 py-2 text-xs text-port-error">
          {readOnlyProvider
            ? 'The saved provider requires read-only provider tools. Enable them above or choose another provider.'
            : 'The saved provider cannot run in a supported unattended mode. Choose another provider.'}
        </p>
      )}
      <p className="text-xs text-port-text-muted">
        Thinking effort appears when the selected provider and model support it. An unavailable or invalid pin pauses the mind instead of falling back; agent-task authority is granted separately below.
      </p>
    </div>
  );
}
