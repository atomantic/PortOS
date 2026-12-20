import MediaImage from '../MediaImage';

/**
 * Labelled thumbnail grid for picker panes whose images come from a curated source (a catalog
 * ingredient, a mood board) rather than the paginated gallery. Rows are
 * `{ filename, label, notes?, disabled? }`; a filename in `excluded` shows "Already added" and
 * cannot be picked again.
 */
export default function PickerImageGrid({ images, excluded = [], onPick }) {
  const unavailable = new Set(excluded);
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
      {images.map((row) => {
        const selected = unavailable.has(row.filename);
        const notes = [...(row.notes || []), selected && 'Already added'].filter(Boolean);
        const src = `/data/images/${encodeURIComponent(row.filename)}`;
        return (
          <button key={row.filename} type="button" disabled={row.disabled || selected} onClick={() => onPick(row)}
            aria-label={`Use ${row.label}: ${row.filename}${notes.length ? ` · ${notes.join(' · ')}` : ''}`}
            className="min-w-0 rounded border border-port-border bg-port-bg text-left overflow-hidden hover:border-port-accent disabled:opacity-50">
            <MediaImage src={src} thumbnail fallbackSrc={`/data/image-refs/${encodeURIComponent(row.filename)}`} alt="" loading="lazy" className="w-full aspect-square object-cover" />
            <span className="block p-2 text-xs text-gray-300 break-words">{row.label}{notes.length ? ` · ${notes.join(' · ')}` : ''}</span>
          </button>
        );
      })}
    </div>
  );
}
