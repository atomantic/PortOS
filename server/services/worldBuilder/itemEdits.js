/** Save a new catalog item and its world link together, or change just the fields edited in the world's drawer. */
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { normalizeDimensions } from '../../lib/catalog/catalogSurfaceMaps.js';
import { createIngredient, updateIngredientPayloadKeys } from '../catalogDB/ingredients.js';
import { attachMedia, lockMediaTable, updateMediaLibrary } from '../catalogDB/media.js';
import { catalogEvents } from '../catalog/catalogEvents.js';
import { proposalRecord } from './conceptDesign.js';
import { mutateWorldWithCatalog } from './store.js';

// The gallery owns normalization and filenames. On a refused transaction discard only this request's new file.
async function withPicture(dataBase64, save) {
  if (!dataBase64) return save(null);
  const { saveUploadedGalleryImage, deleteImage } = await import('../imageGen/localGallery.js');
  return withBackupAssetPublication(async () => {
    const picture = await saveUploadedGalleryImage(dataBase64);
    try {
      return await save(picture);
    } catch (error) {
      // The edit's own error is what the caller needs; a failed cleanup must not replace it.
      try {
        await deleteImage(picture.filename);
      } catch (cleanupError) {
        console.log(`⚠️ Rollback could not remove the rejected picture ${picture.filename}: ${cleanupError.message}`);
      }
      throw error;
    }
  });
}

export async function createWorldItem(projectId, input) {
  const { withUserCreatedLock } = await import('../catalog/catalogPrimitives.js');
  const record = proposalRecord({ ...input, description: input.description || '' }, null);
  const project = await withPicture(input.dataBase64, (picture) => mutateWorldWithCatalog(projectId, async (current, client) => {
    if (picture) await lockMediaTable(client);
    const item = await createIngredient(withUserCreatedLock(record), { client });
    if (picture) await attachMedia(item.id, picture.filename, 'portrait', { client, metadata: picture.metadata });
    return { ...current, concepts: [...current.concepts, { catalogId: item.id, type: item.type, approved: true, modelBuildId: null }] };
  }));
  catalogEvents.emit('primitive-changed', { ingredientId: project.concepts.at(-1).catalogId });
  return project;
}

export async function editWorldItem(projectId, catalogId, patch, { estimate = false } = {}) {
  const { conceptBuilding } = await import('./orchestrator.js');
  let ingredientId;
  const project = await withPicture(patch.dataBase64, (picture) => mutateWorldWithCatalog(projectId, async (current, client) => {
    const ref = current.concepts.find((c) => c.catalogId === catalogId);
    if (!ref) throw new ServerError('That item is no longer in this world.', { status: 404, code: 'NOT_FOUND' });
    if (!estimate && conceptBuilding(current, catalogId)) {
      throw new ServerError('Stop the model first or wait for it to finish.', { status: 409, code: 'WORLD_BUILD_RUNNING' });
    }
    const key = ref.type === 'character' ? 'physicalDescription' : 'description';
    // Match the lock order used by catalog merges before taking the ingredient row.
    if (picture) await lockMediaTable(client);
    let changedSize = false;
    const saved = await updateIngredientPayloadKeys(catalogId, (payload) => {
      changedSize = patch.dimensions !== undefined && !(estimate && normalizeDimensions(payload.dimensions));
      return {
        ...(patch.description !== undefined ? { [key]: patch.description } : {}),
        ...(changedSize ? { dimensions: patch.dimensions } : {}),
      };
    }, { client, invalidateEmbedding: patch.description !== undefined });
    if (!saved) throw new ServerError('This item was deleted.', { status: 404, code: 'NOT_FOUND' });
    ingredientId = saved.ingredient.id;
    if (picture) {
      await attachMedia(ingredientId, picture.filename, 'reference', { client, metadata: picture.metadata });
      await updateMediaLibrary(ingredientId, picture.filename, 'reference', { view: { slot: patch.view } }, { client });
    }
    if (changedSize) ref.estimatedSize = estimate ? patch.dimensions : null;
    return current;
  }));
  catalogEvents.emit('primitive-changed', { ingredientId });
  return project;
}
