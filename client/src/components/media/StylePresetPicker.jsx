import { sortByLabel } from '../../lib/sortByLabel.js';
import { listImageStylePresets } from '../../services/apiImageVideo';
import { useId, useMemo } from 'react';
import { Palette, X } from '../icons';

import useListResource from '../../hooks/useListResource';
import ListLoadError from '../ui/ListLoadError';

// Silent: a failed read renders its own Retry row below the select.
const fetchStylePresets = () => listImageStylePresets({ silent: true });
const NO_EXCLUSIONS = [];

export default function StylePresetPicker({
  value,
  onChange,
  disabled = false,
  className = '',
  label = 'Style preset',
  placeholder = 'None — use prompt as-is',
  excludedIds = NO_EXCLUSIONS,
}) {
  const { items: presets, state: presetsState, error: presetsError, retry: retryPresets } = useListResource(fetchStylePresets);
  // Unique per instance so multiple pickers on one page each pair label→select.
  const selectId = useId();

  const grouped = useMemo(() => {
    const map = new Map();
    for (const p of presets) {
      if (excludedIds.includes(p.id)) continue;
      const cat = p.category || 'Other';
      if (!map.has(cat)) map.set(cat, []);
      map.get(cat).push(p);
    }
    return Array.from(map.entries());
  }, [presets, excludedIds]);

  const activePreset = useMemo(
    () => (value ? presets.find((p) => p.id === value) : null),
    [value, presets],
  );

  const handleChange = (e) => {
    const id = e.target.value;
    if (!id) { onChange?.(null); return; }
    const preset = presets.find((p) => p.id === id);
    if (preset) onChange?.(preset);
  };

  return (
    <div className={className}>
      <div className="flex items-center justify-between mb-1">
        <label htmlFor={selectId} className="text-xs font-medium text-gray-400 flex items-center gap-1">
          <Palette className="w-3 h-3" /> {label}
        </label>
        {value && (
          <button
            type="button"
            onClick={() => onChange?.(null)}
            disabled={disabled}
            className="text-[10px] pointer-coarse:min-h-11 text-gray-500 hover:text-port-error flex items-center gap-0.5 disabled:opacity-50"
            title="Clear style preset"
          >
            <X className="w-3 h-3" /> Clear
          </button>
        )}
      </div>
      <select
        id={selectId}
        value={value || ''}
        onChange={handleChange}
        disabled={disabled || grouped.length === 0}
        className="w-full bg-port-bg border border-port-border rounded-lg px-2 py-2 text-sm text-white focus:outline-hidden focus:border-port-accent disabled:opacity-50"
      >
        <option value="">{placeholder}</option>
        {grouped.map(([cat, items]) => (
          <optgroup key={cat} label={cat}>
            {sortByLabel(items, (preset) => preset.label).map((p) => (
              <option key={p.id} value={p.id} title={p.description || ''}>
                {p.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {presetsState === 'error' && (
        <ListLoadError what="style presets" error={presetsError} onRetry={retryPresets} className="mt-1" />
      )}
      {activePreset?.description && (
        <p className="mt-1 text-[10px] text-gray-500 truncate" title={activePreset.description}>
          {activePreset.description}
        </p>
      )}
    </div>
  );
}
