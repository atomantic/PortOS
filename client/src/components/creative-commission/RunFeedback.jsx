/** Like, dislike and note control that steers a commission's next run. */
import { useEffect, useRef, useState } from 'react';
import { ThumbsDown, ThumbsUp } from '../icons';

const TASTE_FEEDBACK_OPTIONS = [
  ['more-familiar', 'More familiar'],
  ['more-experimental', 'More experimental'],
  ['keep-anchors', 'Keep anchors'],
  ['change-anchors', 'Change anchors'],
];

const TASTE_FEEDBACK_OPPOSITES = {
  'more-familiar': 'more-experimental',
  'more-experimental': 'more-familiar',
  'keep-anchors': 'change-anchors',
  'change-anchors': 'keep-anchors',
};

// Rate/annotate control for one run, or for one sketch (`sketch`, with `name` its title). Thumbs submit immediately,
// carrying whatever note is in the field; the current rating (if any) is shown
// highlighted. Note state is local so typing doesn't re-render the whole gallery.
//
// Note edits use an EXPLICIT Save affordance, not blur/focus autosave. Autosave
// on blur is a nest of edge cases — it races the vote request (blur during a
// busy window never retries), and can't reliably tell "tabbed through a thumb"
// from "clicked a thumb." A visible Save button (shown only while the note is
// dirty) makes the unsaved state obvious and unambiguous, and Enter is a
// shortcut for the same action. Leaving the control (the next idea, a closed dialog, another page) saves
// what is still unsaved, as leaving a pin's text on a mood board does. A note can't be saved before a rating exists (a
// rating is required), so the affordance only appears once the run is thumbed.
//
// The chosen thumb pressed again takes the rating back. On a run it first saves an unsaved note or choice, which cannot
// stand without a rating. A sketch is freer: its note needs none.
export function RunFeedback({ runId, name = null, current, onRate, tasteAware = false, sketch = false }) {
  const savedNote = current?.note || '';
  const savedTags = JSON.stringify(current?.tags || []);
  const [note, setNote] = useState(savedNote);
  const [tags, setTags] = useState(current?.tags || []);
  const [busy, setBusy] = useState(false);
  const rating = current?.rating;
  const isUp = rating === 'up' || (typeof rating === 'number' && rating > 0);
  const isDown = rating === 'down' || (typeof rating === 'number' && rating < 0);

  // A reaction saved elsewhere, such as on another machine, replaces what the fields show.
  useEffect(() => { setNote(savedNote); }, [savedNote]);
  useEffect(() => { setTags(JSON.parse(savedTags)); }, [savedTags]);

  const submit = async (value) => {
    setBusy(true);
    try { await onRate(runId, value, note.trim(), tasteAware ? tags : undefined); }
    finally { setBusy(false); }
  };

  // A note edited after the run was rated is "dirty" until re-saved under the
  // existing rating. The Save button/Enter shortcut is gated on this.
  const canNote = sketch || !!rating;
  const noteDirty = canNote && note.trim() !== savedNote;
  const currentTags = current?.tags || [];
  const tagsDirty = !!rating && JSON.stringify([...tags].sort()) !== JSON.stringify([...currentTags].sort());
  const feedbackDirty = noteDirty || tagsDirty;
  const saveNote = () => { if (feedbackDirty && !busy) submit(rating ?? null); };
  const saveOnLeave = useRef(null);
  saveOnLeave.current = () => { if (feedbackDirty && !busy) onRate(runId, rating ?? null, note.trim(), tasteAware ? tags : undefined); };
  useEffect(() => () => saveOnLeave.current(), []);

  const thumbSize = sketch ? 'min-h-11 min-w-11' : '';
  const iconClass = (on) => (sketch ? `w-5 h-5 ${on ? 'fill-current' : ''}` : 'w-3.5 h-3.5');

  const press = (value, chosen) => submit(chosen && (sketch || !feedbackDirty) ? null : value);

  const toggleTag = (tag) => {
    setTags((value) => {
      if (value.includes(tag)) return value.filter((entry) => entry !== tag);
      const opposite = TASTE_FEEDBACK_OPPOSITES[tag];
      return [...value.filter((entry) => entry !== opposite), tag];
    });
  };

  return (
    <div className="space-y-2">
      {tasteAware && (
        <div className="flex flex-wrap gap-1" aria-label={`Taste steering for run ${runId}`}>
          {TASTE_FEEDBACK_OPTIONS.map(([tag, label]) => (
            <button
              key={tag}
              type="button"
              disabled={busy}
              aria-pressed={tags.includes(tag)}
              onClick={() => toggleTag(tag)}
              className={`rounded border px-1.5 py-0.5 text-[10px] pointer-coarse:min-h-11 disabled:opacity-50 ${tags.includes(tag) ? 'border-port-accent text-port-accent bg-port-accent/15' : 'border-port-border text-port-text-muted'}`}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {tasteAware && !rating && tags.length > 0 && <p role="status" className="text-xs text-port-warning">Like or dislike it to save this choice.</p>}
      <div className="flex items-center gap-1.5">
      <button
        type="button"
        disabled={busy && !sketch}
        onClick={() => press('up', isUp)}
        aria-label={`Like ${name || 'this result'}`}
        aria-pressed={isUp}
        title={sketch ? 'Like (L)' : 'Like — steer future runs toward this'}
        className={`${thumbSize} inline-flex items-center justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11 port-hit-target-24 p-1 rounded disabled:opacity-50 ${isUp ? 'text-port-success' : 'text-port-text-muted hover:text-port-text'}`}
      >
        <ThumbsUp className={iconClass(isUp)} />
      </button>
      <button
        type="button"
        disabled={busy && !sketch}
        onClick={() => press('down', isDown)}
        aria-label={`Dislike ${name || 'this result'}`}
        aria-pressed={isDown}
        title={sketch ? 'Dislike (D)' : 'Dislike — steer future runs away from this'}
        className={`${thumbSize} inline-flex items-center justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11 port-hit-target-24 p-1 rounded disabled:opacity-50 ${isDown ? 'text-port-error' : 'text-port-text-muted hover:text-port-text'}`}
      >
        <ThumbsDown className={iconClass(isDown)} />
      </button>
      <input
        className="flex-1 min-w-0 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text focus:outline-hidden focus:border-port-accent"
        value={note}
        maxLength={1000}
        placeholder={sketch ? 'Add a note' : rating ? 'note (Enter to save)' : 'note — rate first'}
        aria-label={`Feedback note for ${name || `run ${runId}`}`}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); saveNote(); } }}
      />
      {feedbackDirty && (
        <button
          type="button"
          disabled={busy}
          onClick={saveNote}
          aria-label={`Save feedback for ${name || `run ${runId}`}`}
          className="text-xs text-port-accent hover:underline disabled:opacity-50 px-1.5 py-1 whitespace-nowrap"
        >
          Save
        </button>
      )}
      </div>
    </div>
  );
}
