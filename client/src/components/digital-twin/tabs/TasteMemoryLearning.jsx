/** When and on which model the aesthetic memory learns, and exactly what the last run sent. */
import { useState } from 'react';
import CollapsibleSection from '../../ui/CollapsibleSection';
import ListLoadError from '../../ui/ListLoadError';
import CronSchedulePicker from '../../CronSchedulePicker';
import ProviderModelSelector from '../../ProviderModelSelector';
import SentPromptPanel from '../../media/SentPromptPanel';
import { DefaultModelRunsOn } from '../../models/DefaultModelWidget';
import useAsyncAction from '../../../hooks/useAsyncAction';
import toast from '../../ui/Toast';
import useProviderList from '../../../hooks/useProviderList';
import { supportsStrictToolFreeOneShot } from '../../../lib/providers/providerSelection';
import { providerModelOptions, startingModelFor } from '../../../lib/providers/providerModels.js';
import { providerModelLabel } from '../../../lib/providers/providerAssignments';
import { describeRecurrence } from '../../../lib/cronHelpers';
import { patchSettingsSlice } from '../../../services/apiSystem.js';

function LearningSettings({ settings, onSaved }) {
  const providers = useProviderList();
  const [changes, setChanges] = useState(null);
  const draft = { ...settings, ...changes };
  const change = (patch) => setChanges((current) => ({ ...current, ...patch }));
  const [save, saving] = useAsyncAction(async () => {
    await patchSettingsSlice('tasteMemory', draft, { silent: true });
    onSaved(draft);
    setChanges(null);
    toast.success('Learning settings saved');
  });
  const usable = providers.items.filter(supportsStrictToolFreeOneShot);
  const chosen = usable.find(({ id }) => id === draft.providerId);
  const models = chosen ? providerModelOptions(chosen) : [];
  return (
    <div className="max-w-xl space-y-4">
      <label className="flex min-h-[44px] items-center gap-3 text-sm text-port-text">
        <input type="checkbox" className="h-4 w-4" checked={draft.enabled} onChange={(event) => change({ enabled: event.target.checked })} />
        Learn on a schedule
      </label>
      {draft.enabled && <CronSchedulePicker valueShape="recurrence" showAdvanced={false} value={draft.recurrence} onChange={(recurrence) => change({ recurrence })} />}
      {providers.state === 'error'
        ? <ListLoadError what="AI providers" error={providers.error} onRetry={providers.retry} />
        : (
          <ProviderModelSelector label="Model for learning" providers={usable} loading={providers.state === 'loading'} emptyProviderOption="Default model" compose={false}
            selectedProviderId={draft.providerId || ''} selectedModel={draft.model || ''} availableModels={models.filter(Boolean)}
            emptyModelOption={models.includes(null) ? 'Provider default' : undefined} alwaysShowModel={models.includes(null)}
            onProviderChange={(providerId) => change({ providerId: providerId || null, model: startingModelFor(usable.find(({ id }) => id === providerId)) || null })}
            onModelChange={(model) => change({ model: model || null })} />
        )}
      <p className="text-xs leading-relaxed text-port-text-muted">
        A run sends this model up to 80 of your choices with their prompts and notes, and what you listened to and watched most.
      </p>
      {/* aria-disabled: the press leaves nothing to do, and `disabled` would drop the keyboard focus. */}
      <button type="button" className="port-btn port-btn-tint min-h-[44px]" onClick={() => { if (changes) save(); }} disabled={saving} aria-disabled={!changes || undefined}>Save</button>
    </div>
  );
}

export default function TasteMemoryLearning({ data: { settings, lastRun }, selection, onSaved }) {
  const saved = Boolean(settings.providerId) && !selection.providerId;
  const providers = useProviderList({ enabled: saved });
  return (
    <div className="mt-1">
      {saved
        ? <p className="text-xs text-port-text-muted">Learn now runs on {providerModelLabel(providers.items, settings.providerId, settings.model)}</p>
        : <DefaultModelRunsOn label="Learn now runs on" />}
      <CollapsibleSection size="bar" label="Schedule and model" summary={settings.enabled ? describeRecurrence(settings.recurrence) : 'Off'}>
        <LearningSettings settings={settings} onSaved={onSaved} />
      </CollapsibleSection>
      {lastRun?.sentPrompt && (
        <CollapsibleSection size="bar" label="What the last run sent" summary={[lastRun.providerName, lastRun.model].filter(Boolean).join(' · ')}>
          <div className="text-xs"><SentPromptPanel sentPrompt={lastRun.sentPrompt} alwaysShowFull initiallyExpanded /></div>
        </CollapsibleSection>
      )}
    </div>
  );
}
