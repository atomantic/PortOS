import ExecutionOptionsSelect from './ExecutionOptionsSelect.jsx';
/**
 * The "Custom combination…" compose flow (#7566): harness → method → service
 * → model → effort, narrowing at each step, plus an optional credential
 * bootstrap select and "Save as preset" — everything `ProviderModelSelector`'s
 * preset-first list defers to once the user asks for something not already a
 * preset.
 *
 * Renders NOTHING (returns `null`) while closed, and requests
 * `useProviderCatalog` only while open — a picker that never opens compose
 * pays for no catalog fetch. Every field is a native, keyboard-operable,
 * `FormField`-labelled `<select>`; the panel is `Modal`'s standard chrome, so
 * focus is trapped while open and returned to the trigger on close (WCAG
 * 2.4.3 / 2.1.2) for free.
 *
 * @param {object} props
 * @param {boolean} props.open
 * @param {function} props.onClose
 * @param {function} [props.onCompose] - `(compositeId, { model, effort }) => void`.
 *   Called for "Use once" — the caller stores the composite id in its existing
 *   `{ providerId, model, effort }` field; nothing is persisted server-side.
 *   Omit it with `useOnce={false}`.
 * @param {function} [props.onPresetSaved] - `(presetRecord) => void`. Called
 *   after "Save as preset" succeeds, so the caller can select the new preset
 *   id in place of the composite.
 * @param {string[]} [props.allowedMethods] - Restrict the method (and so the
 *   harnesses offered) to this caller's mode policy, e.g. `['tui']` for
 *   `ShellProviderLauncher`. Omit for no restriction.
 * @param {string} [props.title] - Panel heading (default: "Compose a custom combination").
 * @param {{harnessId?: string, method?: string, serviceSlug?: string, splashPort?: number, model?: string}} [props.initial] -
 *   Pre-select these steps on open — the compatibility matrix (#7567) passes
 *   the pair the user clicked, and a service card (#8014) passes only
 *   `serviceSlug`. A service seed is applied once a compatible harness and
 *   method are chosen; it is not forced onto a harness that cannot reach it.
 * @param {boolean} [props.useOnce] - Offer the "Use once" button (default
 *   true). The AI Providers page has no selection to hand a composite to, so
 *   it offers only "Save as preset".
 */
import { useEffect, useId, useMemo, useState } from 'react';
import Modal from '../ui/Modal.jsx';
import { sortProviderModels } from '../../lib/providers/providerModels.js';
import { FormField } from '../ui/FormField.jsx';
import EffortSelect from '../cos/EffortSelect.jsx';
import useProviderCatalog from '../../hooks/useProviderCatalog.js';
import { useAsyncAction } from '../../hooks/useAsyncAction.js';
import { serviceReadinessCopy } from '../../lib/providerManagement.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { getSplashSlots } from '../../services/apiLocalLlm.js';
import { splashPresetTargets, splashServiceSlug } from '../../../../server/lib/splashRuntime.js';
import { isCompatible } from '../../../../server/lib/provider/providerHarnesses.js';
import { resolveServiceInstance } from '../../../../server/lib/serviceDefinitions.js';

const SPLASH = resolveServiceInstance('splash');
const EVENTS = ['splash:slots:changed', 'software:changed'];
const splashKey = (port, model) => `splash:${port}:${model}`;
const SELECT_CLASS = 'min-w-0 max-w-full w-full px-3 py-1.5 min-h-[36px] bg-port-bg border border-port-border rounded-lg text-port-text text-sm';

export default function ProviderComposePopover({
  open,
  onClose,
  onCompose,
  onPresetSaved,
  allowedMethods,
  title = 'Compose a custom combination',
  initial = null,
  useOnce = true,
}) {
  const catalog = useProviderCatalog(open);
  const fromSplash = Boolean(initial?.splashPort);
  const showSteps = !useOnce && !initial?.serviceSlug;
  const harnesses = useMemo(
    () => (catalog.harnesses || []).filter((harness) => harness.enabled
      && (!allowedMethods || harness.modes.some((mode) => allowedMethods.includes(mode)))),
    [catalog.harnesses, allowedMethods],
  );
  const defaultSplashHarness = useMemo(
    () => harnesses.find((harness) => isCompatible(harness.id, SPLASH)) || null,
    [harnesses],
  );
  const defaultSplashMethod = useMemo(() => {
    if (!defaultSplashHarness) return '';
    const allMethods = catalog.methodsFor(defaultSplashHarness.id);
    const validMethods = allowedMethods ? allMethods.filter((mode) => allowedMethods.includes(mode)) : allMethods;
    return validMethods[0] || '';
  }, [catalog, defaultSplashHarness, allowedMethods]);
  const initialHarness = fromSplash ? (defaultSplashHarness?.id || '') : initial?.harnessId || '';
  const initialMethod = fromSplash ? defaultSplashMethod : initial?.method || '';
  const initialService = fromSplash ? splashKey(initial.splashPort, initial.model) : initial?.serviceSlug || '';
  const [harnessId, setHarnessId] = useState(() => (open ? initialHarness : ''));
  const [method, setMethod] = useState(() => (open ? initialMethod : ''));
  const [serviceSlug, setServiceSlug] = useState(() => (open && initialHarness && initialMethod ? initialService : ''));
  const [harnessTouched, setHarnessTouched] = useState(false);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [executionOptions, setExecutionOptions] = useState(undefined);
  const [bootstrapSlug, setBootstrapSlug] = useState('');
  const [presetName, setPresetName] = useState('');
  const [showPresetField, setShowPresetField] = useState(fromSplash);

  // Reset every time the popover is (re)opened, so a previous choice never
  // lingers. A service seed with no harness and method yet stays out of
  // `serviceSlug`: model and effort render on that field alone, and would
  // otherwise appear before the user has a service select to look at.
  useEffect(() => {
    if (!open) return;
    setHarnessId(initialHarness);
    setMethod(initialMethod);
    setServiceSlug(initialHarness && initialMethod ? initialService : '');
    setHarnessTouched(false);
    setModel('');
    setEffort('');
    setExecutionOptions(undefined);
    setBootstrapSlug('');
    setPresetName('');
    setShowPresetField(fromSplash);
  }, [open, initial?.harnessId, initial?.method, initialService, fromSplash]);

  // Pre-select the first enabled Splash-compatible harness and its first valid
  // method when opened from a Splash card once the catalog finishes loading,
  // without overriding manual edits.
  useEffect(() => {
    if (!open || !fromSplash || harnessTouched || harnessId || catalog.loading || !defaultSplashHarness) return;
    setHarnessId(defaultSplashHarness.id);
    setMethod(defaultSplashMethod);
    setServiceSlug(defaultSplashMethod ? initialService : '');
  }, [open, fromSplash, harnessTouched, harnessId, catalog.loading, defaultSplashHarness?.id, defaultSplashMethod, initialService]);

  const methods = useMemo(() => {
    const all = catalog.methodsFor(harnessId);
    return allowedMethods ? all.filter((mode) => allowedMethods.includes(mode)) : all;
  }, [catalog, harnessId, allowedMethods]);
  const services = useMemo(
    () => catalog.compatiblePairs(harnessId).filter((service) => service.enabled !== false),
    [catalog, harnessId],
  );
  const supportsSplash = isCompatible(harnessId, SPLASH);
  const instances = useSocketResource(
    ({ signal }) => getSplashSlots({ signal, silent: true, hostControlOptional: true }),
    { events: EVENTS, enabled: open && !catalog.error && (fromSplash || supportsSplash), coalesceMs: 500 },
  );
  const targets = supportsSplash ? splashPresetTargets(instances.data) : [];
  const targetSlugs = useMemo(() => new Set(targets.map((item) => item.slug)), [targets]);
  const localServices = services.filter(service => service.plan === 'local' && !targetSlugs.has(service.slug));
  const otherServices = services.filter(service => service.plan !== 'local');
  const splashChoice = serviceSlug.startsWith('splash:');
  const target = targets.find(item => splashKey(item.port, item.model) === serviceSlug);
  const selectedHarness = harnesses.find(harness => harness.id === harnessId);
  const selectedService = services.find(service => service.slug === serviceSlug);
  const models = selectedService ? sortProviderModels(catalog.modelsFor(serviceSlug)) : [];
  const chosenModel = target?.model || model;
  const bootstraps = catalog.bootstraps || [];
  const bothModes = method === 'both';
  const mode = bothModes ? 'cli' : method;
  const paired = !useOnce && methods.includes('cli') && methods.includes('tui');
  const bootstrapEligible = !!selectedService && (mode === 'cli' || mode === 'tui') && bootstraps.length > 0;
  const bootstrapRequired = selectedService?.credentialVia === 'bootstrap';
  const resolvedServiceSlug = target ? (target.slug || splashServiceSlug(target.port)) : selectedService?.slug;
  const effortLevels = catalog.effortLevelsFor(harnessId, chosenModel || null, resolvedServiceSlug);
  const compositeId = selectedHarness && mode && resolvedServiceSlug
    ? `${harnessId}.${mode}@${resolvedServiceSlug}${bootstrapSlug ? `+${bootstrapSlug}` : ''}`
    : null;
  const validTarget = Boolean(target && !target.unavailable && !instances.error && !instances.loading && !instances.data?.operation);
  const splashBlockerReason = useMemo(() => {
    if (!splashChoice || instances.loading || instances.error || validTarget) return null;
    if (instances.data?.operation) {
      const action = instances.data.operation.action || 'runtime';
      const detail = instances.data.operation.message ? ` (${instances.data.operation.message})` : '';
      return `A Splash ${action} operation is in progress${detail}. Wait for it to finish before continuing.`;
    }
    if (!target) {
      if (instances.data && !instances.data.supported) return 'Splash is not supported on this machine.';
      if (instances.data && !instances.data.installed) return 'Install the Splash runtime before using a Splash instance.';
      return 'This Splash instance is no longer configured or its model changed. Select another instance.';
    }
    return target.unavailableReason || 'This Splash instance is currently unavailable.';
  }, [splashChoice, instances.loading, instances.error, instances.data, validTarget, target]);
  const validModel = !model || models.some(item => (typeof item === 'string' ? item : item.id) === model);
  const canCompose = validModel && !catalog.error && !catalog.loading && selectedHarness && methods.includes(mode) && (!bothModes || paired)
    && (splashChoice ? validTarget : compositeId && (!bootstrapRequired || bootstrapSlug));
  const defaultName = target ? `${target.name} · ${selectedHarness?.label}`
    : selectedHarness && selectedService ? `${selectedHarness.label} · ${selectedService.label}` : 'Preset name';

  const [saveAsPreset, saving] = useAsyncAction(async () => {
    const created = await catalog.savePreset({
      ...(target ? { splashPort: target.port, harnessId, method: mode } : { compositeId, executionOptions }),
      ...(bothModes && { bothModes: true }),
      name: presetName.trim() || undefined,
      model: chosenModel || null,
      effort: effort || null,
    });
    onPresetSaved?.(created);
    onClose();
    return created;
  }, { errorMessage: 'Could not save this combination as a preset' });

  const handleHarnessChange = (value) => {
    setHarnessTouched(true);
    setHarnessId(value);
    const retainSplash = splashChoice && isCompatible(value, SPLASH);
    const nextMethods = catalog.methodsFor(value);
    const keepMethod = nextMethods.includes(method) || (bothModes && nextMethods.includes('tui') && nextMethods.includes('cli'));
    setMethod(retainSplash ? (keepMethod ? method : nextMethods[0]) : '');
    setServiceSlug(retainSplash ? serviceSlug : '');
    setModel('');
    setEffort('');
    setExecutionOptions(undefined);
    setBootstrapSlug('');
  };
  // Keep a compatible service and model when changing execution modes.
  const handleMethodChange = (value) => {
    setMethod(value);
    if (!value) setModel('');
    setEffort('');
    setExecutionOptions(undefined);
    setBootstrapSlug('');
    if (!value) {
      setServiceSlug('');
      return;
    }
    setServiceSlug((current) => {
      if (current && (splashChoice || selectedService)) return current;
      if (fromSplash && supportsSplash) return initialService;
      return services.some(service => service.slug === initialService) ? initialService : '';
    });
  };
  const handleServiceChange = (value) => {
    setServiceSlug(value);
    setModel('');
    setEffort('');
    setExecutionOptions(undefined);
    setBootstrapSlug('');
  };
  // A model's effort ladder narrows (or disappears) per model — clear a stale
  // effort that the newly-picked model's ladder no longer offers, or a value
  // the UI no longer shows a control for would still ride into onCompose /
  // savePreset.
  const handleModelChange = (value) => {
    setModel(value);
    setExecutionOptions(undefined);
    const nextLevels = catalog.effortLevelsFor(harnessId, value || null, resolvedServiceSlug);
    if (effort && !nextLevels.includes(effort)) setEffort('');
  };

  const harnessSelectId = useId();
  const methodSelectId = useId();
  const serviceSelectId = useId();
  const modelSelectId = useId();
  const bootstrapSelectId = useId();
  const presetNameId = useId();

  return (
    <Modal open={open} onClose={onClose} size={useOnce ? "sm" : "md"} usePortal ariaLabel={title} panelClassName="bg-port-card border border-port-border rounded-xl shadow-2xl">
      <div className="p-4 flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere]">
        <h2 className="text-lg font-semibold text-port-text">{title}</h2>

        {!useOnce && (
          <p className="text-sm text-port-text-muted">
            Use CLI for background tasks, TUI for an interactive terminal, or CLI + TUI for a synced pair.
          </p>
        )}
        <div className={useOnce ? 'contents' : 'grid grid-cols-1 gap-3 sm:grid-cols-2'}>
          {catalog.error ? (
            <div role="alert" className="text-sm text-port-error">
              <p>Provider catalog could not be loaded.</p>
              <button type="button" onClick={catalog.retry} className="mt-2 px-3 py-1.5 border border-port-border rounded-lg text-port-text hover:bg-port-border">Retry</button>
            </div>
          ) : <FormField label="Harness" className="mb-0">
            <select
              id={harnessSelectId}
              className={SELECT_CLASS}
              value={harnessId}
              disabled={catalog.loading}
              onChange={(e) => handleHarnessChange(e.target.value)}
            >
              <option value="">{catalog.loading ? 'Loading harnesses…' : 'Choose a harness…'}</option>
              {harnesses.map((harness) => (
                <option key={harness.id} value={harness.id} disabled={fromSplash && splashChoice && !isCompatible(harness.id, SPLASH)}>
                  {harness.label}{fromSplash && splashChoice && !isCompatible(harness.id, SPLASH) ? ' · incompatible with Splash' : ''}
                </option>
              ))}
            </select>
          </FormField>}

          {(showSteps || harnessId) && (
            <FormField label="Method" className="mb-0">
              <select
                id={methodSelectId}
                disabled={!selectedHarness}
                className={SELECT_CLASS}
                value={method}
                onChange={(e) => handleMethodChange(e.target.value)}
              >
                <option value="">Choose a method…</option>
                {paired && <option value="both">CLI + TUI</option>}
                {methods.map((mode) => (
                  <option key={mode} value={mode}>{mode.toUpperCase()}</option>
                ))}
              </select>
            </FormField>
          )}

        </div>
        {fromSplash && !catalog.loading && !catalog.error && !defaultSplashHarness && (
          <p role="status" className="text-sm text-port-warning">
            No enabled harness is compatible with Splash. Enable a Splash-compatible harness in Harnesses first.
          </p>
        )}
        {(showSteps || (harnessId && method)) && (
          <FormField label="Service" className="mb-0">
            <select
              id={serviceSelectId}
              disabled={!selectedHarness || !method}
              className={SELECT_CLASS}
              value={serviceSlug}
              onChange={(e) => handleServiceChange(e.target.value)}
            >
              <option value="">{method ? 'Choose a service…' : 'Choose a harness and method first'}</option>
              {splashChoice && !target && <option disabled value={serviceSlug}>{instances.loading ? 'Loading instance…' : 'Instance unavailable'}</option>}
              {targets.length > 0 && (
                <optgroup label="Splash instances">
                  {targets.map(item => <option key={item.port} value={splashKey(item.port, item.model)} disabled={item.unavailable}>
                    {item.name} · port {item.port}{item.unavailable ? ' · unavailable' : ' (Synced service)'}
                  </option>)}
                </optgroup>
              )}
              {localServices.length > 0 && <optgroup label="Local runtimes">
                {localServices.map(service => <option key={service.slug} value={service.slug}>{service.label}</option>)}
              </optgroup>}
              {otherServices.length > 0 && <optgroup label="Services">
                {otherServices.map(service => <option key={service.slug} value={service.slug}>{service.label}</option>)}
              </optgroup>}
            </select>
            {selectedService && (
              <p className="text-xs text-port-text-muted mt-1">
                {selectedHarness?.detected === false ? `${selectedHarness.label} not detected on this machine — ` : ''}
                {serviceReadinessCopy(selectedService.readiness).reason}
              </p>
            )}
          </FormField>
        )}

        {supportsSplash && instances.loading && <p role="status" className="text-xs text-port-text-muted">Loading Splash instances…</p>}
        {supportsSplash && instances.error && instances.error.code !== 'HOST_CONTROL_FORBIDDEN' && (
          <p role="status" className="text-xs text-port-warning">Could not load Splash instances. <button type="button" className="underline" onClick={instances.refetch}>Retry</button></p>
        )}
        {splashBlockerReason && (
          <p role="status" className="text-sm text-port-warning">{splashBlockerReason}</p>
        )}
        {showSteps && !splashChoice && !selectedService && (
          <FormField label="Model" className="mb-0">
            <select disabled className={SELECT_CLASS}><option>Choose a service first</option></select>
          </FormField>
        )}
        {target && (
          <FormField label="Model" className="mb-0">
            <output className="block rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text">{target.modelLabel}</output>
            <p className="text-xs text-port-text-muted mt-1">
              Linked to this Splash instance. Model and port changes update this preset automatically.
            </p>
          </FormField>
        )}
        {!useOnce && method && selectedHarness && !services.length && !targets.length && (!supportsSplash || (!instances.loading && !instances.error)) && (
          <p role="status" className="text-sm text-port-warning">No enabled service is compatible with {selectedHarness.label}. Choose another harness or configure a service in Providers.</p>
        )}
        {selectedService && models.length === 0 && !useOnce && (
          <p className="text-xs text-port-text-muted">No models listed. This preset will use the service default.</p>
        )}
        {!validModel && <p role="status" className="text-sm text-port-warning">This model is no longer listed. Choose another model or service.</p>}
        {selectedService && models.length > 0 && (
          <FormField label="Model" className="mb-0">
            <select id={modelSelectId} className={SELECT_CLASS} value={model} onChange={(e) => handleModelChange(e.target.value)}>
              <option value="">Default model</option>
              {models.map((m) => {
                const value = typeof m === 'string' ? m : m.id;
                const label = typeof m === 'string' ? m : (m.name || m.id);
                return <option key={value} value={value}>{label}</option>;
              })}
            </select>
          </FormField>
        )}

        {(selectedService || target) && effortLevels.length > 0 && (
          <FormField label="Thinking effort" className="mb-0">
            {/* The ladder alone: naming the harness would re-derive it without the service. */}
            <EffortSelect
              provider={{ effortLevels }}
              model={chosenModel || null}
              value={effort}
              onChange={setEffort}
              className={SELECT_CLASS}
            />
          </FormField>
        )}

        {compositeId && <ExecutionOptionsSelect provider={{ id: compositeId, executionOptionKeys: selectedHarness?.executionOptionKeys }} model={model || null}
          value={executionOptions} onChange={setExecutionOptions} disabled={saving} className={SELECT_CLASS} />}

        {bootstrapEligible && (
          <FormField label={`Credential bootstrap${bootstrapRequired ? ' (required)' : ''}`} className="mb-0">
            <select
              id={bootstrapSelectId}
              className={SELECT_CLASS}
              value={bootstrapSlug}
              onChange={(e) => setBootstrapSlug(e.target.value)}
            >
              <option value="">{bootstrapRequired ? 'Choose a bootstrap app…' : 'None'}</option>
              {bootstraps.map((app) => (
                <option key={app.slug} value={app.slug}>{app.label}</option>
              ))}
            </select>
            {bootstrapRequired && (
              <p className="text-xs text-port-text-muted mt-1">
                This service authenticates through a wrapper app — pick which one supplies the credential.
              </p>
            )}
          </FormField>
        )}

        {bootstrapRequired && !bootstrapEligible && (
          <p role="status" className="text-xs text-port-text-muted">
            {bootstraps.length === 0
              ? 'No credential bootstrap app is configured. Configure one before using this service.'
              : 'Credential bootstrap is only available with CLI or TUI methods. Choose one to use this service.'}
          </p>
        )}

        {showPresetField && (
          <FormField label="Preset name" className="mb-0">
            <input
              id={presetNameId}
              type="text"
              className={SELECT_CLASS}
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              placeholder={defaultName}
              maxLength={bothModes ? 96 : 100}
            />
          </FormField>
        )}

        {!useOnce && canCompose && bothModes && <p className="text-xs text-port-text-muted">
          Both modes share the same model and connection. You can edit them together in Providers.
        </p>}
        <div className="flex flex-wrap gap-2 mt-1">
          {!useOnce && <button type="button" className="port-btn port-btn-secondary" disabled={saving} onClick={onClose}>Cancel</button>}
          {useOnce && (
            <button
              type="button"
              className="port-btn port-btn-secondary flex-1"
              disabled={!canCompose}
              onClick={() => { onCompose?.(compositeId, { model: chosenModel, effort, executionOptions }); onClose(); }}
            >
              Use once
            </button>
          )}
          {!showPresetField ? (
            <button
              type="button"
              className="port-btn port-btn-tint flex-1"
              disabled={!canCompose}
              onClick={() => setShowPresetField(true)}
            >
              Save as preset…
            </button>
          ) : (
            <button
              type="button"
              className="port-btn port-btn-primary flex-1"
              disabled={!canCompose || saving}
              onClick={saveAsPreset}
            >
              {saving ? 'Saving…' : fromSplash ? (bothModes ? 'Save CLI + TUI presets' : 'Save preset') : 'Confirm save'}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
