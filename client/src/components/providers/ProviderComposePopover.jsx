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
 * @param {{harnessId?: string, method?: string, serviceSlug?: string}} [props.initial] -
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

const SELECT_CLASS = 'w-full px-3 py-1.5 min-h-[36px] bg-port-bg border border-port-border rounded-lg text-white text-sm';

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
  const initialHarness = initial?.harnessId || '';
  const initialMethod = initial?.method || '';
  const initialService = initial?.serviceSlug || '';
  const [harnessId, setHarnessId] = useState(() => (open ? initialHarness : ''));
  const [method, setMethod] = useState(() => (open ? initialMethod : ''));
  const [serviceSlug, setServiceSlug] = useState(() => (open && initialHarness && initialMethod ? initialService : ''));
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [executionOptions, setExecutionOptions] = useState(undefined);
  const [bootstrapSlug, setBootstrapSlug] = useState('');
  const [presetName, setPresetName] = useState('');
  const [showPresetField, setShowPresetField] = useState(false);

  // Reset every time the popover is (re)opened, so a previous choice never
  // lingers. A service seed with no harness and method yet stays out of
  // `serviceSlug`: model and effort render on that field alone, and would
  // otherwise appear before the user has a service select to look at.
  useEffect(() => {
    if (!open) return;
    setHarnessId(initialHarness);
    setMethod(initialMethod);
    setServiceSlug(initialHarness && initialMethod ? initialService : '');
    setModel('');
    setEffort('');
    setExecutionOptions(undefined);
    setBootstrapSlug('');
    setPresetName('');
    setShowPresetField(false);
  }, [open, initialHarness, initialMethod, initialService]);

  const harnesses = useMemo(
    () => (catalog.harnesses || []).filter((harness) => harness.enabled
      && (!allowedMethods || harness.modes.some((mode) => allowedMethods.includes(mode)))),
    [catalog.harnesses, allowedMethods],
  );
  const methods = useMemo(() => {
    const all = catalog.methodsFor(harnessId);
    return allowedMethods ? all.filter((mode) => allowedMethods.includes(mode)) : all;
  }, [catalog, harnessId, allowedMethods]);
  const services = useMemo(
    () => catalog.compatiblePairs(harnessId).filter((service) => service.enabled !== false),
    [catalog, harnessId],
  );
  const seededServiceFor = (nextHarnessId) => {
    if (!initialService || !nextHarnessId) return '';
    const compatible = catalog.compatiblePairs(nextHarnessId)
      .some((service) => service.slug === initialService && service.enabled !== false);
    return compatible ? initialService : '';
  };
  const selectedService = services.find((service) => service.slug === serviceSlug) || null;
  const models = sortProviderModels(catalog.modelsFor(serviceSlug));
  const effortLevels = catalog.effortLevelsFor(harnessId, model || null);
  const bootstraps = catalog.bootstraps || [];
  const bootstrapEligible = (method === 'cli' || method === 'tui') && bootstraps.length > 0;
  const bootstrapRequired = selectedService?.credentialVia === 'bootstrap';
  const selectedHarness = harnesses.find((harness) => harness.id === harnessId) || null;

  const compositeId = harnessId && method && serviceSlug
    ? `${harnessId}.${method}@${serviceSlug}${bootstrapSlug ? `+${bootstrapSlug}` : ''}`
    : null;
  const canCompose = !catalog.error && Boolean(compositeId) && (!bootstrapRequired || bootstrapSlug);

  const [saveAsPreset, saving] = useAsyncAction(async () => {
    const created = await catalog.savePreset({
      compositeId,
      name: presetName.trim() || undefined,
      model: model || null,
      effort: effort || null,
      executionOptions,
    });
    onPresetSaved?.(created);
    onClose();
    return created;
  }, { errorMessage: 'Could not save this combination as a preset' });

  const handleHarnessChange = (value) => {
    setHarnessId(value);
    setMethod('');
    setServiceSlug('');
    setModel('');
    setEffort('');
    setExecutionOptions(undefined);
    setBootstrapSlug('');
  };
  // Clearing the method hides the Service select (gated on harness + method).
  // Model and effort are gated on `serviceSlug` alone, so the slug has to
  // clear with the method or they stay on screen for a service the user can
  // no longer see. Choosing a method again restores a service seed when that
  // harness can reach it (#8014); a service the user already picked, and that
  // is still compatible, is kept instead of snapping back to the seed.
  const handleMethodChange = (value) => {
    setMethod(value);
    setModel('');
    setEffort('');
    setExecutionOptions(undefined);
    setBootstrapSlug('');
    if (!value) {
      setServiceSlug('');
      return;
    }
    setServiceSlug((current) => {
      if (current && services.some((service) => service.slug === current)) return current;
      return seededServiceFor(harnessId);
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
    const nextLevels = catalog.effortLevelsFor(harnessId, value || null);
    if (effort && !nextLevels.includes(effort)) setEffort('');
  };

  const harnessSelectId = useId();
  const methodSelectId = useId();
  const serviceSelectId = useId();
  const modelSelectId = useId();
  const bootstrapSelectId = useId();
  const presetNameId = useId();

  return (
    <Modal open={open} onClose={onClose} size="sm" usePortal ariaLabel={title} panelClassName="bg-port-card border border-port-border rounded-xl shadow-2xl">
      <div className="p-4 flex flex-col gap-3">
        <h2 className="text-base font-semibold text-white">{title}</h2>

        {catalog.error ? (
          <div role="alert" className="text-sm text-port-error">
            <p>Provider catalog could not be loaded.</p>
            <button type="button" onClick={catalog.retry} className="mt-2 px-3 py-1.5 border border-port-border rounded-lg text-white hover:bg-port-border">Retry</button>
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
              <option key={harness.id} value={harness.id}>{harness.label}</option>
            ))}
          </select>
        </FormField>}

        {harnessId && (
          <FormField label="Method" className="mb-0">
            <select
              id={methodSelectId}
              className={SELECT_CLASS}
              value={method}
              onChange={(e) => handleMethodChange(e.target.value)}
            >
              <option value="">Choose a method…</option>
              {methods.map((mode) => (
                <option key={mode} value={mode}>{mode.toUpperCase()}</option>
              ))}
            </select>
          </FormField>
        )}

        {harnessId && method && (
          <FormField label="Service" className="mb-0">
            <select
              id={serviceSelectId}
              className={SELECT_CLASS}
              value={serviceSlug}
              onChange={(e) => handleServiceChange(e.target.value)}
            >
              <option value="">Choose a service…</option>
              {services.map((service) => (
                <option key={service.slug} value={service.slug}>{service.label}</option>
              ))}
            </select>
            {selectedService && (
              <p className="text-xs text-gray-500 mt-1">
                {selectedHarness?.detected === false ? `${selectedHarness.label} not detected on this machine — ` : ''}
                {serviceReadinessCopy(selectedService.readiness).reason}
              </p>
            )}
          </FormField>
        )}

        {serviceSlug && models.length > 0 && (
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

        {serviceSlug && effortLevels.length > 0 && (
          <FormField label="Thinking effort" className="mb-0">
            <EffortSelect
              provider={{ harnessId, effort: '', type: method }}
              model={model || null}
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
              <p className="text-xs text-gray-500 mt-1">
                This service authenticates through a wrapper app — pick which one supplies the credential.
              </p>
            )}
          </FormField>
        )}

        {bootstrapRequired && !bootstrapEligible && (
          <p role="status" className="text-xs text-gray-500">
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
              placeholder={selectedHarness && selectedService ? `${selectedHarness.label} · ${selectedService.label}` : 'Preset name'}
            />
          </FormField>
        )}

        <div className="flex flex-col sm:flex-row gap-2 mt-1">
          {useOnce && (
            <button
              type="button"
              className="flex-1 px-3 py-1.5 rounded-lg bg-port-bg border border-port-border text-white text-sm hover:bg-port-border disabled:opacity-50"
              disabled={!canCompose}
              onClick={() => { onCompose?.(compositeId, { model, effort, executionOptions }); onClose(); }}
            >
              Use once
            </button>
          )}
          {!showPresetField ? (
            <button
              type="button"
              className="flex-1 px-3 py-1.5 rounded-lg bg-port-bg border border-port-border text-white text-sm hover:bg-port-border disabled:opacity-50"
              disabled={!canCompose}
              onClick={() => setShowPresetField(true)}
            >
              Save as preset…
            </button>
          ) : (
            <button
              type="button"
              className="flex-1 px-3 py-1.5 rounded-lg bg-port-accent text-white text-sm hover:opacity-90 disabled:opacity-50"
              disabled={!canCompose || saving}
              onClick={saveAsPreset}
            >
              {saving ? 'Saving…' : 'Confirm save'}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
