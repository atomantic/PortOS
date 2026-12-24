/**
 * Chooses several models for one test run: the twin provider picker, an Add button and the list of chosen models.
 *
 * Use when: a form holds `[{ providerId, model }]`, where a `null` model is the provider's default. For one model use `TwinProviderPicker`.
 */
import { useState } from 'react';
import { Plus } from '../icons';
import TwinProviderPicker from './TwinProviderPicker.jsx';
import useProviderCatalog from '../../hooks/useProviderCatalog.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { modelOrProviderDefault, startingSelection } from '../../lib/providers/providerModels.js';

export default function TwinModelList({ providers, value, onChange, max = Infinity }) {
  // Until the user picks one, offer the first provider.
  const [picked, setPicked] = useState(null);
  const pick = picked ?? startingSelection(providers);
  const [removedIndex, setRemovedIndex] = useState(0);
  const focusRef = useSwapFocus(value.length);
  const focusIndex = Math.min(removedIndex, value.length - 1);

  // A custom combination is not in `providers`; the shared catalog names it.
  const listed = (providerId) => providers.find((provider) => provider.id === providerId);
  const catalog = useProviderCatalog(value.some(({ providerId }) => !listed(providerId)));
  const providerName = (providerId) => (listed(providerId) ?? catalog.resolveRef(providerId))?.name ?? providerId;

  const cannotAdd = !pick?.providerId || value.length >= max
    || value.some(({ providerId, model }) => providerId === pick.providerId && (model || '') === (pick.model || ''));
  const add = () => {
    if (!cannotAdd) onChange([...value, { providerId: pick.providerId, model: pick.model || null }]);
  };
  const remove = (index) => {
    setRemovedIndex(index);
    onChange(value.filter((_, i) => i !== index));
  };

  return (
    <div className="space-y-3">
      <TwinProviderPicker providers={providers} selected={pick} onChange={setPicked} />
      {/* aria-disabled: each press makes the button unavailable, and `disabled` would drop the keyboard focus. */}
      <button
        ref={value.length === 0 ? focusRef : undefined}
        type="button"
        onClick={add}
        aria-disabled={cannotAdd || undefined}
        className="port-btn port-btn-tint flex gap-2 min-h-[40px] pointer-coarse:min-h-11"
      >
        <Plus className="w-4 h-4" aria-hidden="true" />
        Add model
      </button>
      {value.length === 0 ? (
        <p className="text-sm text-port-text-muted">No model added yet. Add at least one to run a test.</p>
      ) : (
        <ul aria-label="Chosen models" className="space-y-2">
          {value.map(({ providerId, model }, index) => (
            <li
              key={`${providerId}:${model || ''}`}
              className="flex items-center justify-between gap-3 px-3 py-2 bg-port-bg border border-port-border rounded-lg"
            >
              <span className="min-w-0 wrap-anywhere text-sm text-port-text">
                {modelOrProviderDefault(model)}
                <span className="block text-xs text-port-text-muted">{providerName(providerId)}</span>
              </span>
              <button
                ref={index === focusIndex ? focusRef : undefined}
                type="button"
                onClick={() => remove(index)}
                aria-label={`Remove ${modelOrProviderDefault(model)}, ${providerName(providerId)}`}
                className="port-btn port-btn-secondary shrink-0 pointer-coarse:min-h-11"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
