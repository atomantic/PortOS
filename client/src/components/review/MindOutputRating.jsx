import { useState } from 'react';
import { ThumbsDown, ThumbsUp } from '../icons';
import useAsyncAction from '../../hooks/useAsyncAction';
import LimitedTextarea from '../ui/LimitedTextarea.jsx';

export default function MindOutputRating({ onRate, disabled = false }) {
  const [comment, setComment] = useState('');
  const [saved, setSaved] = useState(false);
  const [rate, pending] = useAsyncAction(async (rating) => {
    const result = await onRate(rating, comment.trim());
    if (result !== false) setSaved(true);
    return result;
  }, { errorMessage: 'Could not save Mind feedback' });
  if (saved) return <p role="status" className="text-xs text-port-success">Feedback saved for Mind.</p>;
  return (
    <fieldset disabled={disabled || pending} className="min-w-0 space-y-2">
      <legend className="text-sm font-medium text-port-text">Rate Mind’s output</legend>
      <label className="block text-xs text-port-text-muted">
        Feedback (optional)
        <LimitedTextarea limit={1000} value={comment} onChange={(event) => setComment(event.target.value)} rows={2}
          className="mt-1 w-full rounded border border-port-border bg-port-bg p-2 text-sm text-port-text" />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => rate('positive')} disabled={comment.length > 1000} className="port-btn min-h-[44px]">
          <ThumbsUp size={16} aria-hidden="true" /> Thumbs up
        </button>
        <button type="button" onClick={() => rate('negative')} disabled={comment.length > 1000} className="port-btn min-h-[44px]">
          <ThumbsDown size={16} aria-hidden="true" /> Thumbs down
        </button>
      </div>
    </fieldset>
  );
}
