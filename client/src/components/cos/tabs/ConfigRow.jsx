import { useEffect, useId, useRef, useState } from 'react';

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
  const numberFocusedRef = useRef(false);
  const [numberDraft, setNumberDraft] = useState(String(inputValue));

  useEffect(() => {
    if (!numberFocusedRef.current) setNumberDraft(String(inputValue));
  }, [inputValue]);

  const commitNumber = (event) => {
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
    if (value !== inputValue) onChange(value);
  };

  return (
    <div className="flex min-h-24 flex-col justify-between gap-3 rounded-lg border border-port-border bg-port-card p-3.5">
      <div>
        <label htmlFor={controlId} className="text-sm font-medium text-port-text">{label}</label>
        {description && <p className="mt-1 text-xs leading-relaxed text-port-text-muted">{description}</p>}
      </div>

      {isCheckbox ? (
        <label htmlFor={controlId} className="flex cursor-pointer items-center justify-between gap-3">
          <span className={`text-xs font-medium ${inputValue ? 'text-port-success' : 'text-port-text-muted'}`}>
            {inputValue ? 'Enabled' : 'Disabled'}
          </span>
          <span className={`relative inline-flex h-6 w-11 shrink-0 rounded-full transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-port-accent has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-port-card ${inputValue ? 'bg-port-accent' : 'port-toggle-track-off'}`}>
            <input
              id={controlId}
              type="checkbox"
              checked={Boolean(inputValue)}
              onChange={(event) => onChange(event.target.checked)}
              className="peer sr-only"
            />
            <span className={`m-1 h-4 w-4 rounded-full bg-white transition-transform ${inputValue ? 'translate-x-5' : ''}`} />
          </span>
        </label>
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
            onFocus={() => { numberFocusedRef.current = true; }}
            onChange={(event) => setNumberDraft(event.target.value)}
            onBlur={(event) => {
              numberFocusedRef.current = false;
              commitNumber(event);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
            className="min-w-0 flex-1 rounded-md border border-port-border bg-port-bg px-3 py-2 text-right text-sm text-port-text"
          />
          {suffix && <span className="shrink-0 text-xs text-port-text-muted">{suffix}</span>}
        </div>
      )}
    </div>
  );
}
