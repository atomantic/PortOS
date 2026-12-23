import { useEffect, useState } from 'react';

/**
 * The text of one pin while it is edited: `{ draft, setDraft, dirty, saving, leave }`.
 *
 * `leave` saves a changed draft, then closes; a failed save keeps the editor open. The draft is compared
 * with the text it opened with. So an edit from another machine never erases what is being typed, and
 * leaving an unchanged draft does not write the old text over that edit. `onDraftChange` hears +1 while
 * the draft is unsaved and -1 when it is not, for the page's leave guard.
 */
export default function usePinDraft({ text, onSave, onClose, onDraftChange }) {
  const [opened] = useState(text);
  const [draft, setDraft] = useState(text);
  const [saving, setSaving] = useState(false);
  const dirty = draft.trim() !== opened;
  useEffect(() => {
    if (!dirty) return undefined;
    onDraftChange(1);
    return () => onDraftChange(-1);
  }, [dirty, onDraftChange]);

  const leave = async () => {
    if (saving) return;
    if (dirty) {
      setSaving(true);
      const saved = await onSave(draft.trim());
      setSaving(false);
      if (!saved) return;
    }
    onClose();
  };
  return { draft, setDraft, dirty, saving, leave };
}
