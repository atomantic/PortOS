import { Check } from '../../icons';

/** Over a card or tile in the cleanup list: its pick box and, in the bare grid, what its place uses now. */
export default function UnusedTileMarks({ item, picked, disabled, onToggle, showReplacement }) {
  const now = showReplacement && item.raw?.unused?.find((place) => place.by?.thumbnailUrl);
  return (
    <>
      <button type="button" role="checkbox" aria-checked={picked} aria-label={`Pick ${item.title || item.filename} for deletion`} disabled={disabled}
        onClick={() => onToggle(item)} className="absolute left-0 top-0 z-10 flex h-11 w-11 items-center justify-center disabled:opacity-50">
        <span className={`flex h-6 w-6 items-center justify-center rounded border ${picked ? 'border-port-accent bg-port-accent text-port-on-accent' : 'port-media-overlay-strong border-white/70'}`}>
          {picked && <Check className="h-4 w-4" aria-hidden="true" />}
        </span>
      </button>
      {now && <img src={now.by.thumbnailUrl} alt="Used there now" title={`${[now.title || now.label, now.role].filter(Boolean).join(' · ')} uses this now`} loading="lazy"
        className="pointer-events-none absolute right-1 top-1 h-10 w-10 rounded border border-port-border object-cover" />}
    </>
  );
}
