/**
 * Editable form draft that follows its server baseline: `{ draft, setDraft, saving, save } = useBaselineDraft(baseline)`.
 *
 * Use when: A flat form of primitive fields (compared as strings) can be changed by a realtime event or
 * another tab while open. Fields merge one by one: an untouched field adopts the new baseline, an edited one
 * keeps the edit, so a form that sends every field does not put old values back.
 * `save(send)` runs `send`, which resolves to the saved fields (null when it failed), and keeps the fields
 * typed while it ran.
 */

import { useState } from 'react';

// Compared as strings: a number box holds "5" for a stored 5.
const sameFields = (a, b) => Object.keys(a).every((key) => String(a[key]) === String(b[key]));
// Fields of `draft` still equal to `from` take the value in `to`; the rest were edited and stay.
const followFields = (draft, from, to) => Object.fromEntries(
  Object.entries(draft).map(([key, value]) => [key, String(value) === String(from[key]) ? to[key] : value]),
);

export default function useBaselineDraft(baseline) {
  const [draft, setDraft] = useState(baseline);
  const [lastBaseline, setLastBaseline] = useState(baseline);
  const [saving, setSaving] = useState(false);
  // Render-time derived state: callers may rebuild `baseline` every render, so compare by value.
  // Held during our own save: a field put back to its old value then is an edit, not a clean draft.
  if (!saving && !sameFields(lastBaseline, baseline)) {
    setLastBaseline(baseline);
    setDraft(followFields(draft, lastBaseline, baseline));
  }
  const save = async (send) => {
    setSaving(true);
    const saved = await send();
    setSaving(false);
    if (!saved) return;
    setLastBaseline(saved);
    // Adopt the server's normalized values, except in fields typed mid-save.
    setDraft((current) => followFields(current, draft, saved));
  };
  return { draft, setDraft, saving, save };
}
