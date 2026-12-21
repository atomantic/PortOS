// Commits a blur-saved field's pending text when it unmounts without a blur (Escape, a closed drawer, a stage switch).
import { useEffect, useRef } from 'react';

/**
 * `text` is what the box holds (null when nothing is pending), `value` what is saved. Returns
 * `commit(next)` for the field's own blur: it saves a changed text and remembers it, so an
 * unmount right after the blur, before the parent re-renders with the saved value, does not send it again.
 */
export default function useCommitOnUnmount(text, value, onCommit) {
  // The unmount cleanup runs once, so it reads the latest props through a ref.
  const latest = useRef(null);
  latest.current = { text, value, onCommit };
  const sent = useRef(null);
  useEffect(() => () => {
    const { text: pending, value: saved, onCommit: commit } = latest.current;
    if (pending == null || pending === saved) return;
    if (sent.current && sent.current.value === saved && sent.current.text === pending) return;
    commit(pending);
  }, []);
  return (next) => {
    if (next === value) return;
    sent.current = { value, text: next };
    onCommit(next);
  };
}
