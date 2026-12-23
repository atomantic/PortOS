/**
 * World Project concepts (#25638): references to Casting, Objects and Environments items.
 *
 * A concept's views, surface maps, measured size and finished model live on
 * the catalog item (its 3D tab), so a world never keeps its own copies. This
 * module links and unlinks items and reports, per item, what its 3D
 * references hold so far. No provider calls.
 */
import { ServerError } from '../../lib/errorHandler.js';
import {
  SURFACE_MAP_TYPES, VIEW_SLOTS, isModelStale, mapCandidates, modelMedia, normalizeDimensions, viewImages,
} from '../../lib/catalog/catalogSurfaceMaps.js';
import { WORLD_CONCEPT_TYPES } from '../../lib/worldBuilder/worldBuilderValidation.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { listMediaForIngredient } from '../catalogDB/media.js';
import { getWorldProject, mutateWorldProject } from './store.js';

async function requireProject(id) {
  const project = await getWorldProject(id);
  if (!project) throw new ServerError('World Project not found', { status: 404, code: 'NOT_FOUND' });
  return project;
}

/** What one linked item's 3D references hold: filled views, passing maps per view, models, size. */
export async function describeConcept(ref) {
  const item = await getIngredient(ref.catalogId);
  if (!item) return { ...ref, item: null };
  const media = await listMediaForIngredient(item.id);
  const views = viewImages(media);
  const filled = VIEW_SLOTS.filter((slot) => views[slot]);
  const maps = Object.fromEntries(SURFACE_MAP_TYPES.map((type) => [type, filled.filter((slot) =>
    mapCandidates(media, views[slot].mediaKey, type).some((m) => m.library?.map?.check?.ok === true)).length]));
  const models = modelMedia(media);
  return {
    ...ref,
    item: {
      id: item.id,
      name: item.name,
      type: item.type,
      imageKey: views.front?.mediaKey || null,
      views: filled,
      passingMaps: maps,
      models: models.length,
      staleModels: models.filter((m) => isModelStale(m, views)).length,
      dimensions: normalizeDimensions(item.payload?.dimensions) || null,
    },
  };
}

export const describeConcepts = (project) => Promise.all((project.concepts || []).map(describeConcept));

/** Link a catalog item. Linking one already in the project changes nothing. */
export async function addWorldConcept(projectId, { catalogId }) {
  await requireProject(projectId);
  const item = await getIngredient(catalogId);
  if (!item) throw new ServerError('That catalog item no longer exists. Choose another one.', { status: 400, code: 'WORLD_CONCEPT_MISSING' });
  if (!WORLD_CONCEPT_TYPES.includes(item.type)) {
    throw new ServerError('A world concept is a cast member, an object or an environment.', { status: 400, code: 'WORLD_CONCEPT_TYPE' });
  }
  return mutateWorldProject(projectId, (current) => (current.concepts.some((c) => c.catalogId === item.id) ? current : {
    ...current,
    concepts: [...current.concepts, { catalogId: item.id, type: item.type, approved: false, modelBuildId: null }],
  }));
}

function changeConcept(projectId, catalogId, change) {
  return mutateWorldProject(projectId, (current) => {
    if (!current.concepts.some((c) => c.catalogId === catalogId)) {
      throw new ServerError('That item is not in this world.', { status: 404, code: 'NOT_FOUND' });
    }
    return { ...current, concepts: change(current.concepts) };
  });
}

/** Approve a concept for building, or take the approval back. */
export async function updateWorldConcept(projectId, catalogId, { approved }) {
  await requireProject(projectId);
  return changeConcept(projectId, catalogId, (list) => list.map((c) => (c.catalogId === catalogId ? { ...c, approved } : c)));
}

/** Unlink a catalog item from the world. The item itself is untouched. */
export async function removeWorldConcept(projectId, catalogId) {
  await requireProject(projectId);
  return changeConcept(projectId, catalogId, (list) => list.filter((c) => c.catalogId !== catalogId));
}
