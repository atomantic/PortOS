/** Small DAW form controls that commit once per edit, so each edit is one undo step. */

import { useState } from 'react';
import { commitOnEnterToGroup } from '../../../lib/a11yKeyboard.js';
import { modKey } from '../../../lib/platform.js';

const FIELD = 'w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-port-text';

/**
 * A field draft that restarts from the saved value when that changes. It adjusts during render: an effect would
 * run after the field is on the page, so the mount's own pending one could overwrite an edit already typed.
 */
function useSavedDraft(saved) {
  const [state, setState] = useState({ saved, draft: saved });
  if (state.saved !== saved) setState({ saved, draft: saved });
  return [state.draft, (draft) => setState({ saved, draft })];
}

/** A number box that commits its clamped value on blur or Enter, not on every keystroke. */
export function CommitNumber({ id, label, value, min, max, step = 'any', integer = false, inline = false, onCommit, className = '', inputClassName = '' }) {
  const [draft, setDraft] = useSavedDraft(String(value));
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
  if (inline) {
    return (
      <div role="group" aria-label={label} className={`inline-flex h-7 items-center gap-1 rounded border border-port-border bg-port-bg px-1.5 focus-within:border-port-accent ${className}`}>
        <label htmlFor={id} className="shrink-0 text-[9px] font-medium uppercase tracking-wider text-port-text-muted">{label}</label>
        <input
          id={id} type="number" inputMode="decimal" min={min} max={max} step={step} value={draft}
          className={`min-w-0 flex-1 bg-transparent font-mono text-[11px] tabular-nums text-port-text [appearance:textfield] focus:outline-hidden [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none ${inputClassName}`}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={commitOnEnterToGroup}
        />
      </div>
    );
  }
  return (
    <div role="group" aria-label={label} className={className}>
      <label htmlFor={id} className="mb-0.5 block text-[10px] uppercase tracking-wider text-port-text-muted">{label}</label>
      <input
        id={id} type="number" inputMode="decimal" min={min} max={max} step={step} value={draft} className={FIELD}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={commitOnEnterToGroup}
      />
    </div>
  );
}

/** A text box that commits its trimmed value on blur or Enter; blank restores the saved value unless `allowBlank`. */
export function CommitText({ id, label, value, maxLength, allowBlank = false, inline = false, onCommit, className = '', inputClassName = '' }) {
  const [draft, setDraft] = useSavedDraft(value ?? '');
  const commit = () => {
    const next = draft.trim();
    if (!next && !allowBlank) {
      setDraft(value ?? '');
      return;
    }
    setDraft(next);
    if (next !== (value ?? '')) onCommit(next);
  };
  if (inline) {
    return (
      <div role="group" aria-label={label} className={`inline-flex h-7 items-center gap-1 rounded border border-port-border bg-port-bg px-1.5 focus-within:border-port-accent ${className}`}>
        <label htmlFor={id} className="shrink-0 text-[9px] font-medium uppercase tracking-wider text-port-text-muted">{label}</label>
        <input
          id={id} value={draft} maxLength={maxLength}
          className={`min-w-0 flex-1 bg-transparent font-mono text-[11px] text-port-text focus:outline-hidden ${inputClassName}`}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={commitOnEnterToGroup}
        />
      </div>
    );
  }
  return (
    <div role="group" aria-label={label} className={className}>
      <label htmlFor={id} className="mb-0.5 block text-[10px] uppercase tracking-wider text-port-text-muted">{label}</label>
      <input
        id={id} value={draft} maxLength={maxLength} className={FIELD}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={commitOnEnterToGroup}
      />
    </div>
  );
}

/**
 * A range slider that previews while dragging (`onPreview`) and commits once on
 * release (`onCommit`), so a fader move is a single undo step. Double-clicking
 * resets to `defaultValue` when provided.
 */
export function CommitSlider({ label, value, min, max, step, defaultValue, onPreview, onCommit, className = '', format = (v) => v }) {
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
        onDoubleClick={() => {
          if (defaultValue === undefined) return;
          setDraft(null);
          onPreview?.(defaultValue);
          if (defaultValue !== value) onCommit(defaultValue);
        }}
        onPointerUp={finish}
        onKeyUp={finish}
        onBlur={finish}
      />
      <span className="w-10 shrink-0 text-right font-mono text-[10px] tabular-nums text-port-text-muted">{format(shown)}</span>
    </label>
  );
}

/** Applies an edited code draft. Always shown, dimmed when there is nothing to apply: leaving the editor applies too, and a button that vanished then would take focus with it. */
export function ApplyCodeButton({ dirty, onApply }) {
  return (
    <button type="button" aria-disabled={!dirty} title="Leaving the editor applies the code too" className="port-studio-btn port-studio-btn-primary text-[11px]" onClick={onApply}>
      Apply ({modKey}+↵)
    </button>
  );
}
