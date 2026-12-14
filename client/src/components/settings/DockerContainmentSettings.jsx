import { useId } from 'react';
import { DOCKER_CONTAINMENT_DEFAULT_TIMEOUT_MINUTES, DOCKER_CONTAINMENT_LIMIT_RULES } from '../../../../server/lib/dockerContainment/settingsRules.js';
import BrailleSpinner from '../BrailleSpinner';
import ListLoadError from '../ui/ListLoadError';
import { LIMIT_LABELS, parseContainmentForm, readContainmentForm } from './dockerContainmentForm.js';

const inputClass = 'block w-full min-w-0 rounded border border-port-border bg-port-bg p-2 text-sm text-white';

const { install, validate } = DOCKER_CONTAINMENT_DEFAULT_TIMEOUT_MINUTES;

const listFields = [
  { key: 'extraEgressHosts', label: 'Extra egress hosts', hint: 'Allow these DNS hostnames during install. Enter one hostname per line.' },
  { key: 'imageOverrides', label: 'Image overrides', hint: 'Enter one override per line as NODE_MAJOR=IMAGE@sha256:DIGEST. Remove a line to clear its override.' },
];

export default function DockerContainmentSettings({ form, pulling, onImagesSaved }) {
  const id = useId();
  const { values, saved, state, loadError, retry, set, save, saving, isDirty, discard, saveError, clearSaveError } = form;
  const { data, errors } = parseContainmentForm(values);
  const canonical = readContainmentForm({ dockerContainment: data });
  const patch = Object.fromEntries(Object.entries(data).filter(([key]) => {
    const previous = JSON.stringify(saved[key]);
    return JSON.stringify(values[key]) !== previous && JSON.stringify(canonical[key]) !== previous;
  }));
  const canSave = state === 'ready' && !saving && !pulling && !Object.keys(errors).length && Object.keys(patch).length > 0;

  const change = (key, value) => {
    set(key, value);
    if (saveError) clearSaveError();
  };

  const handleSubmit = (event) => {
    event.preventDefault();
    if (!canSave) return;
    void save({
      patch: { dockerContainment: patch },
      onSaved: Object.hasOwn(patch, 'imageOverrides') ? onImagesSaved : undefined,
    });
  };

  return (
    <details className="mt-3 border-t border-port-border text-sm text-gray-300">
      <summary className="min-h-[44px] content-center cursor-pointer">Containment settings</summary>
      {state === 'loading' && <BrailleSpinner text="Loading containment settings" />}
      {state === 'load-failed' && <ListLoadError what="containment settings" error={loadError} onRetry={retry} />}
      {state === 'ready' && (
        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <fieldset disabled={saving} className="min-w-0 space-y-3">
            <legend className="font-medium">Resource limits</legend>
            <p className="text-xs text-gray-400">Leave a limit blank to use its built-in default.</p>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3">
              {Object.entries(DOCKER_CONTAINMENT_LIMIT_RULES).map(([key, { defaultValue, integer }]) => (
                <div key={key} className="min-w-0 space-y-1">
                  <label htmlFor={`${id}-${key}`}>{LIMIT_LABELS[key]}</label>
                  <input id={`${id}-${key}`} type="text" inputMode={integer ? 'numeric' : 'decimal'} className={inputClass}
                    placeholder={defaultValue ?? `${install} install / ${validate} validate`}
                    value={values.limits[key]} onChange={(event) => change(`limits.${key}`, event.target.value)}
                    aria-invalid={Boolean(errors[key])} aria-describedby={errors[key] ? `${id}-${key}-error` : undefined}
                  />
                  {errors[key] && <p id={`${id}-${key}-error`} role="alert" className="text-xs text-port-error">{errors[key]}</p>}
                </div>
              ))}
            </div>
            {listFields.map(({ key, label, hint }) => (
              <div key={key} className="space-y-1">
                <label htmlFor={`${id}-${key}`}>{label}</label>
                <p id={`${id}-${key}-hint`} className="text-xs text-gray-400">{hint}</p>
                <textarea id={`${id}-${key}`} rows={3} className={inputClass}
                  value={values[key]} onChange={(event) => change(key, event.target.value)}
                  aria-invalid={Boolean(errors[key])}
                  aria-describedby={errors[key] ? `${id}-${key}-hint ${id}-${key}-error` : `${id}-${key}-hint`}
                />
                {errors[key] && <p id={`${id}-${key}-error`} role="alert" className="text-xs text-port-error">{errors[key]}</p>}
              </div>
            ))}
          </fieldset>
          {saveError && <p role="alert" className="text-port-error">{saveError}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={!canSave}
              className="min-h-[44px] rounded bg-port-accent px-3 text-white transition-colors hover:bg-port-accent/80 disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save containment settings'}
            </button>
            {isDirty && (
              <button type="button" disabled={saving} onClick={() => { discard(); clearSaveError(); }}
                className="min-h-[44px] rounded border border-port-border px-3 hover:bg-port-border disabled:opacity-50"
              >
                Discard edits
              </button>
            )}
          </div>
        </form>
      )}
    </details>
  );
}
