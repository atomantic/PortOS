import { useId, useState } from 'react';
import { HOUSE_RULES_ADDITION_ID } from '../../../../server/lib/productionRules/houseRules.js';

/**
 * Leaves the house rules out of one render. `additions` are what the server's preview adds to the
 * prompt, or null while it is being read. Shows only for a render that gets rules, so nothing
 * appears on an install without any.
 */
export default function HouseRulesToggle({ on, onChange, additions, disabled = false }) {
  const id = useId();
  const [applies, setApplies] = useState(false);
  const added = additions?.some((item) => item.id === HOUSE_RULES_ADDITION_ID);
  if (on && added !== undefined && added !== applies) setApplies(added);
  if (on && !applies) return null;
  return (
    <label htmlFor={id} className="flex min-h-[44px] w-fit items-center gap-1 text-xs pointer-fine:sm:min-h-0">
      <input id={id} type="checkbox" className="h-4 w-4 shrink-0" checked={on} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span>House rules{!on && <span className="text-port-text-muted"> · left out of this render</span>}</span>
    </label>
  );
}
