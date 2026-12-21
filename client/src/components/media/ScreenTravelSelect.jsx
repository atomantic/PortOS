import { SCREEN_TRAVEL_DIRECTIONS, SCREEN_TRAVEL_LABELS } from '../../../../server/lib/video/screenTravel.js';

/**
 * A shot's Screen travel (#25030): None, Left to right or Right to left. Set, it is told to the clip
 * prompt and each take whose measured travel disagrees shows a badge. `onChange(direction | null)`.
 */
export default function ScreenTravelSelect({ id, value = null, onChange, disabled = false, className = '' }) {
  return (
    <span className={`flex min-w-0 items-center gap-1 ${className}`}>
      <label htmlFor={id} className="text-xs text-port-text-muted">Screen travel</label>
      <select id={id} value={SCREEN_TRAVEL_DIRECTIONS.includes(value) ? value : ''} disabled={disabled}
        onChange={(e) => onChange(e.target.value || null)}
        className="min-w-0 max-w-full rounded border border-port-border bg-port-bg px-1 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0 disabled:opacity-50">
        <option value="">None</option>
        {SCREEN_TRAVEL_DIRECTIONS.map((direction) => <option key={direction} value={direction}>{SCREEN_TRAVEL_LABELS[direction]}</option>)}
      </select>
    </span>
  );
}
