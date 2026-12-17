/** Small DAW form controls that commit once per edit, so each edit is one undo step. */

import { useEffect, useState } from 'react';
import { formatCount } from '../../../lib/formatters';
import { isTextOverLimit } from '../../ui/LimitedTextarea';

const FIELD = 'w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-white';

/** A number box that commits its clamped value on blur or Enter, not on every keystroke. */
export function CommitNumber({ id, label, value, min, max, step = 'any', integer = false, onCommit, className = '' }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const parsed = integer ? Math.trunc(Number(draft)) : Number(draft);
    if (draft.trim() === '' || !Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const next = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, parsed));
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-0.5 block text-[10px] uppercase tracking-wider text-gray-500">{label}</label>
      <input
        id={id} type="number" inputMode="decimal" min={min} max={max} step={step} value={draft} className={FIELD}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
      />
    </div>
  );
}

/** A text box that commits its trimmed value on blur or Enter; blank restores the saved value unless `allowBlank`. */
export function CommitText({ id, label, value, maxLength, allowBlank = false, onCommit, className = '' }) {
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => setDraft(value ?? ''), [value]);
  const commit = () => {
    const next = draft.trim();
    if (!next && !allowBlank) {
      setDraft(value ?? '');
      return;
    }
    if (next !== (value ?? '')) onCommit(next);
  };
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-0.5 block text-[10px] uppercase tracking-wider text-gray-500">{label}</label>
      <input
        id={id} value={draft} maxLength={maxLength} className={FIELD}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
      />
    </div>
  );
}

/**
 * A range slider that previews while dragging (`onPreview`) and commits once on
 * release (`onCommit`), so a fader move is a single undo step.
 */
export function CommitSlider({ label, value, min, max, step, onPreview, onCommit, className = '', format = (v) => v }) {
  const [draft, setDraft] = useState(null);
  const shown = draft ?? value;
  const finish = () => {
    if (draft !== null && draft !== value) onCommit(draft);
    setDraft(null);
  };
  return (
    <label className={`flex min-w-0 items-center gap-1.5 ${className}`}>
      <span className="sr-only">{label}</span>
      <input
        type="range" min={min} max={max} step={step} value={shown} aria-label={label} aria-valuetext={String(format(shown))}
        className="h-5 min-w-0 flex-1"
        onChange={(event) => {
          const next = Number(event.target.value);
          setDraft(next);
          onPreview?.(next);
        }}
        onPointerUp={finish}
        onKeyUp={finish}
        onBlur={finish}
      />
      <span className="w-10 shrink-0 text-right font-mono text-[10px] tabular-nums text-gray-400">{format(shown)}</span>
    </label>
  );
}

/** A code box that commits on blur (or ⌘/Ctrl+Enter), so a whole edit is one undo step and one render. */
export function CommitTextarea({ id, label, value, maxLength, onCommit, rows = 10, className = '' }) {
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => setDraft(value ?? ''), [value]);
  // Characters, as the server's source limits count them.
  const over = isTextOverLimit(draft, maxLength);
  const commit = () => {
    if (!over && draft !== (value ?? '')) onCommit(draft);
  };
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-0.5 block text-[10px] uppercase tracking-wider text-gray-500">{label}</label>
      <textarea
        id={id} rows={rows} spellCheck={false} value={draft} aria-invalid={over || undefined}
        className={`${FIELD} font-mono text-xs leading-5`}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) commit(); }}
      />
      {over && <p role="alert" className="mt-1 text-xs text-port-error">Over the {formatCount(maxLength)}-character limit; shorten it to save.</p>}
    </div>
  );
}
