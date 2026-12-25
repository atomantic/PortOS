import { useId } from 'react';
import { isValidTimeString } from '../../lib/timeWindow';
import { FormField } from '../ui/FormField';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const EVERY_DAY = DAYS.map((_, day) => day);
const MAX_WINDOWS = 10;
const buttonClass = 'min-h-11 rounded-md border border-port-border px-3 py-2 text-sm hover:border-port-accent focus-visible:outline-port-accent disabled:opacity-50';

export function quietWindowError({ start, end, daysOfWeek }) {
  if (!isValidTimeString(start) || !isValidTimeString(end)) return 'Enter a start and end time.';
  if (start === end) return 'Start and end times must differ.';
  if (daysOfWeek?.length === 0) return 'Select at least one day.';
  return null;
}

export default function QuietHoursFields({ windows, onChange, timezone, inputClass }) {
  const baseId = useId();
  const patchWindow = (id, changes) => onChange(windows.map(window => window.id === id ? { ...window, ...changes } : window));
  const addWindow = () => {
    const id = Math.max(-1, ...windows.map(window => window.id)) + 1;
    onChange([...windows, { id, start: '22:00', end: '07:00' }]);
  };

  return (
    <section className="space-y-3 border-t border-port-border pt-4" aria-label="Quiet hours">
      <h3 className="text-sm font-medium text-port-text">Quiet hours</h3>
      <p className="text-xs text-port-text-muted">
        {timezone ? `Times use ${timezone}.` : 'Times use this instance’s timezone when saved.'}{' '}
        Overnight windows use the day they start. Running jobs finish normally, and Run Now is available during quiet hours.
      </p>
      {windows.map((window, index) => {
        const days = window.daysOfWeek ?? EVERY_DAY;
        const error = quietWindowError(window);
        const errorId = error ? `${baseId}-window-${window.id}-error` : undefined;
        const timeInvalid = !isValidTimeString(window.start) || !isValidTimeString(window.end) || window.start === window.end;
        const daysInvalid = !timeInvalid && days.length === 0;
        return (
          <fieldset key={window.id} className="min-w-0 space-y-2 rounded-lg border border-port-border p-3">
            <legend className="px-1 text-sm text-port-text-muted">Quiet window {index + 1}</legend>
            <div className="flex flex-wrap items-end gap-3">
              <FormField label="Start" className="max-w-full">
                <input type="time" required value={window.start} aria-invalid={timeInvalid ? 'true' : undefined} aria-describedby={timeInvalid ? errorId : undefined} onChange={event => patchWindow(window.id, { start: event.target.value })} className={inputClass} />
              </FormField>
              <FormField label="End" className="max-w-full">
                <input type="time" required value={window.end} aria-invalid={timeInvalid ? 'true' : undefined} aria-describedby={timeInvalid ? errorId : undefined} onChange={event => patchWindow(window.id, { end: event.target.value })} className={inputClass} />
              </FormField>
              <button type="button" className={buttonClass} aria-label={`Remove quiet window ${index + 1}`} onClick={() => onChange(windows.filter(item => item.id !== window.id))}>Remove</button>
            </div>
            <fieldset className="min-w-0" aria-describedby={daysInvalid ? errorId : undefined}>
              <legend className="text-xs text-port-text-muted">Days</legend>
              <div className="flex flex-wrap gap-x-3">
                {DAYS.map((label, day) => (
                  <label key={label} className="flex min-h-11 items-center gap-1.5 text-sm text-port-text-muted">
                    <input type="checkbox" className="accent-port-accent" checked={days.includes(day)} onChange={event => {
                      patchWindow(window.id, { daysOfWeek: EVERY_DAY.filter(value => value === day ? event.target.checked : days.includes(value)) });
                    }} />
                    {label}
                  </label>
                ))}
              </div>
            </fieldset>
            {error && <p id={errorId} role="alert" className="text-xs text-port-error">{error}</p>}
          </fieldset>
        );
      })}
      <button type="button" className={buttonClass} disabled={windows.length >= MAX_WINDOWS} onClick={addWindow}>Add quiet window</button>
    </section>
  );
}
