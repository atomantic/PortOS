// Undo for a deleted catalog item: the delete toast's button and the "Recently deleted" rows.
import { restoreCatalogIngredient } from '../../services/apiCatalog';
import { showBoardUndoToast } from '../ui/BoardUndoToast';
import toast from '../ui/Toast';

/**
 * Fired on `window` with `{ detail: { id } }` after a restore. The toast outlives the page that
 * raised it, so whichever catalog list is mounted by then reloads itself from this.
 */
export const CATALOG_RESTORED_EVENT = 'portos:catalog-restored';

export async function restoreCatalogItem(id) {
  const ok = await restoreCatalogIngredient(id, { silent: true })
    .then(() => true)
    .catch((err) => { toast.error(err?.message || 'Restore failed'); return false; });
  if (ok) window.dispatchEvent(new CustomEvent(CATALOG_RESTORED_EVENT, { detail: { id } }));
  return ok;
}

export function showCatalogDeletedToast({ id, name }) {
  showBoardUndoToast(`Deleted "${name || '(untitled)'}"`, () => restoreCatalogItem(id));
}
