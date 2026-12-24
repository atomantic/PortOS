import InlineConfirmRow from '../ui/InlineConfirmRow';

/** Asks what happens to the coming time blocks of a goal or milestone that was completed or given up. */
export default function GoalBlocksQuestion({ question: { text, busy, onRemove, onKeep } }) {
  return (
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
  );
}
