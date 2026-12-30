import { useEffect, useRef, useState } from 'react';
import TakeReasonChips from '../media/TakeReasonChips.jsx';
import { isRepeatedOrComposingKey } from '../../lib/a11yKeyboard.js';

/**
 * Why one take missed, in a row as wide as its host: the reasons for a rejected or bad take
 * (`onReasons`), and a note for the next attempt. The note saves when the focus leaves the row and the row
 * closes, but only after the press that took the focus has landed: a Render below would move from
 * under the pointer. `onEnter` moves the focus back to the take.
 */
export default function TakeNote({ note: saved = '', reasons, name, onSave, onReasons = null, onEnter, onClose, thumbnail = null, maxLength = 1000 }) {
  const [draft, setDraft] = useState(saved);
  const rowRef = useRef(null);
  const inputRef = useRef(null);
  const pressing = useRef(false);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => { inputRef.current.focus(); }, []);
  useEffect(() => {
    const press = () => { pressing.current = true; };
    const land = () => {
      pressing.current = false;
      if (!rowRef.current.contains(document.activeElement)) close.current();
    };
    // Captured, so a press on another take's Reject closes this row before it opens its own.
    document.addEventListener('mousedown', press, true);
    document.addEventListener('click', land, true);
    return () => {
      document.removeEventListener('mousedown', press, true);
      document.removeEventListener('click', land, true);
    };
  }, []);
  const leave = (event) => {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    const note = draft.trim();
    if (note !== saved) onSave({ note: note || null });
    if (!pressing.current) onClose();
  };
  // Enter in the note hands focus back to the take, so the press must not also reach the take's viewer button.
  const commit = (event) => {
    if (event.key !== 'Enter' || isRepeatedOrComposingKey(event)) return;
    event.preventDefault();
    onEnter();
  };
  // Escape in the row (note or reason chips) leaves like any other exit: focus returns to the take and `leave` saves.
  // Drawer's Escape listener skips a defaultPrevented key, so the shot stays open until a second Escape.
  const onEscapeKey = (event) => {
    if (event.key !== 'Escape' || isRepeatedOrComposingKey(event)) return;
    event.preventDefault();
    onEnter();
  };
  const input = (
    <input
      ref={inputRef}
      aria-label="Take note"
      value={draft}
      maxLength={maxLength}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={commit}
      placeholder="What to change next time"
      className="min-h-[44px] min-w-0 flex-1 basis-full rounded border border-port-border bg-port-bg px-2 py-0.5 text-base pointer-fine:sm:min-h-0 pointer-fine:sm:text-[11px]"
    />
  );
  return (
    <div ref={rowRef} onBlur={leave} onKeyDown={onEscapeKey} className="flex items-start gap-2 rounded border border-port-warning p-2">
      {thumbnail}
      {onReasons ? <TakeReasonChips reasons={reasons} onChange={onReasons} label={`${name}: why not?`} className="min-w-0 flex-1">{input}</TakeReasonChips>
        : <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1"><span className="text-[11px] text-port-text-muted">{name}</span>{input}</div>}
    </div>
  );
}
