// Picks what happens to a PR after it opens, says what the pick does and explains every choice behind an info icon.

import { useId } from 'react';
import InfoTooltip from '../ui/InfoTooltip';

/**
 * `options` is `CLAIM_PR_COMPLETION_OPTIONS` for a claim and `TASK_PR_COMPLETION_OPTIONS` for any other task. A form
 * that can inherit puts its own `{ value: '', label, description }` in front. `children` follow the description.
 */
export default function PrCompletionField({
  label = 'After opening PR', value, options, onChange, disabled, className, children,
  labelClassName = 'text-xs text-port-text-muted',
  selectClassName = 'w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text focus:border-port-accent focus:outline-hidden disabled:opacity-40',
}) {
  const id = useId();
  const helpId = `${id}-help`;
  return (
    <div className={className}>
      <label htmlFor={id} className={`mb-1 block ${labelClassName}`}>{label}</label>
      <div className="flex items-center gap-1">
        <select id={id} value={value} disabled={disabled} aria-describedby={helpId} onChange={event => onChange(event.target.value)} className={`min-w-0 ${selectClassName}`}>
          {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
        <InfoTooltip label="What each choice does" placement="below" align="end" width={340} flush>
          <dl className="space-y-2">
            {options.map(option => (
              <div key={option.value}>
                <dt className="font-medium text-port-text">{option.label}</dt>
                <dd>{option.description}</dd>
              </div>
            ))}
          </dl>
        </InfoTooltip>
      </div>
      <p id={helpId} className="mt-1 text-xs text-port-text-muted">
        {options.find(option => option.value === value)?.description}
        {children}
      </p>
    </div>
  );
}
