import { useEffect, useId, useState } from 'react';
import { HOUSE_RULES_ADDITION_ID } from '../../../../server/lib/productionRules/houseRules.js';
import { getProductionRules } from '../../services/apiProductionRules';

const isHouseRules = (item) => item.id === HOUSE_RULES_ADDITION_ID;

/** Additions to show as chips beside a `HouseRulesToggle`, which already names and opens the house rules. */
export const withoutHouseRules = (additions = []) => additions.filter((item) => !isHouseRules(item));

/**
 * One render's house rules in one control: untick it to leave them out, or read them. `additions` are what
 * the server's preview adds to the prompt, or null while it is being read. Shows only for a render that gets
 * rules, so nothing appears on an install without any. `refused` is a preview that failed: it names no
 * additions, but the rules may be what makes the prompt too long, or cannot be read. `perShot` is a batch, where each shot shows
 * the rules it gets on its own row.
 */
export default function HouseRulesToggle({ on, onChange, additions, refused = false, perShot = false, disabled = false }) {
  const id = useId();
  const [text, setText] = useState(null);
  const [open, setOpen] = useState(false);
  const [mayApply, setMayApply] = useState(false);
  const added = additions && (additions.find(isHouseRules)?.text ?? null);
  // Left out, the last text stays readable.
  if (on && additions && added !== text) setText(added);
  const asks = on && refused && !text;
  useEffect(() => {
    if (!asks) return undefined;
    let current = true;
    getProductionRules({ silent: true }).then(({ rules }) => { if (current) setMayApply(rules.some((rule) => rule.enabled)); }, () => { if (current) setMayApply(true); });
    return () => { current = false; };
  }, [asks]);
  if (on && !text && !(refused && mayApply)) return null;
  return (
    <div className="space-y-1 text-xs">
      <div className="inline-flex max-w-full items-center rounded-full border border-port-border">
        <label htmlFor={id} className="flex min-h-[44px] items-center gap-1.5 py-1 pl-2.5 pr-3 pointer-fine:sm:min-h-[32px]">
          <input id={id} type="checkbox" className="h-4 w-4 shrink-0" checked={on} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
          <span>House rules{!on && <span className="text-port-text-muted"> · left out of this render</span>}</span>
        </label>
        {text && !perShot && (
          <button type="button" aria-expanded={open} aria-label={open ? 'Hide house rules' : 'Read house rules'} onClick={() => setOpen(!open)}
            className="min-h-[44px] rounded-r-full border-l border-port-border pl-2 pr-3 text-port-accent hover:bg-port-border/30 pointer-fine:sm:min-h-[32px]">
            {open ? 'Hide' : 'Read'}
          </button>
        )}
      </div>
      {open && text && <p className="whitespace-pre-wrap break-words rounded border border-port-border bg-port-bg p-2">{text}</p>}
    </div>
  );
}
