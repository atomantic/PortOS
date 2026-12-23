/**
 * Editable form draft that follows its server baseline: `{ draft, setDraft, saving, save } = useBaselineDraft(baseline)`.
 *
 * Use when: A flat form of primitive fields (compared as strings) can be changed by a realtime event or
 * another tab while open. A clean draft adopts the new baseline; a draft with local edits keeps them.
 * `save(send)` runs `send`, which resolves to the saved fields (null when it failed), and keeps whatever
 * was typed while it ran.
 */

import { useState } from 'react';

const sameFields = (a, b) => Object.keys(a).every((key) => String(a[key]) === String(b[key]));

export default function useBaselineDraft(baseline) {
  const [draft, setDraft] = useState(baseline);
  const [lastBaseline, setLastBaseline] = useState(baseline);
  const [saving, setSaving] = useState(false);
  // Render-time derived state: callers may rebuild `baseline` every render, so compare by value.
  // Held during our own save: a field put back to its old value then is an edit, not a clean draft.
  if (!saving && !sameFields(lastBaseline, baseline)) {
    setLastBaseline(baseline);
    if (sameFields(lastBaseline, draft)) setDraft(baseline);
  }
  const save = async (send) => {
    setSaving(true);
    const saved = await send();
    setSaving(false);
    if (!saved) return;
    setLastBaseline(saved);
    // Adopt the server's normalized values, unless the user kept typing mid-save.
    setDraft((current) => (sameFields(draft, current) ? saved : current));
  };
  return { draft, setDraft, saving, save };
}
