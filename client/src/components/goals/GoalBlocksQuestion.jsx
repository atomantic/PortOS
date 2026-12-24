import { useEffect, useRef } from 'react';
import InlineConfirmRow from '../ui/InlineConfirmRow';

/** Asks what happens to the coming time blocks of a goal or milestone that was completed or given up. */
export default function GoalBlocksQuestion({ question: { text, busy, onRemove, onKeep } }) {
  const ref = useRef(null);
  // The question opens under the last buttons of the panel, below its edge.
  useEffect(() => { ref.current.scrollIntoView({ block: 'nearest' }); }, []);
  return (
    <div ref={ref}>
      <InlineConfirmRow
        stacked
        tone="warning"
        question={text}
        confirmText={busy ? 'Removing…' : 'Remove them'}
        confirmDisabled={busy}
        cancelText="Keep them"
        cancelDisabled={busy}
        onConfirm={onRemove}
        onCancel={onKeep}
      />
    </div>
  );
}
