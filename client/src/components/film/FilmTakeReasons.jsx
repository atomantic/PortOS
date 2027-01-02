import { useState } from 'react';
import { isRejectedFilmTake } from '../../lib/filmScript.js';
import TakeReasonChips from '../media/TakeReasonChips.jsx';

/**
 * Film's review with reasons. Rejecting the default take puts the next one on screen, so the panel keeps
 * asking about the take just rejected: `reasonTake(shown)` is that take, or the shown one when it is rejected.
 */
export function useFilmTakeReasons(choices, onReview, scopeKey = null) {
  const [lastRejected, setLastRejected] = useState(null);
  if (lastRejected && lastRejected.scope !== scopeKey) setLastRejected(null);
  const last = lastRejected && lastRejected.scope === scopeKey
    ? choices.find((item) => !item.file && isRejectedFilmTake(item) && item.src === lastRejected.src) ?? null
    : null;
  return {
    review: onReview && ((take, review, ...reasons) => {
      setLastRejected(review === 'rejected' ? { src: take.src, scope: scopeKey } : null);
      onReview(take, review, ...reasons);
    }),
    reasonTake: (shown) => (shown && !shown.file && isRejectedFilmTake(shown) ? shown : last),
  };
}

/** The reason chips for one rejected saved take, named when it is not the take on screen. */
export default function FilmTakeReasons({ take, shown = take, onReview, disabled = false }) {
  if (!take || !onReview) return null;
  return <TakeReasonChips reasons={take.reasons} disabled={disabled} className="basis-full"
    label={take === shown ? 'Why?' : `Why not ${take.name}?`} onChange={(reasons) => onReview(take, 'rejected', reasons)} />;
}
