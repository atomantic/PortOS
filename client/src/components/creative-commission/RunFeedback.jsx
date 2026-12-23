/** Like, dislike and note control that steers a commission's next run. */
import { useState } from 'react';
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

// Rate/annotate control for one run, or for one sketch of a run (`name` is its title). Thumbs submit immediately,
// carrying whatever note is in the field; the current rating (if any) is shown
// highlighted. Note state is local so typing doesn't re-render the whole gallery.
//
// Note edits use an EXPLICIT Save affordance, not blur/focus autosave. Autosave
// on blur is a nest of edge cases — it races the vote request (blur during a
// busy window never retries), and can't reliably tell "tabbed through a thumb"
// from "clicked a thumb." A visible Save button (shown only while the note is
// dirty) makes the unsaved state obvious and unambiguous, and Enter is a
// shortcut for the same action. A note can't be saved before a rating exists (a
// rating is required), so the affordance only appears once the run is thumbed.
export function RunFeedback({ runId, name = null, current, onRate, tasteAware = false }) {
  const [note, setNote] = useState(current?.note || '');
  const [tags, setTags] = useState(current?.tags || []);
  const [busy, setBusy] = useState(false);
  const rating = current?.rating;
  const isUp = rating === 'up' || (typeof rating === 'number' && rating > 0);
  const isDown = rating === 'down' || (typeof rating === 'number' && rating < 0);

  const submit = async (value) => {
    setBusy(true);
    try { await onRate(runId, value, note.trim(), tags); }
    finally { setBusy(false); }
  };

  // A note edited after the run was rated is "dirty" until re-saved under the
  // existing rating. The Save button/Enter shortcut is gated on this.
  const noteDirty = !!rating && note.trim() !== (current?.note || '');
  const currentTags = current?.tags || [];
  const tagsDirty = !!rating && JSON.stringify([...tags].sort()) !== JSON.stringify([...currentTags].sort());
  const feedbackDirty = noteDirty || tagsDirty;
  const saveNote = () => { if (feedbackDirty && !busy) submit(rating); };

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
      <div className="flex items-center gap-1.5">
      <button
        type="button"
        disabled={busy}
        onClick={() => submit('up')}
        aria-label={`Like ${name || 'this result'}`}
        aria-pressed={isUp}
        title="Like — steer future runs toward this"
        className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-1 rounded disabled:opacity-50 ${isUp ? 'text-port-success' : 'text-port-text-muted hover:text-port-text'}`}
      >
        <ThumbsUp className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => submit('down')}
        aria-label={`Dislike ${name || 'this result'}`}
        aria-pressed={isDown}
        title="Dislike — steer future runs away from this"
        className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-1 rounded disabled:opacity-50 ${isDown ? 'text-port-error' : 'text-port-text-muted hover:text-port-text'}`}
      >
        <ThumbsDown className="w-3.5 h-3.5" />
      </button>
      <input
        className="flex-1 min-w-0 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text focus:outline-none focus:border-port-accent"
        value={note}
        maxLength={1000}
        placeholder={rating ? 'note (Enter to save)' : 'note — rate first'}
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
