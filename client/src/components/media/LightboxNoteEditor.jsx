import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useRef, useState } from 'react';

export const NOTE_MAX = 2000;
const NOTE_DEBOUNCE_MS = 500;
const SAVED_INDICATOR_MS = 1500;
// Notes typed but not saved, by item key: a failed save and closing the viewer must not drop the text.
const unsavedNotes = new Map();

// Debounced "My note" editor. Local draft state debounces saves so each
// keystroke doesn't PATCH. onSaveRef keeps the debounce effect off the
// parent's render churn — page components pass inline-arrow
// onAnnotationChange callbacks, which would otherwise restart the timer every
// time a media-gen event arrived.
export default function LightboxNoteEditor({ itemKey, annotation, onAnnotationChange, detailStatus = 'ready', onRetryDetail = null }) {
  const [noteDraft, setNoteDraft] = useState(unsavedNotes.get(itemKey) ?? annotation?.note ?? '');
  const [saveStatus, setSaveStatus] = useState('idle');
  // The text whose save failed. It waits for an edit, for Retry or for the next opening.
  const [failedNote, setFailedNote] = useState(null);
  const fieldRef = useRef(null);
  const shownRef = useRef(null);
  useEffect(() => { shownRef.current = { itemKey, noteDraft }; });
  const onSaveRef = useRef(onAnnotationChange);
  const pendingNoteRef = useRef(null);
  useEffect(() => { onSaveRef.current = onAnnotationChange; });
  const save = async (key, note) => {
    const result = await onSaveRef.current({ note });
    const failed = result?.ok === false;
    if (!failed && unsavedNotes.get(key) === note) unsavedNotes.delete(key);
    if (shownRef.current.itemKey !== key || shownRef.current.noteDraft !== note) return;
    setFailedNote(failed ? note : null);
    setSaveStatus(failed ? 'error' : 'saved');
  };
  const editNote = (note) => {
    setNoteDraft(note);
    setFailedNote(null);
    if (!itemKey) return;
    if (note === (annotation?.note ?? '')) unsavedNotes.delete(itemKey);
    else unsavedNotes.set(itemKey, note);
  };
  // Sync noteDraft to whatever the server says (server push, save echo,
  // initial load). Kept separate from the item-swap effect so a successful
  // save's prop update doesn't also reset saveStatus and hide "Saved".
  useEffect(() => {
    setNoteDraft(unsavedNotes.get(itemKey) ?? annotation?.note ?? '');
  }, [itemKey, annotation?.note]);
  // On item swap (or full unmount): flush any pending note to the *old* item's
  // save callback before resetting local state. onSaveRef still holds the old
  // closure at cleanup time because React runs effect cleanups before the new
  // render's ref-update effect body fires. Without this, prev/next silently
  // drops a mid-debounce edit.
  useEffect(() => {
    setSaveStatus('idle');
    setFailedNote(null);
    return () => {
      if (pendingNoteRef.current !== null && onSaveRef.current) {
        void save(itemKey, pendingNoteRef.current);
        pendingNoteRef.current = null;
      }
    };
  }, [itemKey]);
  useEffect(() => {
    if (!onSaveRef.current || detailStatus !== 'ready') {
      pendingNoteRef.current = null;
      return undefined;
    }
    if (isTextOverLimit(noteDraft, NOTE_MAX) || noteDraft === (annotation?.note ?? '')) {
      pendingNoteRef.current = null;
      // Nothing left to save: an edit typed back to the saved text, or the
      // one render after prev/next where the draft still held the previous
      // item's note. Either one armed 'pending' with no save to clear it.
      setSaveStatus((status) => (status === 'pending' ? 'idle' : status));
      return undefined;
    }
    if (noteDraft === failedNote) {
      pendingNoteRef.current = null;
      return undefined;
    }
    pendingNoteRef.current = noteDraft;
    setSaveStatus('pending');
    const handle = setTimeout(() => {
      pendingNoteRef.current = null;
      setSaveStatus('saving');
      void save(itemKey, noteDraft);
    }, NOTE_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [noteDraft, annotation?.note, failedNote, detailStatus]);
  useEffect(() => {
    if (saveStatus !== 'saved') return undefined;
    const handle = setTimeout(() => setSaveStatus('idle'), SAVED_INDICATOR_MS);
    return () => clearTimeout(handle);
  }, [saveStatus]);

  if (detailStatus === 'loading') {
    return (
      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="text-gray-500 uppercase tracking-wide">My note</span>
          <span className="text-[10px] text-gray-500">Loading…</span>
        </div>
        <div
          role="status"
          className="w-full min-h-[4.5rem] bg-port-bg/60 border border-port-border rounded p-2 text-xs text-gray-400 flex items-center"
        >
          Loading saved note…
        </div>
      </div>
    );
  }

  if (detailStatus === 'error') {
    return (
      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="text-gray-500 uppercase tracking-wide">My note</span>
          <span className="text-[10px] text-port-error">Unavailable</span>
        </div>
        <div className="w-full bg-port-bg/60 border border-port-border rounded p-2 text-xs text-gray-400 flex items-center justify-between gap-2">
          <span role="alert" className="text-port-error">Could not load saved note.</span>
          {onRetryDetail && (
            <button
              type="button"
              onClick={onRetryDetail}
              className="min-h-[44px] px-2 text-xs text-port-accent hover:underline shrink-0"
            >
              Retry
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-gray-500 uppercase tracking-wide">My note</span>
        <div className="flex items-center gap-2 text-[10px] text-gray-500">
          {(saveStatus === 'pending' || saveStatus === 'saving') && <span>Saving…</span>}
          {saveStatus === 'saved' && <span className="text-port-success">Saved</span>}
          {saveStatus === 'error' && (
            <>
              <span role="alert" className="text-port-error">Not saved</span>
              <button type="button" onClick={() => { fieldRef.current?.focus(); setFailedNote(null); }} className="min-h-[44px] px-2 text-xs text-port-accent">Retry</button>
            </>
          )}
          {saveStatus === 'idle' && !isTextOverLimit(noteDraft, NOTE_MAX) && <span>Saves automatically</span>}
        </div>
      </div>
      <LimitedTextarea
        ref={fieldRef}
        aria-label="Note"
        value={noteDraft}
        onChange={(e) => editNote(e.target.value)}
        placeholder="Add a note — use this for cover, reshoot at 24fps, etc."
        rows={3}
        limit={NOTE_MAX}
        className="w-full bg-port-bg border border-port-border rounded p-2 text-xs text-port-text placeholder:text-port-text-subtle focus:outline-hidden focus:border-port-accent resize-y"
      />
    </div>
  );
}
