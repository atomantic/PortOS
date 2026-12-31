import { LOCAL_MODEL_ENGINES } from '../../../../server/lib/ui/copyGlossary.js';
import { classifierControlsLink } from './decisionClassifierLinks.js';
import { Link, useLocation, useSearchParams } from '../../lib/router/index.js';
import { useEffect, useRef, useState } from 'react';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem.js';
import { getProviders } from '../../services/apiProviders.js';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import useListResource from '../../hooks/useListResource.js';
import { Cpu, Gauge, SlidersHorizontal, Users } from '../icons';
import GuardDisclosure from './GuardDisclosure.jsx';
import { formatCount } from '../../lib/formatters';
import ProviderModelSelector from '../ProviderModelSelector';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import DraftNumber from '../ui/DraftNumber';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';
import ActorPresetsEditor, { actorPresetsValid } from './ActorPresetsEditor.jsx';
import { isUntrustedContentProvider, selectUntrustedContentProvider } from '../../../../server/lib/untrustedContentSelection.js';
import {
  PRIVATE_UNTRUSTED_CONTENT_SOURCES,
  UNTRUSTED_CONTENT_SOURCES,
  UNTRUSTED_CONTENT_SOURCE_LABELS,
} from '../../lib/untrustedContentSources';

const SOURCES = [
  ['defaults', 'Shared defaults'],
  ...UNTRUSTED_CONTENT_SOURCES.map(source => [source, UNTRUSTED_CONTENT_SOURCE_LABELS[source] || source]),
];
const PRIVATE_SOURCES = PRIVATE_UNTRUSTED_CONTENT_SOURCES;
const fetchProviders = () => getProviders({ silent: true }).then(({ providers }) => {
  if (!Array.isArray(providers)) throw new Error('Invalid provider list');
  return providers;
});
const windowOf = ({ untrustedContentWindows }, model) => {
  const byModel = untrustedContentWindows?.byModel;
  return byModel && Object.hasOwn(byModel, model) ? byModel[model] : untrustedContentWindows?.defaultWindow;
};
const INPUT_CLASS = 'w-full min-w-0 px-3 py-1.5 min-h-9 bg-port-bg border border-port-border rounded-lg text-sm text-port-text pointer-coarse:min-h-11 pointer-coarse:text-base';
const LABEL_CLASS = 'block text-xs text-port-text-muted mb-1';
const FIELD_PAIR = 'grid grid-cols-1 @min-[23rem]/policy:grid-cols-2 gap-2';

/**
 * `onActorPresetsSaved(ids)` reports the stored actor preset ids after each successful save, so a sibling that
 * offers them (managed app credentials) applies the change without a refetch.
 */
const JEV_MODE_LABELS = { off: 'Shadow', disabled: 'Disabled', prefer: 'Prefer', only: 'Only' };

export default function UntrustedContentPolicyPanel({ onActorPresetsSaved, onSaved } = {}) {
  const [config, setConfig] = useState(null);
  const [saved, setSaved] = useState(null);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const sourceSelect = useRef(null);
  const loaded = Boolean(config);
  useEffect(() => {
    if (loaded && location.hash === '#abuse-policy-source') sourceSelect.current?.focus();
  }, [loaded, location]);
  const requestedSource = params.get('source');
  const source = UNTRUSTED_CONTENT_SOURCES.includes(requestedSource) ? requestedSource : 'defaults';
  const setSource = next => setParams(current => {
    if (next === 'defaults') current.delete('source');
    else current.set('source', next);
    return current;
  }, { preserveScroll: true });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const { items: providers, state: providerState, retry: retryProviders } = useListResource(fetchProviders, { retainOnRetry: true });
  useSocketEvent('providers:changed', retryProviders, { reconcile: retryProviders });
  const load = () => getSettings({ silent: true }).then(settings => {
    const policy = settings.untrustedContent || {};
    setConfig(policy); setSaved(JSON.stringify(policy)); setError('');
  }).catch(() => setError('Could not load content policies. Retry before editing.'));
  useEffect(() => { load(); }, []);

  const policy = source === 'defaults' ? config?.defaults || {} : config?.sources?.[source] || {};
  const isPrivate = PRIVATE_SOURCES.includes(source);
  const inheritedLayers = [config?.defaults || {}, isPrivate && source !== 'messages' ? config?.sources?.messages || {} : {}];
  const mergeLayers = layers => layers.reduce((merged, layer) => ({
    ...merged,
    ...(Object.hasOwn(layer, 'providerId') && layer.providerId !== merged.providerId ? { model: null } : {}),
    ...layer,
  }), {});
  const defaults = mergeLayers(inheritedLayers);
  const effective = mergeLayers([...inheritedLayers, policy]);
  const inheritanceName = isPrivate && source !== 'messages' ? 'message defaults' : 'shared defaults';
  const isNonDefault = source !== 'defaults';
  const hasProviderOverride = isNonDefault && Object.hasOwn(policy, 'providerId');
  const hasModelOverride = isNonDefault && Object.hasOwn(policy, 'model');
  const inheritsModel = isNonDefault && !hasModelOverride && (!hasProviderOverride || policy.providerId === defaults.providerId);
  const inheritedModel = inheritsModel ? defaults.model : null;
  const selectedProvider = providers.find(provider => provider.id === effective.providerId);
  const defaultProvider = providers.find(provider => provider.id === defaults.providerId);
  const defaultProviderModels = defaultProvider?.models?.length
    ? defaultProvider.models.map(item => (typeof item === 'string' ? item : item?.id)).filter(Boolean)
    : defaultProvider?.defaultModel ? [defaultProvider.defaultModel] : [];
  const eligibleProvider = provider => isUntrustedContentProvider(provider, source);
  const resolution = selectUntrustedContentProvider({ providers, policy: effective, source, windowOf });
  const pinned = Boolean(effective.providerId);
  const privacyNote = isPrivate ? 'Private messages use local APIs only.'
    : source === 'defaults' ? 'Public and managed social content may use cloud APIs.'
      : source === 'social-message' ? 'Cloud APIs may receive social private messages.' : 'Cloud APIs may receive public sources.';
  const problem = resolution.code === 'untrusted-content-provider-unavailable'
    ? (pinned ? 'The pinned provider is not available for this source.' : 'No eligible API provider is available for this source.')
    : (pinned ? 'The pinned provider has no default model. Pick an installed model.' : 'No eligible API provider has a default model. Pick an installed model.');
  const patch = fields => setConfig(current => source === 'defaults'
    ? { ...current, defaults: { ...current?.defaults, ...fields } }
    : { ...current, sources: { ...current?.sources, [source]: { ...current?.sources?.[source], ...fields } } });
  // Removing the key is what re-inherits; writing a null/'' would pin the
  // source to an explicit empty value the resolver would then layer on.
  const clearFields = (...names) => {
    if (!names.some(name => Object.hasOwn(policy, name))) return;
    const rest = { ...policy };
    for (const name of names) delete rest[name];
    setConfig(current => source === 'defaults'
      ? { ...current, defaults: rest }
      : { ...current, sources: { ...current.sources, [source]: rest } });
  };
  const clearField = name => clearFields(name);
  const resetProvider = () => {
    // Only keep a local model override when the provider itself is not changing
    // and the model is valid on the inherited provider; otherwise clear both
    // atomically so a stale model or explicit null cannot pair with the default provider.
    const keepModel = hasModelOverride
      && Boolean(policy.model)
      && Boolean(defaults.providerId)
      && policy.providerId === defaults.providerId
      && defaultProviderModels.includes(policy.model);
    if (keepModel) clearFields('providerId');
    else clearFields('providerId', 'model');
  };
  const dirty = Boolean(config) && JSON.stringify(config) !== saved;
  const leaveGuard = useUnsavedChangesGuard(dirty);
  // A preset exists for a managed app only once it is stored: adding one edits this form.
  const presetsUnsaved = Boolean(config) && JSON.stringify(config.actorPresets || []) !== JSON.stringify(JSON.parse(saved).actorPresets || []);
  const presetsValid = actorPresetsValid(config?.actorPresets);
  const canSave = dirty && !saving && presetsValid;
  const save = () => {
    if (!canSave) return;
    setSaving(true);
    patchSettingsSlice('untrustedContent', config).then(() => {
      setSaved(JSON.stringify(config));
      onActorPresetsSaved?.((config.actorPresets || []).map(preset => preset.id));
      onSaved?.();
      toast.success('Content safety policies saved');
    }).catch(() => {}).finally(() => setSaving(false));
  };

  return (
    <section className="@container/policy min-w-0 rounded-xl border border-port-border bg-port-card px-3 pt-3 pb-1 @xl/guard:px-4 @xl/guard:pt-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm @min-[28rem]/policy:text-base font-semibold">
          <SlidersHorizontal size={17} aria-hidden="true" className="shrink-0 text-port-accent" /> Source policies
        </h3>
        {config && <div className="flex flex-wrap items-center gap-2">
          {dirty && !saving && <span className="text-xs text-port-warning">Unsaved</span>}
          <button type="submit" form="abuse-policy" disabled={!canSave} className="port-btn port-btn-primary"
            aria-label={saving ? 'Saving…' : 'Save content policies'}>{saving ? 'Saving…' : 'Save'}</button>
        </div>}
      </div>
      {error && <p role="alert" className="text-sm text-port-warning">{error} <button type="button" onClick={load} className="port-btn port-btn-secondary">Retry</button></p>}
      {!config ? !error && <p className="text-sm text-port-text-muted">Loading policies…</p> : (
        <form id="abuse-policy" onSubmit={event => { event.preventDefault(); save(); }}>
          <fieldset disabled={saving} className="min-w-0">
            <div className="space-y-3 pb-3">
              <div className={FIELD_PAIR}>
                <div>
                  <label htmlFor="abuse-policy-source" className={LABEL_CLASS}>Source</label>
                  <select ref={sourceSelect} id="abuse-policy-source" value={source} onChange={event => setSource(event.target.value)} className={INPUT_CLASS}>
                    {SOURCES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </div>
                <div>
                  <label htmlFor="abuse-policy-classifier" className={LABEL_CLASS}>Classifier requirement</label>
                  <select id="abuse-policy-classifier" value={policy.classifierMode || ''} onChange={event => {
                    const value = event.target.value;
                    if (value) patch({ classifierMode: value });
                    else clearField('classifierMode');
                  }} className={INPUT_CLASS}>
                    <option value="">{source === 'defaults' ? 'Required (default)' : `${defaults.classifierMode === 'optional' ? 'Optional' : 'Required'} · ${inheritanceName}`}</option>
                    <option value="required">Required</option>
                    <option value="optional">Optional</option>
                  </select>
                </div>
              </div>
              {effective.classifierMode === 'optional' && <p className="text-xs text-port-warning">Only machines that never installed the classifier can use rules alone. Those checks miss attacks a classifier could catch. Partial or failed installs still block.</p>}
              <div className="[&>div]:grid-cols-1 @min-[23rem]/policy:[&>div]:grid-cols-2">
                <ProviderModelSelector
                  providers={providers}
                  selectedProviderId={isNonDefault && !hasProviderOverride ? '' : (policy.providerId || '')}
                  effectiveProviderId={isNonDefault && !hasProviderOverride ? (defaults.providerId || '') : undefined}
                  effectiveDefaultModel={inheritedModel || undefined}
                  selectedModel={isNonDefault && !hasModelOverride ? '' : (policy.model || '')}
                  availableModels={selectedProvider?.models?.length ? selectedProvider.models : selectedProvider?.defaultModel ? [selectedProvider.defaultModel] : []}
                  onProviderChange={providerId => patch({ providerId: providerId || null, model: null })}
                  onModelChange={model => patch({ model: model || null })}
                  label="Analysis API provider"
                  loading={providerState === 'loading'}
                  disabled={providerState !== 'ready'}
                  selectionPolicy={{ provider: eligibleProvider }}
                  emptyProviderOption={isNonDefault && !hasProviderOverride
                    ? (defaults.providerId ? `Inherited · ${inheritanceName}` : `Automatic · ${inheritanceName}`)
                    : 'Automatic'}
                  emptyModelOption={inheritsModel
                    ? (inheritedModel ? `Inherited · ${inheritanceName}` : `Provider default · ${inheritanceName}`)
                    : 'Provider default'}
                  alwaysShowModel
                />
              </div>
              {isNonDefault && (hasProviderOverride || hasModelOverride || Boolean(defaults.providerId)) && (
                <div className="flex flex-wrap items-center gap-2">
                  {hasProviderOverride ? (
                    <button type="button" onClick={resetProvider} className="port-btn port-btn-secondary text-xs whitespace-normal">
                      Reset provider
                    </button>
                  ) : defaults.providerId ? (
                    <button type="button" onClick={() => patch({ providerId: null, model: null })} className="port-btn port-btn-secondary text-xs whitespace-normal">
                      Override with Automatic
                    </button>
                  ) : null}
                  {hasModelOverride && (
                    <button type="button" onClick={() => clearField('model')} className="port-btn port-btn-secondary text-xs whitespace-normal">
                      Reset model
                    </button>
                  )}
                </div>
              )}
              {providerState === 'error' && <ListLoadError what="analysis providers" onRetry={retryProviders} />}
              <div className="space-y-1 text-xs text-port-text-muted">
                {providerState === 'ready' && (resolution.code
                  ? <p role="status" className="text-port-warning">{problem}</p>
                  : <p className="text-port-text">Resolves to {resolution.provider.name || resolution.provider.id} with model {resolution.model}.</p>)}
                <div className="flex flex-wrap items-center justify-between gap-x-2">
                  <span>{privacyNote}</span>
                  <Link to="/ai" className="text-port-accent hover:underline pointer-coarse:py-3">Configure providers</Link>
                </div>
                <details>
                  <summary className="cursor-pointer text-port-accent pointer-coarse:py-3">How defaults work</summary>
                  <p className="mt-2 leading-relaxed">Shared defaults apply to all sources. Email, iMessage and Signal also inherit Messages settings. Individual overrides take priority.</p>
                  <p className="mt-1 leading-relaxed">Automatic prefers local Splash with Inkling 2 Mini when available and suitable. It can choose another eligible API before a run. A failed call never falls back. Managed social messages can use a cloud API. GitHub schedules are separate.</p>
                </details>
              </div>
              {source !== 'defaults' && config.sources?.[source] && <button type="button" onClick={() => setConfig(current => {
                const sources = { ...current.sources };
                delete sources[source];
                return { ...current, sources };
              })} className="port-btn port-btn-secondary text-xs whitespace-normal">Use {inheritanceName} for this source</button>}
            </div>
            <div className="border-t border-port-border divide-y divide-port-border">
              <GuardDisclosure icon={Cpu} title="Local decision scorer" value={JEV_MODE_LABELS[effective.jevMode || 'off']}>
                <div className={FIELD_PAIR}>
                  <div>
                    <label htmlFor="abuse-policy-jev-mode" className={LABEL_CLASS}>Local scorer</label>
                    <select id="abuse-policy-jev-mode" value={policy.jevMode || ''} onChange={event => {
                      const value = event.target.value;
                      if (value) patch({ jevMode: value });
                      else clearField('jevMode');
                    }} className={INPUT_CLASS}>
                      <option value="">{source === 'defaults' ? `${JEV_MODE_LABELS.off} (default)` : `${JEV_MODE_LABELS[defaults.jevMode || 'off']} · ${inheritanceName}`}</option>
                      <option value="off">{JEV_MODE_LABELS.off} — compare with the provider</option>
                      <option value="disabled">{JEV_MODE_LABELS.disabled} — skip local scoring</option>
                      <option value="prefer">{JEV_MODE_LABELS.prefer} — provider on abstain</option>
                      <option value="only">{JEV_MODE_LABELS.only} — skip on abstain</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="abuse-policy-jevMinMargin" className={LABEL_CLASS}>Minimum decision margin</label>
                    <DraftNumber value={policy.jevMinMargin ?? defaults.jevMinMargin} min={0} max={1} blankable
                      onCommit={margin => (margin === undefined ? clearField('jevMinMargin') : patch({ jevMinMargin: margin }))}>
                      {field => <input id="abuse-policy-jevMinMargin" className={INPUT_CLASS} type="number" step={0.01} placeholder="Per-decision default" {...field} />}
                    </DraftNumber>
                  </div>
                </div>
                <p className="text-xs text-port-text-muted">The {LOCAL_MODEL_ENGINES.jev.name} answers fixed-choice questions. The margin can only raise each decision’s minimum. <Link to={classifierControlsLink('/models/decision-classifiers/jev/setup')} className="text-port-accent hover:underline">Set up {LOCAL_MODEL_ENGINES.jev.name}</Link></p>
              </GuardDisclosure>
              {effective.jevMode === 'only' && <p className="text-xs text-port-warning py-2">If the scorer abstains, the item is skipped. Skipped items are reported and may still need action.</p>}
              <GuardDisclosure icon={Gauge} title="Advanced screening limits" value={`Score ≥ ${effective.minBenignScore ?? 0.9}`}>
                <p className="text-xs text-port-text-muted">Input must also fit the provider’s context window. Oversized evidence blocks analysis.</p>
                <div className="grid grid-cols-1 @min-[31rem]/policy:grid-cols-3 items-end gap-2">
                  {[
                    ['minBenignScore', 'Minimum benign score', 0.9, 1, 0.01, 0.9],
                    ['maxInputChars', 'Input limit (characters)', 1000, 2000000, 1, 2000000],
                    ['maxOutputChars', 'Output limit (characters)', 100, 100000, 1, 32000],
                  ].map(([name, label, min, max, step, fallback]) => {
                    const inherited = source === 'defaults' ? fallback : (defaults[name] ?? fallback);
                    const hasOverride = isNonDefault && Object.hasOwn(policy, name);
                    return (
                      <div key={name}>
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <label htmlFor={`abuse-policy-${name}`} className="block text-xs text-port-text-muted">{label}</label>
                          {hasOverride && (
                            <button
                              type="button"
                              onClick={() => clearField(name)}
                              aria-label={`Reset ${label.toLowerCase()}`}
                              className="shrink-0 text-xs text-port-accent hover:underline pointer-coarse:py-2"
                            >
                              Reset
                            </button>
                          )}
                        </div>
                        <DraftNumber
                          value={policy[name] ?? inherited}
                          min={min}
                          max={max}
                          integer={step === 1}
                          blankable
                          onCommit={limit => (limit === undefined ? clearField(name) : patch({ [name]: limit }))}
                        >
                          {field => (
                            <input
                              id={`abuse-policy-${name}`}
                              className={INPUT_CLASS}
                              type="number"
                              placeholder={String(inherited)}
                              onInvalid={event => { event.currentTarget.closest('details').open = true; }}
                              step={step}
                              {...field}
                            />
                          )}
                        </DraftNumber>
                      </div>
                    );
                  })}
                </div>
              </GuardDisclosure>
              <GuardDisclosure icon={Users} title="Actor presets" value={presetsValid ? formatCount(config.actorPresets?.length ?? 0) : <span className="text-port-warning">Fix preset</span>}>
                <ActorPresetsEditor
                  presets={config.actorPresets}
                  providers={providers}
                  disabled={saving || providerState !== 'ready'}
                  onChange={actorPresets => setConfig(current => ({ ...current, actorPresets }))}
                />
              </GuardDisclosure>
              {presetsUnsaved && <p role="status" data-testid="actor-presets-unsaved" className="py-2 text-xs text-port-warning">Save to update presets for managed apps.</p>}
            </div>
          </fieldset>
          <UnsavedChangesConfirm
            guard={leaveGuard}
            when={!saving}
            question="Leave without saving the content policies?"
            label="Discard unsaved content policies"
            onDiscard={leaveGuard.proceed}
          />
        </form>
      )}
    </section>
  );
}
