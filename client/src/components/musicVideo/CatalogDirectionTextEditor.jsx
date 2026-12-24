import { bareButtonClass as buttonClass } from './controlClasses.js';
import { useState } from 'react';
import { Pencil, Save } from '../icons';
import DirectionWordsFields, { wordsDraftFrom, wordsEditsFrom, wordsOverLimit } from './cast/DirectionWordsFields.jsx';
import useSwapFocus from '../../hooks/useSwapFocus.js';

/**
 * The words a catalog check-in keeps from its earlier generated direction: the
 * look line, the protagonist's signature, rules and expressions, the props and
 * the overlay concept. The catalog owns the cast, environments and objects, so
 * saving re-renders nothing; Rebuild guide shows the edited text. Keyed by the
 * parent on the direction itself so a saved direction resets the draft.
 */
export default function CatalogDirectionTextEditor({ project, direction, busy, onSave }) {
  const [open, setOpen] = useState(false);
  const openRef = useSwapFocus(open);
  const [draft, setDraft] = useState(() => wordsDraftFrom(direction));
  const edits = wordsEditsFrom(direction, draft);
  const dirty = Object.keys(edits).length > 0;

  if (!open) {
    return (
      <button ref={openRef} type="button" disabled={busy} onClick={() => setOpen(true)} className={`${buttonClass} border border-port-border`}>
        <Pencil size={14} aria-hidden="true" /> Edit direction text
      </button>
    );
  }

  return (
    <fieldset ref={openRef} disabled={busy} className="w-full min-w-0 space-y-3 rounded border border-port-border p-2">
      <legend className="px-1 text-xs text-port-text-muted">Edit direction text</legend>
      <DirectionWordsFields draft={draft} setDraft={setDraft} idPrefix={`mv-catalog-direction-${project.id}`} />
      <p className="text-xs text-port-text-muted">Saving changes only these words: nothing re-renders and the approval stays. A prop or element without a name and description is left out. Rebuild the guide to show the new text.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={!dirty || wordsOverLimit(draft)} onClick={() => onSave(edits).then((res) => { if (res) setOpen(false); })} className={`${buttonClass} bg-port-accent text-port-on-accent`}>
          <Save size={14} aria-hidden="true" /> Save direction text
        </button>
        <button type="button" onClick={() => { setDraft(wordsDraftFrom(direction)); setOpen(false); }} className={`${buttonClass} text-port-text-muted`}>Cancel</button>
      </div>
    </fieldset>
  );
}
