import { TAKE_REASONS, normalizeTakeReasons, takeReason } from '../../../../server/lib/productionRules/takeReasons.js';

/** The reasons as one line of text, for a take whose chips are closed. */
export const takeReasonsText = (reasons) => normalizeTakeReasons(reasons).map((id) => takeReason(id).label).join(' · ');

/**
 * Why a take was rejected or marked bad: optional chips, saved with each press.
 * A press keeps the focus where it is, so a note field open beside the chips (`children`) stays open.
 */
export default function TakeReasonChips({ reasons = [], onChange, disabled = false, label = 'Why?', className = '', children = null }) {
  return (
    <div role="group" aria-label={label} className={`flex flex-wrap items-center gap-1 ${className}`}>
      <span className="text-[11px] text-port-text-muted" aria-hidden="true">{label}</span>
      {TAKE_REASONS.map(({ id, label: text }) => {
        const on = reasons.includes(id);
        return (
          <button key={id} type="button" aria-pressed={on} disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onChange(normalizeTakeReasons(on ? reasons.filter((entry) => entry !== id) : [...reasons, id]))}
            className={`rounded-full border px-1.5 py-0.5 text-left text-[11px] leading-tight pointer-coarse:min-h-11 disabled:opacity-50 ${on ? 'border-port-warning bg-port-warning/15 text-port-warning' : 'border-port-border text-port-text-muted hover:text-port-text'}`}>
            {text}
          </button>
        );
      })}
      {children}
    </div>
  );
}
