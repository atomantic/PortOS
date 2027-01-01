import { ServerError } from '../../lib/errorHandler.js';
import { viewEditRole, viewImages } from '../../lib/catalog/catalogSurfaceMaps.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { listMediaForIngredient } from '../catalogDB/media.js';
import { assertCatalogIdentityWritable } from '../catalogDB/identityAccess.js';

/**
 * Bind a reviewed quick edit to this live view, without assigning the result to
 * the slot. The completion hook files the result even after navigation; the
 * person can accept it only with a separate compare-and-set.
 */
export async function catalogViewEditAttachment(id, { mediaKey, kind, slot }) {
  await assertCatalogIdentityWritable(id);
  const item = await getIngredient(id);
  if (!item) throw new ServerError('Ingredient not found', { status: 404 });
  const source = viewImages(await listMediaForIngredient(id))[slot];
  if (!source || source.mediaKey !== mediaKey || source.kind !== kind || source.readOnly || source.retained
    || (source.ingredientId && source.ingredientId !== item.id)) {
    throw new ServerError('That view changed. Open Edit on the current view and try again.', { status: 409, code: 'CATALOG_VIEW_CHANGED' });
  }
  const { variant, tags, likeness } = source.library || {};
  return {
    ingredientId: item.id, kind: 'reference', role: viewEditRole(slot),
    library: {
      ...(variant ? { variant } : {}), ...(tags ? { tags } : {}), ...(likeness === false ? { likeness: false } : {}),
      guide: false, derivedFrom: { mediaKey, kind },
    },
  };
}
