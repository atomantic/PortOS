// The Shots panel's "what this film still needs" list (#25001): collapsed to a count and a progress ring, expanded on click.
import { useState } from 'react';
import StageChecklist from '../../ui/StageChecklist.jsx';

const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export default function FilmChecklist({ items, onAction }) {
  const [open, setOpen] = useState(false);
  if (!items?.length) return null;
  const done = items.filter((item) => item.done).length;
  const todo = items.length - done;
  return (
    <div className="mx-2 my-1 space-y-1">
      <button type="button" aria-expanded={open && todo > 0} disabled={todo === 0} onClick={() => setOpen((value) => !value)}
        className="flex min-h-8 w-full items-center gap-2 rounded border border-port-border px-2 py-1 text-left text-xs pointer-coarse:min-h-11">
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" className="shrink-0 -rotate-90">
          <circle cx="9" cy="9" r={RADIUS} fill="none" strokeWidth="2" className="stroke-port-border" />
          <circle cx="9" cy="9" r={RADIUS} fill="none" strokeWidth="2" strokeLinecap="round" className={todo === 0 ? 'stroke-port-success' : 'stroke-port-accent'}
            strokeDasharray={CIRCUMFERENCE} strokeDashoffset={CIRCUMFERENCE * (1 - done / items.length)} />
        </svg>
        <span className={todo === 0 ? 'text-port-success' : ''}>{todo === 0 ? 'Ready for a cut' : `${todo} to do`}</span>
      </button>
      {open && todo > 0 && <StageChecklist title="Before a full cut" items={items} onAction={onAction} />}
    </div>
  );
}
