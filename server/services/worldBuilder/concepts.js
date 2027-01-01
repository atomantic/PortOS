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
  REFERENCE_SLOTS, SURFACE_MAP_TYPES, frontViewSource, isModelStale, mapCandidates, modelMedia, normalizeDimensions, viewImages, hasSurfaceMapOverride, isGeometryMapCandidate, surfaceMapRegistrationStatus,
} from '../../lib/catalog/catalogSurfaceMaps.js';
import { itemPath } from '../../lib/worldBuilder/itemPath.js';
import { itemModel } from './itemModel.js';
import { WORLD_CONCEPT_TYPES } from '../../lib/worldBuilder/worldBuilderValidation.js';
import { getIngredient, getIngredientIdentityIds } from '../catalogDB/ingredients.js';
import { listMediaForIngredient } from '../catalogDB/media.js';
import { itemDescription } from './reviewLoop.js';
import { getWorldProject, listWorldProjectRecords, mutateWorldProject } from './store.js';

async function requireProject(id) {
  const project = await getWorldProject(id);
  if (!project) throw new ServerError('World Project not found', { status: 404, code: 'NOT_FOUND' });
  return project;
}

/** What one linked item's 3D references hold: filled views, passing maps per view, models, size. */
export async function describeConcept(ref, runs = [], options) {
  const record = await getIngredient(ref.catalogId);
  if (!record) return { ...ref, item: null };
  const media = await listMediaForIngredient(record.id);
  const views = viewImages(media);
  const filled = REFERENCE_SLOTS.filter((slot) => views[slot]);
  const maps = filled.flatMap((view) => SURFACE_MAP_TYPES.flatMap((type) => {
    const candidate = mapCandidates(media, views[view].mediaKey, type)[0];
    const check = candidate?.library?.map?.check;
    return candidate ? [{ view, type, mediaKey: candidate.mediaKey, ok: check?.ok === true && isGeometryMapCandidate(candidate), reasons: [...(check?.reasons || []), ...(surfaceMapRegistrationStatus(candidate) === 'mismatch' ? candidate.library.map.registration.reasons || [] : [])], registration: surfaceMapRegistrationStatus(candidate), overridden: hasSurfaceMapOverride(candidate) }] : [];
  }));
  const models = modelMedia(media);
  const jobs = runs.filter((r) => r.target?.catalogId === ref.catalogId && ['prepare', 'build', 'rig'].includes(r.kind));
  const dimensions = normalizeDimensions(record.payload?.dimensions) || null;
  const item = {
    id: record.id, name: record.name, type: record.type,
    description: itemDescription(record),
    imageKey: frontViewSource(media, views)?.mediaKey || null, views: filled,
    pictures: Object.fromEntries(filled.map((v) => [v, views[v].mediaKey])),
    maps, passingMaps: Object.fromEntries(SURFACE_MAP_TYPES.map((type) => [type, maps.filter((m) => m.type === type && m.ok).length])),
    models: models.length, staleModels: models.filter((m) => isModelStale(m, views)).length,
    model: await itemModel(ref, jobs, models, views), dimensions,
    estimated: Boolean(dimensions && ref.estimatedSize && Object.keys(ref.estimatedSize).every((key) => dimensions[key] === ref.estimatedSize[key])),
  };
  return { ...ref, item: { ...item, path: itemPath(item, jobs, Date.now(), options) } };
}

export const describeConcepts = (project) => Promise.all((project.concepts || []).map((ref) => describeConcept(ref, project.runs)));

const blenderModels = () => import('../blenderModels/models.js');

/** The published Blender model another world already made for this catalog item (known by any of `ids`), so linking it reuses that model. */
async function modelFromOtherWorld(projectId, ids) {
  const { requireBlenderModel } = await blenderModels();
  for (const other of await listWorldProjectRecords()) {
    if (other.id === projectId) continue;
    const ref = other.concepts.find((c) => ids.includes(c.catalogId) && c.blenderModelId);
    const model = ref ? await requireBlenderModel(ref.blenderModelId).catch(() => null) : null;
    if (model?.publishedBuildId) return model.id;
  }
  return null;
}

/**
 * Link a catalog item. Linking one already in the project changes nothing. An item another world
 * built gets that model (#25624), so the scene can place it at once; it stays that world's, and a
 * build or rig here makes this world a model of its own.
 */
export async function addWorldConcept(projectId, { catalogId }) {
  await requireProject(projectId);
  const item = await getIngredient(catalogId);
  if (!item) throw new ServerError('That catalog item no longer exists. Choose another one.', { status: 400, code: 'WORLD_CONCEPT_MISSING' });
  if (!WORLD_CONCEPT_TYPES.includes(item.type)) {
    throw new ServerError('Choose a cast member, an object or a place.', { status: 400, code: 'WORLD_CONCEPT_TYPE' });
  }
  // A world keeps the id it linked, so an item merged since is there under the id it had.
  const ids = await getIngredientIdentityIds(item.id);
  const blenderModelId = await modelFromOtherWorld(projectId, ids);
  return mutateWorldProject(projectId, (current) => (current.concepts.some((c) => ids.includes(c.catalogId)) ? current : {
    ...current,
    concepts: [...current.concepts, { catalogId: item.id, type: item.type, approved: true, modelBuildId: null, ...(blenderModelId ? { blenderModelId, modelShared: true } : {}) }],
  }));
}

/**
 * Use a published Blender model someone already made (in Create > 3D or another world) as this
 * concept's model (#25624). Its published GLB is saved on the catalog item too, as every finished
 * model is; it was not built from the item's views, so it never reads as out of date with them.
 */
export async function setWorldConceptModel(projectId, catalogId, { blenderModelId }) {
  const project = await requireProject(projectId);
  if (!project.concepts.some((c) => c.catalogId === catalogId)) throw new ServerError('That item is not in this world.', { status: 404, code: 'NOT_FOUND' });
  const item = await getIngredient(catalogId);
  if (!item) throw new ServerError('That catalog item no longer exists.', { status: 400, code: 'WORLD_CONCEPT_MISSING' });
  const { requireBlenderModel } = await blenderModels();
  const model = await requireBlenderModel(blenderModelId).catch(() => null);
  if (!model?.publishedBuildId) {
    throw new ServerError('Choose a Blender model with a published build.', { status: 400, code: 'WORLD_MODEL_UNPUBLISHED' });
  }
  const { conceptBuilding } = await import('./orchestrator.js');
  const next = await changeConcept(projectId, catalogId, (list, current) => {
    // Checked again in the write: a build admitted meanwhile would replace the choice when it ends.
    if (conceptBuilding(current, catalogId)) {
      throw new ServerError('This model is being made. Stop it or wait for it to finish first.', { status: 409, code: 'WORLD_BUILD_RUNNING' });
    }
    return list.map((c) => (c.catalogId === catalogId
      ? { ...c, blenderModelId: model.id, modelShared: true, modelBuildId: null, modelMediaKey: null, publishedBuildId: null, pendingCopy: null, rigRunId: null, rigActions: null } : c));
  });
  const { saveModelToCatalog } = await import('./assetBuilder.js');
  await saveModelToCatalog(item, {}, model.id, model.publishedBuildId);
  return next;
}

/** `{ [blenderModelId]: [{ id, name, catalogId }] }`: the worlds whose concepts use each Blender model. */
export async function worldModelUses() {
  const uses = {};
  for (const project of await listWorldProjectRecords()) {
    for (const concept of project.concepts) {
      if (!concept.blenderModelId) continue;
      (uses[concept.blenderModelId] ||= []).push({ id: project.id, name: project.name, catalogId: concept.catalogId });
    }
  }
  return uses;
}

function changeConcept(projectId, catalogId, change) {
  return mutateWorldProject(projectId, (current) => {
    if (!current.concepts.some((c) => c.catalogId === catalogId)) {
      throw new ServerError('That item is not in this world.', { status: 404, code: 'NOT_FOUND' });
    }
    return { ...current, concepts: change(current.concepts, current) };
  });
}

/** Include a concept in Build all (`approved: true`), or leave it out. */
export async function updateWorldConcept(projectId, catalogId, { approved }) {
  await requireProject(projectId);
  return changeConcept(projectId, catalogId, (list) => list.map((c) => (c.catalogId === catalogId ? { ...c, approved } : c)));
}

/** Unlink a catalog item from the world. The item itself is untouched. */
export async function removeWorldConcept(projectId, catalogId) {
  await requireProject(projectId);
  return changeConcept(projectId, catalogId, (list) => list.filter((c) => c.catalogId !== catalogId));
}
