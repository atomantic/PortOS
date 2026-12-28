/**
 * Metadata-free art gallery for board and card game components.
 *
 * Hides creation forms, component text, status badges, and copy counts so the
 * designer can inspect rendered game art side by side at each component's trim
 * aspect ratio. Clicking any tile opens the full MediaPreview lightbox.
 */

import MediaImage from '../MediaImage';
import { tabletopComponentSizeMm, tabletopKindLabel } from '../../lib/tabletop.js';

export const TABLETOP_GALLERY_DENSITIES = [
  { id: 'compact', label: 'S', title: 'Compact tiles (more per row)', gridClassName: 'grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-1.5' },
  { id: 'medium', label: 'M', title: 'Medium tiles', gridClassName: 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2' },
  { id: 'large', label: 'L', title: 'Large tiles', gridClassName: 'grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3' },
];

export function primaryComponentImageRef(component) {
  if (component?.primaryImageRef) return component.primaryImageRef;
  const refs = Array.isArray(component?.imageRefs) ? component.imageRefs : [];
  return refs.at(-1) || null;
}

function fallbackImageUrls(component, primary) {
  const refs = Array.isArray(component?.imageRefs) ? component.imageRefs : [];
  const urls = [];
  for (let i = refs.length - 1; i >= 0; i -= 1) {
    const ref = refs[i];
    if (typeof ref === 'string' && ref && ref !== primary) urls.push(`/data/images/${ref}`);
  }
  return urls;
}

export default function TabletopComponentsGallery({
  game,
  entries,
  density,
  filter,
  onPreview,
  onExitGallery,
}) {
  if (!entries.length) {
    const kindPhrase = filter === 'all' ? 'component' : tabletopKindLabel(filter, game.format).toLowerCase();
    return (
      <div className="space-y-3 rounded-xl border border-dashed border-port-border py-12 text-center text-sm text-gray-500">
        <p>No rendered {kindPhrase} art yet.</p>
        <button
          type="button"
          onClick={onExitGallery}
          className="inline-flex min-h-[44px] items-center rounded-lg border border-port-border px-4 text-sm text-gray-300 hover:border-port-accent hover:text-white"
        >
          Show component list
        </button>
      </div>
    );
  }

  return (
    <ul aria-label="Component art gallery" className={`grid items-start ${density.gridClassName}`}>
      {entries.map(({ component, filename }) => {
        const { widthMm, heightMm } = tabletopComponentSizeMm(component);
        const src = `/data/images/${filename}`;
        return (
          <li
            key={component.id}
            className="group relative min-w-0 overflow-hidden rounded-lg border border-port-border/60 bg-port-bg transition-colors hover:border-port-accent/70"
            style={{ aspectRatio: `${widthMm} / ${heightMm}` }}
          >
            <button
              type="button"
              onClick={() => onPreview(component, filename)}
              aria-label={`Preview ${component.name}`}
              title={component.name}
              className="block h-full min-h-[44px] w-full min-w-[44px] cursor-zoom-in focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-port-accent"
            >
              <MediaImage
                src={src}
                thumbnail
                fallbackSrc={fallbackImageUrls(component, filename)}
                assetSrc={src}
                alt={component.name}
                className="h-full w-full object-contain transition-transform duration-200 group-hover:scale-[1.02]"
                loading="lazy"
              />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
