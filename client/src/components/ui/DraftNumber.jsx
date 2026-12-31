// Edits numeric drafts with value, onCommit, min, max, and optional blank or integer handling.

import { useRef, useState } from 'react';

/**
 * Field props for a number input that shows the text being typed and commits the clamped value as it changes.
 *
 * Clamping a controlled field on every keystroke rewrites it mid-number: with `min={10}`, typing
 * "25" becomes "105", and a leading "-" or a cleared box snaps to the fallback. Here the box keeps
 * the typed text until blur. A blank box commits nothing unless `blankable`, which commits `undefined`
 * (ignoring malformed native input where `validity.badInput` is true).
 *
 * A `FormField` goes inside the render function, around the input it labels.
 * The caller renders the `<input>` so its accessible name stays at the call site:
 *   <DraftNumber value={n} min={1} onCommit={setN}>{(field) => <input type="number" id="n" {...field} />}</DraftNumber>
 */
export default function DraftNumber({ value, onCommit, min, max, integer = false, blankable = false, onBlur, children }) {
  const [draft, setDraft] = useState(null);
  const badInputRef = useRef(false);
  const change = (text, badInput = false) => {
    badInputRef.current = Boolean(badInput);
    setDraft(text);
    if (text === '') {
      if (blankable && !badInput) onCommit(undefined);
      return;
    }
    const number = integer ? Math.trunc(Number(text)) : Number(text);
    if (!Number.isFinite(number)) return;
    onCommit(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, number)));
  };
  return children({
    min,
    max,
    value: draft ?? value ?? '',
    onInput: (event) => {
      const badInput = Boolean(event.target.validity?.badInput);
      // Native number inputs report value="" for both malformed text (e.g. "0.98e")
      // and a genuinely cleared box; React skips onChange when value stays "".
      if (badInputRef.current && event.target.value === '' && !badInput) {
        change('', false);
      } else if (badInput) {
        badInputRef.current = true;
      }
    },
    onChange: (event) => change(event.target.value, event.target.validity?.badInput),
    onBlur: (event) => { badInputRef.current = false; setDraft(null); onBlur?.(event); },
  });
}
