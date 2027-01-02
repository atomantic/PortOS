import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { catalogMetaHumanBuildSchema, catalogMetaHumanBuildRunSchema, catalogMetaHumanBuildCompleteSchema } from '../lib/catalog/catalogMetaHumanBuildValidation.js';
import { catalogMetaHumanCheckSchema } from '../lib/blenderCheckValidation.js';
import { abortSignalFromResponse } from '../lib/requestAbort.js';
import { catalogPrimitiveOwnerSchema, catalogPrimitiveForkSchema, catalogRefinementSchema, catalogMediaRefineSchema, catalogSurfaceMapSchema, catalogExistingSurfaceMapSchema, catalogSurfaceMapRecheckSchema, catalogSurfaceMapOverrideSchema, catalogViewSchema, catalogDesignSpreadSchema, catalogDesignRenderSchema } from '../lib/catalog/catalogValidation.js';
import { getIngredient } from '../services/catalogDB/ingredients.js';
import { getPrimitiveContext, setPrimitiveOwner, forkPrimitive } from '../services/catalog/catalogPrimitives.js';

const router = Router({ mergeParams: true });

router.post('/media/refine/compose', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogMediaRefineSchema, req.body);
  const { refineCatalogMedia } = await import('../services/catalog/catalogMediaRefinement.js');
  res.json(await refineCatalogMedia(req.params.id, body, { preview: true }));
}));
router.post('/media/refine', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogMediaRefineSchema, req.body);
  const { refineCatalogMedia } = await import('../services/catalog/catalogMediaRefinement.js');
  res.json(await refineCatalogMedia(req.params.id, body));
}));

// 3D tab (#25639): one candidate depth map, normal map or cutout mask for a view image.
const surfaceMaps = () => import('../services/catalog/catalogSurfaceMaps.js');
router.post('/media/maps/compose', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogSurfaceMapSchema, req.body);
  res.json(await (await surfaceMaps()).generateCatalogSurfaceMap(req.params.id, body, { preview: true }));
}));
router.post('/media/maps', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogSurfaceMapSchema, req.body);
  res.json(await (await surfaceMaps()).generateCatalogSurfaceMap(req.params.id, body));
}));
router.get('/media/maps/local-depth', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  if (!await getIngredient(req.params.id)) throw new ServerError('Ingredient not found', { status: 404 });
  res.json((await surfaceMaps()).listLocalDepthRuns(req.params.id));
}));
router.post('/media/maps/existing', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogExistingSurfaceMapSchema, req.body);
  const result = await (await surfaceMaps()).attachExistingSurfaceMap(req.params.id, body);
  res.status(result.attached ? 201 : 200).json(result);
}));
router.post('/media/maps/recheck', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogSurfaceMapRecheckSchema, req.body);
  res.json(await (await surfaceMaps()).recheckCatalogSurfaceMap(req.params.id, body.mapKey));
}));
router.post('/media/maps/override', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogSurfaceMapOverrideSchema, req.body);
  res.json(await (await surfaceMaps()).setCatalogSurfaceMapOverride(req.params.id, body));
}));
// One view image made to match the front view (or, for the front, the cover image).
router.post('/media/views/compose', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogViewSchema, req.body);
  res.json(await (await surfaceMaps()).generateCatalogView(req.params.id, body, { preview: true }));
}));
router.post('/media/views', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogViewSchema, req.body);
  res.json(await (await surfaceMaps()).generateCatalogView(req.params.id, body));
}));

// Model-building is a host-bound CoS job; only operators may queue or deliver it.
router.get('/media/metahuman-build/active', asyncHandler(async (req, res) => {
  (await import('../services/authGate.js')).assertHostControl(req);
  const { getActiveCatalogMetaHumanBuild } = await import('../services/catalog/catalogMetaHumanBuild.js');
  res.json(await getActiveCatalogMetaHumanBuild(req.params.id));
}));
router.post('/media/metahuman-build', asyncHandler(async (req, res) => {
  (await import('../services/authGate.js')).assertHostControl(req);
  const body = validateRequest(catalogMetaHumanBuildSchema, req.body);
  const { startCatalogMetaHumanBuild } = await import('../services/catalog/catalogMetaHumanBuild.js');
  res.status(202).json(await startCatalogMetaHumanBuild(req.params.id, body));
}));
router.post('/media/metahuman-build/:runId/check', asyncHandler(async (req, res) => {
  (await import('../services/authGate.js')).assertHostControl(req);
  const runId = validateRequest(catalogMetaHumanBuildRunSchema, req.params.runId);
  const body = validateRequest(catalogMetaHumanCheckSchema, req.body ?? {});
  const { checkCatalogMetaHumanBuild } = await import('../services/catalog/catalogMetaHumanBuild.js');
  res.status(202).json(await checkCatalogMetaHumanBuild(req.params.id, runId, body));
}));
router.get('/media/metahuman-build/:runId/surface', asyncHandler(async (req, res) => {
  (await import('../services/authGate.js')).assertHostControl(req);
  const runId = validateRequest(catalogMetaHumanBuildRunSchema, req.params.runId);
  const { measureCatalogMetaHumanBuild } = await import('../services/catalog/catalogMetaHumanBuild.js');
  res.json(await measureCatalogMetaHumanBuild(req.params.id, runId));
}));
router.post('/media/metahuman-build/:runId/complete', asyncHandler(async (req, res) => {
  (await import('../services/authGate.js')).assertHostControl(req);
  const runId = validateRequest(catalogMetaHumanBuildRunSchema, req.params.runId);
  const body = validateRequest(catalogMetaHumanBuildCompleteSchema, req.body);
  const { completeCatalogMetaHumanBuild } = await import('../services/catalog/catalogMetaHumanBuild.js');
  const result = await completeCatalogMetaHumanBuild(req.params.id, runId, body, { signal: abortSignalFromResponse(res) });
  if (!res.writableEnded && !res.destroyed) res.json(result);
}));

// Casting > Design rounds: a provider writes face lines, then a round renders.
const design = () => import('../services/catalog/catalogDesign.js');
router.post('/design/spread/compose', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogDesignSpreadSchema, req.body);
  res.json(await (await design()).spreadCatalogDesign(req.params.id, body, { preview: true }));
}));
router.post('/design/spread', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogDesignSpreadSchema, req.body);
  res.json(await (await design()).spreadCatalogDesign(req.params.id, body));
}));
router.post('/design/render/compose', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogDesignRenderSchema, req.body);
  res.json(await (await design()).renderCatalogDesign(req.params.id, body, { preview: true }));
}));
router.post('/design/render', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogDesignRenderSchema, req.body);
  res.json(await (await design()).renderCatalogDesign(req.params.id, body));
}));

router.get('/universe-context', asyncHandler(async (req, res) => {
  if (!await getIngredient(req.params.id)) throw new ServerError('Ingredient not found', { status: 404 });
  res.json(await getPrimitiveContext(req.params.id));
}));

router.put('/owner', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogPrimitiveOwnerSchema, req.body);
  res.json(await setPrimitiveOwner(req.params.id, body.universeId));
}));

router.post('/fork', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogPrimitiveForkSchema, req.body);
  res.status(201).json(await forkPrimitive(req.params.id, body));
}));

router.post('/refine/compose', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogRefinementSchema, req.body);
  const { refineCatalogDraft } = await import('../services/catalog/catalogRefinement.js');
  res.json(await refineCatalogDraft(req.params.id, body, { preview: true }));
}));
router.post('/refine', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogRefinementSchema, req.body);
  const { refineCatalogDraft } = await import('../services/catalog/catalogRefinement.js');
  res.json(await refineCatalogDraft(req.params.id, body));
}));
export default router;
