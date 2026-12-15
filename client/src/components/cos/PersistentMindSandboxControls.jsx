import { useEffect, useId, useRef, useState } from 'react';
import { getProviders } from '../../services/apiProviders.js';
import { updateCosConfig } from '../../services/apiAgents.js';
import ProviderModelSelector from '../ProviderModelSelector.jsx';

const serializeRoute = (route) => route && { providerId: route.providerId, model: route.model };

const serializeSettings = (capabilities) => JSON.stringify({
  enabled: capabilities?.delegateSandbox === true,
  workers: (capabilities?.sandboxDelegation?.workers ?? []).map(serializeRoute),
  evaluator: serializeRoute(capabilities?.sandboxDelegation?.evaluator ?? null),
});

function savedDraft(snapshot) {
  const { enabled, evaluator, workers } = JSON.parse(snapshot);
  return {
    snapshot,
    dirty: false,
    enabled,
    evaluator,
    workers: workers.map((route, index) => ({ key: `saved-${index}`, route })),
  };
}

export default function PersistentMindSandboxControls({ capabilities, disabled, onSaved, onSavingChange }) {
  const id = useId();
  const nextWorkerId = useRef(0);
  const saveLock = useRef(false);
  const [providers, setProviders] = useState([]);
  const snapshot = serializeSettings(capabilities);
  const [draft, setDraft] = useState(() => savedDraft(snapshot));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const { dirty, enabled, evaluator, workers } = draft;

  if (draft.snapshot !== snapshot) {
    const currentSettings = { delegateSandbox: enabled, sandboxDelegation: { evaluator, workers: workers.map(({ route }) => route) } };
    setDraft(dirty || serializeSettings(currentSettings) === snapshot ? { ...draft, snapshot } : savedDraft(snapshot));
  }

  useEffect(() => {
    const controller = new AbortController();
    getProviders({ silent: true, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      setProviders((result.providers || []).filter((provider) => provider.type === 'api' && provider.enabled !== false));
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message || 'Could not load API models');
    });
    return () => controller.abort();
  }, []);

  const edit = (change) => setDraft((current) => ({ ...current, ...change(current), dirty: true }));
  const renderRoute = (route, key, label, change) => {
    const provider = providers.find((entry) => entry.id === route?.providerId);
    const models = provider?.models || [];
    return <ProviderModelSelector id={`${id}-${key}`} providers={providers}
      selectedProviderId={route?.providerId || ''} selectedModel={route?.model || ''}
      availableModels={route?.model && !models.includes(route.model) ? [route.model, ...models] : models}
      label={`${label} provider`}
      modelLabel={`${label} model`}
      emptyProviderOption="Select API provider" emptyModelOption="Select model" alwaysShowModel compose={false} disabled={disabled || saving} modelDisabled={!provider}
      onProviderChange={(providerId) => change({ providerId, model: providers.find((entry) => entry.id === providerId)?.models?.[0] || '' })}
      onModelChange={(model) => change({ ...route, model })} />;
  };
  const incomplete = !evaluator?.model || !evaluator?.providerId || !workers.length
    || workers.some(({ route }) => !route.providerId || !route.model
      || (route.providerId === evaluator.providerId && route.model === evaluator.model));
  const saveDisabled = disabled || saving || (enabled && incomplete)
    || workers.some(({ route }) => !route.providerId || !route.model)
    || (evaluator && (!evaluator.providerId || !evaluator.model));
  const save = async () => {
    if (saveLock.current || saveDisabled) return;
    saveLock.current = true;
    setSaving(true);
    setError(null);
    try {
      onSavingChange?.(true);
      const patch = { delegateSandbox: enabled, sandboxDelegation: { evaluator, workers: workers.map(({ route }) => route) } };
      const result = await updateCosConfig({ persistentMindCapabilities: patch }, { silent: true });
      const saved = result.persistentMindCapabilities || { ...capabilities, ...patch };
      setDraft((current) => ({ ...current, dirty: false }));
      onSaved?.(saved);
    } catch (failure) {
      setError(failure.message || 'Could not save delegation access');
    } finally {
      saveLock.current = false;
      setSaving(false);
      onSavingChange?.(false);
    }
  };
  return <section className="rounded border border-port-border p-4 space-y-3" aria-labelledby={`${id}-heading`}>
    <h3 id={`${id}-heading`} className="font-semibold text-port-text">Tool-free model delegation</h3>
    <p className="text-sm text-port-text-muted">Let the mind send a context packet to an approved API model and have a different model check the result. Neither model gets tools or runs the output. Leave credentials and private records out of the packet.</p>
    <label htmlFor={`${id}-enabled`} className="flex gap-2 text-sm text-port-text">
      <input id={`${id}-enabled`} type="checkbox" checked={enabled} disabled={disabled || saving} onChange={(event) => {
        const checked = event.target.checked;
        edit(() => ({ enabled: checked }));
      }} /> Allow tool-free delegation
    </label>
    <p className="text-sm text-port-text">Trusted evaluator</p>
    {renderRoute(evaluator, 'evaluator', 'Evaluator', (route) => edit(() => ({ evaluator: route })))}
    {evaluator && <button type="button" disabled={disabled || saving} className="min-h-10 text-sm text-port-text-muted" onClick={() => edit(() => ({ evaluator: null }))}>Clear evaluator</button>}
    <p className="text-sm text-port-text">Approved workers</p>
    {workers.map(({ key, route }, index) => <div key={key} className="flex flex-wrap gap-2 items-end">
      {renderRoute(route, `worker-${key}`, `Worker ${index + 1}`, (next) => edit((current) => ({
        workers: current.workers.map((worker) => worker.key === key ? { key, route: next } : worker),
      })))}
      <button type="button" disabled={disabled || saving} className="min-h-10 text-sm text-port-text-muted" aria-label={`Remove worker ${index + 1}`} onClick={() => edit((current) => ({
        workers: current.workers.filter((worker) => worker.key !== key),
      }))}>Remove</button>
    </div>)}
    <button type="button" disabled={disabled || saving || workers.length >= 20} className="min-h-10 rounded border border-port-border px-3 text-sm text-port-text" onClick={() => {
      const key = `new-${nextWorkerId.current++}`;
      edit((current) => ({ workers: [...current.workers, { key, route: { providerId: '', model: '' } }] }));
    }}>Add worker</button>
    {enabled && incomplete && <p className="text-xs text-port-warning">Select at least one worker and a different trusted evaluator before enabling.</p>}
    <button type="button" disabled={saveDisabled} className="min-h-10 rounded bg-port-accent px-3 text-sm text-white disabled:opacity-50" onClick={save}>{saving ? 'Saving…' : 'Save delegation access'}</button>
    {dirty && <button type="button" disabled={disabled || saving} className="min-h-10 rounded border border-port-border px-3 text-sm text-port-text" onClick={() => {
      setDraft(savedDraft(snapshot));
      setError(null);
    }}>Cancel delegation changes</button>}
    {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
  </section>;
}
