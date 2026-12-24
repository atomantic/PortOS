/** The fields of one edit form in the goal panel. `onDirty` hears whether they differ from what the form opened with. */
import { useEffect, useState } from 'react';

export default function useFormDraft(initial, onDirty) {
  const [seeded] = useState(() => JSON.stringify(initial));
  const [draft, setDraft] = useState(initial);
  const dirty = JSON.stringify(draft) !== seeded;
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);
  return [draft, (patch) => setDraft(current => ({ ...current, ...patch }))];
}
