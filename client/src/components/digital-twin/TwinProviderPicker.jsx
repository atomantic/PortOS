/**
 * The digital-twin surfaces' provider + model picker over the shared
 * preset-first `ProviderModelSelector` (#7566), for callers that hold a single
 * `{ providerId, model }` selection (`null` until seeded).
 *
 * Six twin surfaces used to render one bespoke `<select>` listing every
 * `provider:model` pair; this keeps their state shape and swaps the markup
 * for the shared selector, so they gain the harness-grouped preset list and
 * the "Custom combination…" compose flow without each carrying a copy.
 *
 * @param {object} props
 * @param {object[]} props.providers - The provider records to offer.
 * @param {{providerId: string, model: string}|null} props.selected
 * @param {function} props.onChange - `({ providerId, model }) => void`. A
 *   provider change seeds that provider's `startingModelFor`, as
 *   `startingSelection` does for the first render. An empty `model` is the
 *   provider's own default.
 * @param {string} [props.label] - Accessible name of the provider select.
 * @param {boolean} [props.compact] - Inline/toolbar mode (label as `aria-label`).
 * @param {boolean} [props.disabled]
 * @param {string[]} [props.composeMethods] - Methods a custom combination may use, when `providers` is limited to some.
 * @param {string} [props.className]
 */
import ProviderModelSelector from '../ProviderModelSelector.jsx';
import { providerModelOptions, startingModelFor } from '../../lib/providers/providerModels.js';

export default function TwinProviderPicker({
  providers,
  selected,
  onChange,
  label = 'AI provider',
  compact = false,
  disabled = false,
  composeMethods,
  className,
}) {
  const list = Array.isArray(providers) ? providers : [];
  const current = list.find((p) => p.id === selected?.providerId);
  const options = current ? providerModelOptions(current) : [];
  return (
    <div className={className}>
      <ProviderModelSelector
        providers={list}
        selectedProviderId={selected?.providerId || ''}
        selectedModel={selected?.model || ''}
        availableModels={options.filter(Boolean)}
        emptyModelOption={options.includes(null) ? 'Provider default' : undefined}
        alwaysShowModel={options.includes(null)}
        label={label}
        compact={compact}
        disabled={disabled}
        composeMethods={composeMethods}
        onProviderChange={(providerId) => {
          onChange({ providerId, model: startingModelFor(list.find((p) => p.id === providerId)) });
        }}
        onModelChange={(model) => onChange({ providerId: selected?.providerId || '', model })}
      />
    </div>
  );
}
