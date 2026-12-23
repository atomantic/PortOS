import { useId, useState } from 'react';
import { StickyNote } from '../icons';
import BlurCommitTextarea from '../ui/BlurCommitTextarea';
import RatingButtons from './RatingButtons';
import { NOTE_MAX_LENGTH } from '../../../../server/lib/mediaAnnotationConstraints.js';

const CREATIVE_TITLES = { good: 'Good: more like this', bad: 'Bad: less like this' };

/**
 * Good / bad rating and a note on one creative output (a track, take, DAW project,
 * HTML page or animation), written to the shared annotation store so it syncs
 * between machines and counts as taste evidence. `annotations` and `onUpdate`
 * come from `useAnnotationMap`; `label` names the item for screen readers.
 * The note opens in place and saves when it loses focus. It renders the buttons
 * and the note box as siblings, so in a wrapping flex row (`flex flex-wrap`) the
 * buttons sit beside the item's other actions and the box takes its own full line.
 */
export default function CreativeRating({ annotationKey, annotations, onUpdate, label, className = '' }) {
  const entry = annotations?.[annotationKey] ?? null;
  const [open, setOpen] = useState(false);
  const noteId = useId();
  const note = entry?.note ?? '';
  const otherNotes = (entry?.others ?? []).filter((other) => other.note);
  const hasNote = Boolean(note) || otherNotes.length > 0;
  const save = (text) => {
    const next = text.trim();
    if (next !== note) void onUpdate(annotationKey, { note: next });
  };
  return (
    <>
      <div className={`flex items-center gap-0.5 ${className}`}>
        <RatingButtons dense label={label}
          rating={{ value: entry?.rating ?? null, onRate: (next) => onUpdate(annotationKey, { rating: next }), title: CREATIVE_TITLES }} />
        <button type="button" aria-expanded={open} aria-controls={open ? noteId : undefined}
          onClick={() => setOpen((value) => !value)}
          aria-label={`${hasNote ? 'Edit note' : 'Add note'}, ${label}`}
          title={note || (hasNote ? 'Notes from your other machines' : 'Add a note')}
          className={`inline-flex min-h-[44px] min-w-[44px] pointer-fine:min-h-7 pointer-fine:min-w-7 items-center justify-center rounded p-1 ${hasNote ? 'text-port-accent' : 'text-port-text-muted hover:text-port-text hover:bg-port-border/50'}`}>
          <StickyNote className="h-3.5 w-3.5" />
        </button>
      </div>
      {open && (
        <div id={noteId} className="flex min-w-0 basis-full flex-col gap-1">
          {otherNotes.map((other) => (
            <p key={other.instanceId} className="break-words text-[11px] text-port-text-muted">
              <span className="font-medium">{other.authorName || 'Other machine'}:</span> {other.note}
            </p>
          ))}
          <BlurCommitTextarea value={note} onCommit={save} flushOnUnmount maxLength={NOTE_MAX_LENGTH} rows={2}
            aria-label={`Note, ${label}`} placeholder="What works or doesn't"
            className="w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text" />
        </div>
      )}
    </>
  );
}
