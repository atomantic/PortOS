import { isUntrustedContentProvider } from '../../../../server/lib/untrustedContentSelection.js';

const INPUT_CLASS = 'w-full min-w-0 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-port-text pointer-coarse:min-h-11';
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MAX_ACTOR_PRESETS = 16;

// A preset is offered only providers the managed social sources may use; the
// server re-checks eligibility for each request's own source.
const eligible = provider => isUntrustedContentProvider(provider, 'social-reply');
const modelsOf = provider => (provider?.models?.length ? provider.models : provider?.defaultModel ? [provider.defaultModel] : []);

/**
 * Edit the operator's actor presets: the provider, model and effort a managed
 * app may name for its final "actor" model. Changes are saved with the panel.
 */
export default function ActorPresetsEditor({ presets, providers, onChange, disabled }) {
  const list = presets || [];
  const choices = providers.filter(eligible);
  const update = (index, fields) => onChange(list.map((preset, i) => (i === index ? { ...preset, ...fields } : preset)));
  const add = () => {
    const first = choices[0];
    onChange([...list, { id: `preset-${list.length + 1}`, providerId: first?.id || '', model: modelsOf(first)[0] || '', effort: null }]);
  };
  const ids = list.map(preset => preset.id);
  return (
    <div className="border-t border-port-border pt-4 space-y-3" data-testid="actor-presets-editor">
      <h4 className="text-sm font-medium text-white">Actor presets</h4>
      <p className="text-xs text-gray-400 max-w-2xl">A managed app names a preset to have a final model produce an output, such as a reply draft, from screened content and its analysis. Presets are shared by every source. Only eligible text API providers are offered, and each request re-checks eligibility for its source. PortOS takes no action on the output.</p>
      {list.length === 0 && <p className="text-xs text-gray-500">No actor presets.</p>}
      {list.map((preset, index) => {
        const provider = providers.find(item => item.id === preset.providerId);
        const invalidId = !ID_PATTERN.test(preset.id) || ids.indexOf(preset.id) !== index;
        return (
          <div key={index} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_8rem_auto] gap-2 items-end min-w-0" data-testid={`actor-preset-${index}`}>
            <div className="min-w-0">
              <label htmlFor={`actor-preset-id-${index}`} className="block text-xs text-gray-400 mb-1">Preset id</label>
              <input id={`actor-preset-id-${index}`} data-testid={`actor-preset-id-${index}`} className={INPUT_CLASS} value={preset.id} maxLength={48}
                aria-invalid={invalidId} onChange={event => update(index, { id: event.target.value.toLowerCase() })} />
              {invalidId && <p className="text-xs text-port-warning mt-1">Use unique lowercase letters, digits and hyphens.</p>}
            </div>
            <div className="min-w-0">
              <label htmlFor={`actor-preset-provider-${index}`} className="block text-xs text-gray-400 mb-1">Provider</label>
              <select id={`actor-preset-provider-${index}`} data-testid={`actor-preset-provider-${index}`} className={INPUT_CLASS} value={preset.providerId}
                onChange={event => {
                  const next = providers.find(item => item.id === event.target.value);
                  update(index, { providerId: event.target.value, model: modelsOf(next)[0] || '' });
                }}>
                {!provider && <option value={preset.providerId}>{preset.providerId ? `${preset.providerId} (unavailable)` : 'Choose a provider'}</option>}
                {provider && !eligible(provider) && <option value={provider.id}>{provider.name || provider.id} (not eligible)</option>}
                {choices.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
              </select>
            </div>
            <div className="min-w-0">
              <label htmlFor={`actor-preset-model-${index}`} className="block text-xs text-gray-400 mb-1">Model</label>
              <select id={`actor-preset-model-${index}`} data-testid={`actor-preset-model-${index}`} className={INPUT_CLASS} value={preset.model}
                onChange={event => update(index, { model: event.target.value })}>
                {!modelsOf(provider).includes(preset.model) && <option value={preset.model}>{preset.model || 'Choose a model'}</option>}
                {modelsOf(provider).map(model => <option key={model} value={model}>{model}</option>)}
              </select>
            </div>
            <div className="min-w-0">
              <label htmlFor={`actor-preset-effort-${index}`} className="block text-xs text-gray-400 mb-1">Effort</label>
              <select id={`actor-preset-effort-${index}`} data-testid={`actor-preset-effort-${index}`} className={INPUT_CLASS} value={preset.effort || ''}
                onChange={event => update(index, { effort: event.target.value || null })}>
                <option value="">Model default</option>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
              </select>
            </div>
            <button type="button" data-testid={`actor-preset-remove-${index}`} disabled={disabled}
              onClick={() => onChange(list.filter((_, i) => i !== index))}
              className="px-3 py-2 text-xs pointer-coarse:min-h-11 rounded border border-port-border text-gray-300 hover:bg-port-border/40 disabled:opacity-50">Remove</button>
          </div>
        );
      })}
      <button type="button" data-testid="actor-preset-add" disabled={disabled || list.length >= MAX_ACTOR_PRESETS || choices.length === 0} onClick={add}
        className="px-3 py-2 text-xs pointer-coarse:min-h-11 rounded border border-port-border text-gray-300 hover:bg-port-border/40 disabled:opacity-50">Add actor preset</button>
      {choices.length === 0 && <p className="text-xs text-port-warning">Configure an enabled text API provider to add a preset.</p>}
    </div>
  );
}

/** Whether every preset has a valid unique id, a provider and a model (the server schema's rules). */
export function actorPresetsValid(presets) {
  const list = presets || [];
  return list.every(preset => ID_PATTERN.test(preset.id) && preset.providerId && preset.model)
    && new Set(list.map(preset => preset.id)).size === list.length;
}
