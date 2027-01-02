// Catalog source for GalleryImagePicker: search/filter ingredients, then pick one of the
// ingredient's portrait, reference or sheet images. `onPick({ filename, label })` fires per image.
// With `onPickIngredient(ingredient)` a click picks the catalog item itself instead;
// ids in `excludedIngredients` are shown as already linked and cannot be picked.

import { useCallback, useState } from 'react';
import { ArrowLeft } from '../icons';
import { getCatalogIngredientDetails } from '../../services/apiCatalog';
import useListResource from '../../hooks/useListResource';
import CatalogPickerList from '../catalog/CatalogPickerList';
import ListLoadError from '../ui/ListLoadError';
import PickerImageGrid from './PickerImageGrid';
import { catalogReferenceImages } from './catalogReferenceImages';

function IngredientImages({ ingredient, excluded, onBack, onPick }) {
  const fetchImages = useCallback(async () => {
    const details = await getCatalogIngredientDetails(ingredient.id, { view: 'media', silent: true });
    return catalogReferenceImages(ingredient, details);
  }, [ingredient]);
  const { items: images, state, error, retry } = useListResource(fetchImages);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={onBack} className="min-h-11 inline-flex items-center gap-1 rounded border border-port-border px-2 text-xs text-port-accent hover:border-port-accent">
          <ArrowLeft size={14} aria-hidden="true" /> Choose another catalog item
        </button>
        <span className="text-sm text-gray-400 break-words min-w-0">{ingredient.name || 'Catalog item'}</span>
      </div>
      {state === 'loading' && <p className="text-sm text-gray-400">Loading images…</p>}
      {state === 'error' && <ListLoadError what="images" error={error} onRetry={retry} />}
      {state === 'ready' && images.length === 0 && <p className="text-sm text-gray-400">This catalog item has no reference images.</p>}
      {state === 'ready' && images.length > 0 && <PickerImageGrid images={images} excluded={excluded} onPick={onPick} />}
    </div>
  );
}

export default function CatalogPickerPane({ excluded, onPick, onPickIngredient, excludedIngredients = [] }) {
  const [ingredient, setIngredient] = useState(null);
  return (
    <>
      {ingredient && (
        <IngredientImages ingredient={ingredient} excluded={excluded} onBack={() => setIngredient(null)}
          onPick={(row) => onPick({ ...row, ingredient })} />
      )}
      {/* Hidden rather than removed, so going back keeps the search and loaded pages. */}
      <div className="space-y-3" hidden={Boolean(ingredient)}>
        <CatalogPickerList
          onPick={onPickIngredient || setIngredient}
          disabledNote={(it) => (onPickIngredient && excludedIngredients.includes(it.id) ? 'Already linked to this image' : null)}
          renderEmpty={({ filtering }) => (
            <p className="text-sm text-gray-400">{filtering ? 'No catalog items match your search or filter.' : 'No catalog items yet.'}</p>
          )}
          searchLabel="Search catalog"
          typeLabel="Filter catalog by type"
          what="catalog items"
          loadMoreLabel="Load more catalog items"
        />
      </div>
    </>
  );
}
