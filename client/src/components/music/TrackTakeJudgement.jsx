/**
 * TrackTakeJudgement — the owner's thumb and note for one take.
 *
 * `onAnnotate(changes)` saves `{ rating }` or `{ note }` and resolves true once
 * stored; a note stays in the box until then, so a failed save keeps the text.
 */

import { useId, useState } from 'react';
import { ThumbsDown, ThumbsUp } from '../icons';
import LimitedTextarea from '../ui/LimitedTextarea';
import { TRACK_TAKE_NOTE_MAX } from '../../services/apiTracks.js';

const THUMBS = [
  ['up', ThumbsUp, 'Thumbs up', 'aria-pressed:bg-port-success/20 aria-pressed:text-port-success'],
  ['down', ThumbsDown, 'Thumbs down', 'aria-pressed:bg-port-error/20 aria-pressed:text-port-error'],
];

export default function TrackTakeJudgement({ render, onAnnotate }) {
  const id = useId();
  const stored = render.note || '';
  const [draft, setDraft] = useState(null);

  const commit = async () => {
    if (draft === null) return;
    if (draft === stored) { setDraft(null); return; }
    const sent = draft;
    // Text typed while the save was in flight stays.
    if (await onAnnotate({ note: sent })) setDraft((current) => (current === sent ? null : current));
  };

  return (
    <div className="flex items-start gap-1">
      {THUMBS.map(([rating, Icon, label, pressed]) => (
        <button
          key={rating}
          type="button"
          aria-label={label}
          title={label}
          aria-pressed={render.rating === rating}
          onClick={() => onAnnotate({ rating: render.rating === rating ? null : rating })}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded text-port-text-muted hover:bg-port-border pointer-coarse:h-11 pointer-coarse:w-11 ${pressed}`}
        >
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      ))}
      <label htmlFor={id} className="sr-only">Note on this take</label>
      <LimitedTextarea
        autoSize
        id={id}
        rows={1}
        value={draft ?? stored}
        limit={TRACK_TAKE_NOTE_MAX}
        placeholder="Note"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        className="min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 py-1 text-[11px] text-port-text"
      />
    </div>
  );
}
