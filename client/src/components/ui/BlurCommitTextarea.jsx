// Edits a draft textarea and persists it on blur with value and onCommit.

import { forwardRef, useEffect, useRef, useState } from 'react';
import AutoSizeTextarea from './AutoSizeTextarea.jsx';

/**
 * An auto-growing textarea that keeps what is being typed in its own state and hands it
 * to `onCommit(text)` on blur, so a large parent (a shot card inside the whole project
 * page) does not re-render on every keystroke. `onBlur` runs after the commit with the
 * original event. While focused the draft wins over `value`; after blur `value` shows
 * again, which the parent has updated from `onCommit`.
 *
 * `onDraftChange(text)` reports each keystroke, and `null` once the draft is committed,
 * so a caller can react to what is typed (enable a button) without holding it in the parent.
 * `flushOnUnmount` commits a pending draft when the box unmounts without a blur (Escape closing
 * a drawer): `onCommit(text)` then `onFlush(text)`, where a caller does what its `onBlur` does.
 */
const BlurCommitTextarea = forwardRef(function BlurCommitTextarea({ value, onCommit, canCommit, onChange, onBlur, onDraftChange, onFlush, flushOnUnmount, ...rest }, ref) {
  const [draft, setDraft] = useState(null);
  // The unmount cleanup runs once, so it reads the latest draft and callbacks through a ref.
  const latest = useRef(null);
  latest.current = { draft, onCommit, canCommit, onFlush, onDraftChange, flushOnUnmount };
  useEffect(() => () => {
    const { draft: pending, onCommit: commit, canCommit: allowed, onFlush: flush, flushOnUnmount: enabled } = latest.current;
    if (!enabled || pending === null || allowed?.(pending) === false) return;
    commit?.(pending);
    flush?.(pending);
  }, []);
  return (
    <AutoSizeTextarea ref={ref} {...rest} value={draft ?? value}
      onChange={(e) => {
        // Written ahead of the re-render so an unmount in the same tick still sees this text.
        latest.current.draft = e.target.value;
        setDraft(e.target.value);
        onDraftChange?.(e.target.value);
        onChange?.(e);
      }}
      onBlur={(e) => {
        if (draft !== null && canCommit?.(draft) !== false) {
          onCommit?.(draft);
          latest.current.draft = null;
          setDraft(null);
          onDraftChange?.(null);
        }
        onBlur?.(e);
      }} />
  );
});

export default BlurCommitTextarea;
