import { useEffect, useId, useRef, useState } from 'react';
import ToggleSwitch from '../../ToggleSwitch';
import useSingleFlight from '../../../hooks/useSingleFlight.js';
import { commitOnEnter } from '../../../lib/a11yKeyboard.js';

export default function ConfigRow({
  label,
  description,
  inputValue,
  onChange,
  suffix,
  options = [],
  type,
  min,
  max,
  step,
}) {
  const controlId = useId();
  const isCheckbox = type === 'checkbox';
  const editingRef = useRef(false);
  const [numberDraft, setNumberDraft] = useState(String(inputValue));

  useEffect(() => {
    if (!editingRef.current) setNumberDraft(String(inputValue));
  }, [inputValue]);

  const saveNumber = useSingleFlight(onChange, (value) => value);
  const commitNumber = (event) => {
    editingRef.current = false;
    const value = Number(numberDraft);
    if (
      numberDraft.trim() === ''
      || !Number.isFinite(value)
      || (min != null && value < min)
      || (max != null && value > max)
      || event.currentTarget.validity.stepMismatch
    ) {
      setNumberDraft(String(inputValue));
      return;
    }
    setNumberDraft(String(value));
    if (value !== inputValue) saveNumber(value);
  };

  return (
    <div className="flex min-h-24 flex-col justify-between gap-3 rounded-lg border border-port-border bg-port-card p-3.5">
      <div>
        <label htmlFor={controlId} className="text-sm font-medium text-port-text">{label}</label>
        {description && <p className="mt-1 text-xs leading-relaxed text-port-text-muted">{description}</p>}
      </div>

      {isCheckbox ? (
        <div className="flex items-center justify-between gap-3">
          <span className={`text-xs font-medium ${inputValue ? 'text-port-success' : 'text-port-text-muted'}`}>
            {inputValue ? 'Enabled' : 'Disabled'}
          </span>
          <ToggleSwitch
            id={controlId}
            role="checkbox"
            size="sm"
            enabled={Boolean(inputValue)}
            onChange={() => onChange(!inputValue)}
            ariaLabel={label}
            className="port-toggle-disabled focus-visible:ring-2 focus-visible:ring-port-accent focus-visible:ring-offset-2 focus-visible:ring-offset-port-card"
          />
        </div>
      ) : type === 'select' ? (
        <select
          id={controlId}
          value={inputValue}
          onChange={(event) => onChange(event.target.value)}
          className="w-full rounded-md border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text"
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      ) : (
        <div className="flex items-center gap-2">
          <input
            id={controlId}
            type="number"
            min={min}
            max={max}
            step={step}
            value={numberDraft}
            onChange={(event) => { editingRef.current = true; setNumberDraft(event.target.value); }}
            onBlur={commitNumber}
            onKeyDown={commitOnEnter}
            className="min-w-0 flex-1 rounded-md border border-port-border bg-port-bg px-3 py-2 text-right text-sm text-port-text"
          />
          {suffix && <span className="shrink-0 text-xs text-port-text-muted">{suffix}</span>}
        </div>
      )}
    </div>
  );
}
