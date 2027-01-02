// The video's overscan field, shared by the Produce and Editor Film look panels.

import { useId, useState } from 'react';
import { normalizeOverscan } from '../../../../server/lib/musicVideo/musicVideoFilmLook.js';

/** `onCommit(next)` gets the percent to store on blur, or null when it crops nothing. */
export default function OverscanField({ value, hint, onCommit }) {
  const id = useId();
  // The draft stays as typed until blur, so a value like 4.5 is not rounded away mid-keystroke.
  const [draft, setDraft] = useState(null);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <label htmlFor={id} className="text-port-text-muted">Overscan</label>
      <input
        id={id}
        type="number"
        min={0}
        max={8}
        step={0.5}
        value={draft ?? String(normalizeOverscan(value) ?? 0)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={(event) => { setDraft(null); onCommit(normalizeOverscan(event.target.value)); }}
        className="w-20 min-h-[44px] rounded border border-port-border bg-port-bg px-2 py-1 pointer-fine:sm:min-h-0"
      />
      <span className="text-port-text-muted">{hint}</span>
    </div>
  );
}
