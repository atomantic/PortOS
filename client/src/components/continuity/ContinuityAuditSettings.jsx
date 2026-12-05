import { useCallback, useId, useState } from 'react';
import useAsyncAction from '../../hooks/useAsyncAction.js';
import useListResource from '../../hooks/useListResource.js';
import useVisionModelIds from '../../hooks/useVisionModelIds.js';
import { getContinuityShot, saveContinuitySettings } from '../../services/apiContinuity.js';
import { getAiAssignments } from '../../services/apiSystem.js';
import { assignmentModelOptions, assignmentProviderOptions } from '../../lib/providers/providerAssignments.js';
import ListLoadError from '../ui/ListLoadError.jsx';
import { continuityButton, continuityInput } from './ContinuityEntityEditor.jsx';

const silent = { silent: true };

function AuditSettingsForm({ settings, providers, onSave }) {
  const id = useId();
  const [providerId, setProviderId] = useState(settings?.providerId ?? '');
  const [model, setModel] = useState(settings?.model ?? '');
  const [usePreviousFrame, setUsePreviousFrame] = useState(settings?.usePreviousFrame ?? false);
  const { idsByProvider } = useVisionModelIds();
  const options = assignmentProviderOptions({}, providers).filter(option => option.enabled);
  const models = assignmentModelOptions({ modelFilter: 'vision' }, providers, providerId, idsByProvider);
  const [save, saving] = useAsyncAction(onSave);
  return <form onSubmit={event => {
    event.preventDefault();
    void save({ providerId, model, usePreviousFrame });
  }}>
    <fieldset disabled={saving} className="space-y-2 rounded border border-port-border p-3">
      <legend>Keyframe continuity audit</legend>
      <p className="text-sm text-port-text-muted">Audit future renders using up to five vision calls per clip. Findings are saved with the clip.</p>
      <label htmlFor={`${id}-provider`} className="block">Vision provider
        <select id={`${id}-provider`} required className={continuityInput} value={providerId}
          onChange={event => { setProviderId(event.target.value); setModel(''); }}>
          <option value="">Choose provider</option>
          {options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
        </select>
      </label>
      <label htmlFor={`${id}-model`} className="block">Vision model
        <select id={`${id}-model`} required className={continuityInput} value={model} onChange={event => setModel(event.target.value)}>
          <option value="">Choose model</option>
          {models.map(value => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>
      <label htmlFor={`${id}-anchor`} className="flex gap-2">
        <input id={`${id}-anchor`} type="checkbox" checked={usePreviousFrame} onChange={event => setUsePreviousFrame(event.target.checked)} />
        Use the previous clip’s verified exit frame when no start frame is selected
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={continuityButton} disabled={!providerId || !model}>Save audit settings</button>
        {settings && <button type="button" className={continuityButton} onClick={() => save(null)}>Turn off audit</button>}
      </div>
    </fieldset>
  </form>;
}

export default function ContinuityAuditSettings({ scope, shotId, onChange }) {
  const { kind, id } = scope;
  const load = useCallback(async () => {
    const [shot, catalog] = await Promise.all([getContinuityShot({ kind, id }, shotId, silent), getAiAssignments(silent)]);
    return [{ settings: shot.settings, providers: catalog.providers }];
  }, [kind, id, shotId]);
  const { items, setItems, state, error, retry } = useListResource(load);
  const record = items[0];
  if (state === 'loading') return <p role="status">Loading vision models…</p>;
  if (state === 'error') return <ListLoadError what="audit settings" error={error} onRetry={retry} />;
  return <AuditSettingsForm key={JSON.stringify(record.settings)} {...record} onSave={async (settings) => {
    const saved = await saveContinuitySettings(scope, shotId, settings, silent);
    setItems([{ ...record, settings: saved.settings }]);
    onChange?.();
  }} />;
}
