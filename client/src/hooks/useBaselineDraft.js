/**
 * Editable form draft that follows its server baseline: `[draft, setDraft] = useBaselineDraft(baseline)`.
 *
 * Use when: A flat form of primitive fields (compared as strings) can be changed by a realtime event or
 * another tab while open. A clean draft adopts the new baseline; a draft with local edits keeps them.
 */

import { useState } from 'react';

const sameFields = (a, b) => Object.keys(a).every((key) => String(a[key]) === String(b[key]));

export default function useBaselineDraft(baseline) {
  const [draft, setDraft] = useState(baseline);
  const [lastBaseline, setLastBaseline] = useState(baseline);
  // Render-time derived state: callers may rebuild `baseline` every render, so compare by value.
  if (!sameFields(lastBaseline, baseline)) {
    setLastBaseline(baseline);
    if (sameFields(lastBaseline, draft)) setDraft(baseline);
  }
  return [draft, setDraft];
}
