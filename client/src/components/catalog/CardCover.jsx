import { useState } from 'react';
import { Sparkles } from '../icons';
import MediaImage from '../MediaImage';
import { ingredientCoverUrl } from '../../lib/creativeLibraries';

// The grid picture cards sit in, on the Catalog and the library pages.
export const PICTURE_GRID_CLASS = 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3';

// A card's cover URL, plus the callback for an image generated from that card.
// The generated image bridges a stale list row only until an authoritative
// cover or revision arrives.
export function useCardCover(ingredient) {
  const [generated, setGenerated] = useState(null);
  const persisted = ingredientCoverUrl(ingredient);
  const cover = generated?.baseline === persisted && generated?.revision === ingredient.updatedAt
    ? generated.src : persisted;
  return [cover, src => setGenerated({ src, baseline: persisted, revision: ingredient.updatedAt })];
}

export default function CardCover({ src, alt }) {
  return (
    <div className="aspect-[3/4] w-full bg-port-bg flex items-center justify-center overflow-hidden">
      {src ? <MediaImage thumbnail src={src} alt={alt} className="w-full h-full object-cover" loading="lazy" />
        : <Sparkles size={22} className="text-port-text-muted" aria-hidden="true" />}
    </div>
  );
}
