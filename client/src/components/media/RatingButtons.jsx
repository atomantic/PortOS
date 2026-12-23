import { ThumbsDown, ThumbsUp } from '../icons';

const RATING_BUTTONS = [['good', ThumbsUp, 'bg-port-success/90 text-port-on-accent'], ['bad', ThumbsDown, 'bg-port-error/90 text-port-on-accent']];
const DEFAULT_TITLES = { good: 'Good: keep it', bad: 'Bad: a file to clean up' };

/**
 * Good / bad toggle pair. `rating` is `{ value, onRate(next), busy?, title?: { good, bad } }`;
 * tapping the active rating clears it. `dense` keeps a 44px hit area on touch only.
 * `label` names the rated item for screen readers when several sit on one page.
 */
export default function RatingButtons({ rating, dense = false, label = '' }) {
  const size = dense
    ? 'min-h-[44px] min-w-[44px] pointer-fine:min-h-7 pointer-fine:min-w-7 p-1'
    : 'min-h-[44px] min-w-[44px] p-1.5';
  return RATING_BUTTONS.map(([value, Icon, on]) => {
    const active = rating.value === value;
    const name = value === 'good' ? 'Good' : 'Bad';
    return (
      <button key={value} type="button" disabled={rating.busy} aria-pressed={active}
        onClick={() => rating.onRate(active ? null : value)}
        className={`${size} inline-flex items-center justify-center rounded disabled:opacity-50 ${active ? on : 'text-port-text-muted hover:text-port-text hover:bg-port-border/50'}`}
        aria-label={label ? `${name}, ${label}` : name}
        title={active ? `Rated ${value} (tap to clear)` : (rating.title?.[value] || DEFAULT_TITLES[value])}>
        <Icon className={dense ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
      </button>
    );
  });
}
