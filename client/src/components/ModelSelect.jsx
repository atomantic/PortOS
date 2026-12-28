// Selects an AI model with models, value, onChange, and optional labels.

import { sortByLabel } from '../lib/sortByLabel.js';
// Active + Legacy optgroup `<select>` shared by media-gen pages (VideoGen,
// CreativeDirector, the Pipeline episode-video stage). Splits `models` into
// active and `m.deprecated === true` groups; the Legacy optgroup only renders
// when at least one deprecated model exists. `getLabel` picks the option
// text — defaults to `m.name`; callers whose model shape may omit `name` pass
// `(m) => m.name || m.id`.
//
// `emptyOption` (optional) prepends a `value=""` option with that label — use
// it for "optional model / fall back to the server default" pickers (mirrors
// ProviderModelSelector's `emptyModelOption`). `ariaLabel` / `title` let an
// inline picker with no visible <label> stay accessible.
//
// `optionGroups` appends caller-labelled groups after the active/legacy models.
// `loading` swaps the options for a disabled "Loading models…" placeholder, so
// a caller whose list arrives from a slow probe can keep the field (and its
// label) in the form instead of letting it pop in late.
const defaultGetLabel = (m) => m.name;
export default function ModelSelect({
  models,
  value,
  onChange,
  getLabel = defaultGetLabel,
  id,
  className = 'w-full bg-port-bg border border-port-border rounded-lg px-2 py-2 text-sm text-white focus:outline-hidden focus:border-port-accent disabled:opacity-50',
  disabled = false,
  emptyOption,
  ariaLabel,
  title,
  loading = false,
  preserveOrder = false,
  optionGroups = [],
}) {
  const ordered = (items) => preserveOrder ? items : sortByLabel(items, getLabel);
  const active = models.filter((m) => !m.deprecated);
  const legacy = models.filter((m) => m.deprecated);
  return (
    <select
      id={id}
      value={loading ? '' : value}
      onChange={onChange}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      aria-label={ariaLabel}
      title={title}
      className={className}
    >
      {loading ? <option value="">Loading models…</option> : (
        <>
          {emptyOption != null && <option value="">{emptyOption}</option>}
          {ordered(active).map((m) => <option key={m.id} value={m.id}>{getLabel(m)}</option>)}
          {legacy.length > 0 && (
            <optgroup label="Legacy">
              {ordered(legacy).map((m) => <option key={m.id} value={m.id}>{getLabel(m)}</option>)}
            </optgroup>
          )}
          {optionGroups.filter((group) => group.models.length > 0).map((group) => (
            <optgroup key={group.label} label={group.label}>
              {ordered(group.models).map((m) => <option key={m.id} value={m.id}>{getLabel(m)}</option>)}
            </optgroup>
          ))}
        </>
      )}
    </select>
  );
}
