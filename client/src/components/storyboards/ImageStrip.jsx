import { X } from '../icons';
import MediaImage from '../MediaImage';
import { takeSrc } from './storyboardArt';

/** A panel's reference pictures as small named tiles, each removable when `onRemove` is given. */
export default function ImageStrip({ images, onRemove, label }) {
  if (!images.length) return <p className="text-xs text-port-text-muted">No images.</p>;
  return (
    <ul className="grid grid-cols-3 sm:grid-cols-4 gap-1.5" aria-label={label}>
      {images.map((ref) => (
        <li key={ref.image} className="relative">
          <MediaImage thumbnail src={takeSrc(ref)} alt={ref.label || ''} loading="lazy" className="w-full aspect-square object-cover rounded border border-port-border" />
          {ref.label && <span className="block truncate text-[10px] text-port-text-muted">{ref.label}</span>}
          {onRemove && (
            <button type="button" onClick={() => onRemove(ref)} aria-label={`Remove ${ref.label || 'reference'}`}
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 absolute top-0 right-0 min-h-[32px] min-w-[32px] inline-flex items-center justify-center rounded port-media-overlay-strong port-media-overlay-item">
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
