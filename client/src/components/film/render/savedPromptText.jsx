import { useState } from 'react';
import { FILM_SHOT_PROMPT_MAX } from '../../../../../server/lib/film/shotEffectsValidation.js';

// A director's text box that saves on blur: null when blank or back at `fallback`, never over the limit.
export function useSavedText(saved, fallback, onSave) {
  const [typed, setTyped] = useState(null);
  const text = typed ?? saved ?? fallback;
  const over = text.length > FILM_SHOT_PROMPT_MAX;
  const commit = () => {
    if (over || typed == null || text === (saved ?? fallback)) { if (!over) setTyped(null); return; }
    onSave(!text.trim() || text === fallback ? null : text);
    // Drop the typed draft so the saved or starting text shows again, including after a blank save.
    setTyped(null);
  };
  const reset = () => { setTyped(null); onSave(null); };
  return { text, over, setTyped, commit, reset };
}

export const OverLimit = ({ length }) => (
  <p role="alert" className="text-[11px] text-port-error">
    This prompt is {length} characters; the limit is {FILM_SHOT_PROMPT_MAX}. It is not saved until it is shorter.
  </p>
);
