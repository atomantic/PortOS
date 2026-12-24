import { useId, useState } from 'react';
import { Plus } from '../../../icons';
import { ICON_MAP, IconForName } from './icons';
import { FormField } from '../../../ui/FormField';
import useSwapFocus from '../../../../hooks/useSwapFocus.js';

// With `initial` the form edits that activity: it opens at once, `onCancel` closes it,
// and an `onAdd` that resolves to false (a refused save) keeps the typed values.
export default function AddActivityForm({ onAdd, initial, onCancel, submitLabel = 'Add' }) {
  const [open, setOpen] = useState(Boolean(initial));
  const [name, setName] = useState(initial?.name ?? '');
  const [cadence, setCadence] = useState(initial?.cadence ?? 'day');
  const [frequency, setFrequency] = useState(String(initial?.frequency ?? 1));
  const [icon, setIcon] = useState(initial?.icon ?? 'circle');
  const iconLabelId = useId();
  const addRef = useSwapFocus(open);

  const close = () => (onCancel ? onCancel() : setOpen(false));

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!name.trim()) return;
    const saved = await onAdd({ name: name.trim(), cadence, frequency: parseFloat(frequency) || 1, icon });
    if (saved === false) return;
    if (initial) return;
    setName('');
    setFrequency('1');
    setIcon('circle');
    setOpen(false);
  };

  if (!open) {
    return (
      <button
        ref={addRef}
        onClick={() => setOpen(true)}
        className="flex items-center gap-1.5 px-2.5 py-1 text-xs text-gray-400 hover:text-white border border-dashed border-port-border rounded hover:border-port-accent/50 transition-colors"
      >
        <Plus size={14} />
        Add
      </button>
    );
  }

  const iconOptions = Object.keys(ICON_MAP);

  return (
    <form onSubmit={handleSubmit} className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <FormField label="Name" labelClassName="text-xs text-gray-400 mb-1 block">
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Coffees"
            className="w-full px-2 py-1.5 bg-port-bg border border-port-border rounded text-sm text-white focus:border-port-accent focus:outline-hidden"
            autoFocus
          />
        </FormField>
        <div>
          {/* A bare <label> with no control is inert for assistive tech — this
              names the button group instead. */}
          <span id={iconLabelId} className="text-xs text-gray-400 mb-1 block">Icon</span>
          <div className="flex gap-1 flex-wrap" role="group" aria-labelledby={iconLabelId}>
            {iconOptions.map(ic => (
              <button
                key={ic}
                type="button"
                onClick={() => setIcon(ic)}
                aria-label={`Icon: ${ic}`}
                aria-pressed={icon === ic}
                className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-1.5 rounded ${icon === ic ? 'bg-port-accent/20 text-port-accent' : 'text-gray-500 hover:text-white'}`}
              >
                <IconForName name={ic} size={14} />
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <FormField label="Frequency" labelClassName="text-xs text-gray-400 mb-1 block">
          <input
            type="number"
            value={frequency}
            onChange={(e) => setFrequency(e.target.value)}
            min="0.01"
            max="1000"
            // With min 0.01 a 0.5 step made whole counts (1, 2, 3) fail constraint
            // validation, so the browser refused to submit the form.
            step="any"
            className="w-full px-2 py-1.5 bg-port-bg border border-port-border rounded text-sm text-white focus:border-port-accent focus:outline-hidden"
          />
        </FormField>
        <FormField label="Cadence" labelClassName="text-xs text-gray-400 mb-1 block">
          <select
            value={cadence}
            onChange={(e) => setCadence(e.target.value)}
            className="w-full px-2 py-1.5 bg-port-bg border border-port-border rounded text-sm text-white focus:border-port-accent focus:outline-hidden"
          >
            <option value="day">Per Day</option>
            <option value="week">Per Week</option>
            <option value="month">Per Month</option>
            <option value="year">Per Year</option>
          </select>
        </FormField>
      </div>
      <div className="flex gap-2">
        <button type="submit" className="port-btn port-btn-primary">
          {submitLabel}
        </button>
        <button type="button" onClick={close} className="px-3 py-1.5 text-gray-400 text-sm hover:text-white transition-colors">
          Cancel
        </button>
      </div>
    </form>
  );
}
