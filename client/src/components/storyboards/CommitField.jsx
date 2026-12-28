import { useEffect, useRef, useState } from 'react';
import AutoSizeTextarea from '../ui/AutoSizeTextarea';
import useSingleFlight from '../../hooks/useSingleFlight.js';
import { commitOnEnter } from '../../lib/a11yKeyboard.js';

/**
 * A text field that saves on blur (and on Enter for a single line), so typing
 * never fires a request per keystroke. It follows `value` from the server
 * until the user starts editing, then keeps their draft until it commits.
 * `maxLength` is shown as a count and refused at the input — text is never cut.
 */
export default function CommitField({
  id, value, onCommit, multiline = false, maxLength, placeholder, className = '', ariaLabel, minHeightClass = 'min-h-[2.5rem]',
}) {
  const [draft, setDraft] = useState(value ?? '');
  const editingRef = useRef(false);

  useEffect(() => {
    if (!editingRef.current) setDraft(value ?? '');
  }, [value]);

  const save = useSingleFlight(onCommit, (text) => text);
  const commit = () => {
    editingRef.current = false;
    if (draft !== (value ?? '')) save(draft);
  };

  // Escape, a tab switch or a panel step unmounts the field before onBlur runs;
  // flush the pending draft then. `editingRef` is cleared by commit(), so a blur
  // that already saved is never saved twice.
  const latestRef = useRef({});
  useEffect(() => { latestRef.current = { draft, value, onCommit }; });
  useEffect(() => () => {
    const { draft: pending, value: saved, onCommit: save } = latestRef.current;
    if (editingRef.current && pending !== (saved ?? '')) save(pending);
  }, []);

  const shared = {
    id,
    value: draft,
    placeholder,
    maxLength,
    onChange: (event) => { editingRef.current = true; setDraft(event.target.value); },
    onBlur: commit,
    className: `w-full min-w-0 bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white placeholder:text-gray-600 focus:border-port-accent focus:outline-hidden ${className}`,
  };
  const nearLimit = maxLength && draft.length > maxLength * 0.9;

  return (
    <>
      {multiline ? (
        <AutoSizeTextarea {...shared} aria-label={ariaLabel} rows={2} className={`${shared.className} ${minHeightClass}`} />
      ) : (
        <input
          type="text"
          {...shared}
          aria-label={ariaLabel}
          onKeyDown={commitOnEnter}
        />
      )}
      {nearLimit ? <p className="mt-0.5 text-[11px] text-port-warning tabular-nums">{draft.length} / {maxLength}</p> : null}
    </>
  );
}
