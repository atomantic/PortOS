import { useState } from 'react';
import TakeReasonChips from '../media/TakeReasonChips.jsx';

/**
 * Film's review with reasons. Rejecting the default take puts the next one on screen, so the panel keeps
 * asking about the take just rejected: `reasonTake(shown)` is that take, or the shown one when it is rejected.
 */
export function useFilmTakeReasons(choices, onReview) {
  const [lastSrc, setLastSrc] = useState(null);
  const last = choices.find((item) => !item.file && item.review === 'rejected' && item.src === lastSrc) ?? null;
  return {
    review: onReview && ((take, review, ...reasons) => { setLastSrc(review === 'rejected' ? take.src : null); onReview(take, review, ...reasons); }),
    reasonTake: (shown) => (shown && !shown.file && shown.review === 'rejected' ? shown : last),
  };
}

/** The reason chips for one rejected saved take, named when it is not the take on screen. */
export default function FilmTakeReasons({ take, shown = take, onReview, disabled = false }) {
  if (!take || !onReview) return null;
  return <TakeReasonChips reasons={take.reasons} disabled={disabled} className="basis-full"
    label={take === shown ? 'Why?' : `Why not ${take.name}?`} onChange={(reasons) => onReview(take, 'rejected', reasons)} />;
}
