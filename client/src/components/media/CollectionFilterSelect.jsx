import { UNSORTED_ID } from '../../lib/unsorted';

/** Narrows a media list to one collection. `value` is a collection id, `UNSORTED_ID` or '' for all media. */
export default function CollectionFilterSelect({ ref, collections, value, onChange, className = '' }) {
  if (collections.length === 0 && value !== UNSORTED_ID) return null;
  return (
    <select
      ref={ref}
      aria-label="Filter by collection"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={`min-h-[44px] pointer-fine:sm:min-h-0 w-full rounded-lg border border-port-border bg-port-card px-2.5 py-1 text-xs text-port-text truncate ${className}`}
    >
      <option value="">All media</option>
      <option value={UNSORTED_ID}>Unsorted</option>
      {collections.map((c) => (
        <option key={c.id} value={c.id}>{c.name}</option>
      ))}
    </select>
  );
}
