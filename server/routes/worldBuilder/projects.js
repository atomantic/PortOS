/**
 * World Builder projects (#25617): create, list, read, change and delete a World Project.
 *
 * Writes need operator authority through the default-deny host-control gate.
 */
import { Router } from '../../lib/http/index.js';
import { ServerError, asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import {
  addWorldConceptSchema, buildAllWorldConceptsSchema, createWorldProjectSchema, editWorldItemSchema, followUpWorldRunSchema, patchWorldConceptSchema, patchWorldProjectSchema, setWorldConceptModelSchema,
  composeWorldRunSchema, patchWorldSceneRoomSchema, putWorldBeatsSchema, putWorldDirectionSchema, putWorldPlacementsSchema, putWorldRolesSchema, startWorldRunSchema, worldSceneActionSchema,
} from '../../lib/worldBuilder/worldBuilderValidation.js';

const router = Router();
const projects = () => import('../../services/worldBuilder/projects.js');
const store = () => import('../../services/worldBuilder/store.js');

router.get('/projects', asyncHandler(async (_req, res) => {
  const { listWorldProjects } = await store();
  res.json(await listWorldProjects({ cards: true }));
}));

router.post('/projects', asyncHandler(async (req, res) => {
  const input = validateRequest(createWorldProjectSchema, req.body ?? {});
  const { createWorldProject } = await projects();
  res.status(201).json(await createWorldProject(input));
}));

router.get('/projects/:id', asyncHandler(async (req, res) => {
  const { getWorldProjectState } = await projects();
  res.json(await getWorldProjectState(req.params.id));
}));

router.patch('/projects/:id', asyncHandler(async (req, res) => {
  const patch = validateRequest(patchWorldProjectSchema, req.body ?? {});
  const { updateWorldProject } = await projects();
  res.json(await updateWorldProject(req.params.id, patch));
}));

// Concepts (#25638) are catalog items: link one, leave it out of Build all, or unlink it. Each answers with the project state.
const concepts = () => import('../../services/worldBuilder/concepts.js');
const answer = async (res, project) => res.json(await (await projects()).withTool(project));

router.post('/projects/:id/concepts', asyncHandler(async (req, res) => {
  const input = validateRequest(addWorldConceptSchema, req.body ?? {});
  if (input.catalogId) return answer(res, await (await concepts()).addWorldConcept(req.params.id, input));
  const { createWorldItem } = await import('../../services/worldBuilder/itemEdits.js');
  await answer(res, await createWorldItem(req.params.id, input));
}));

router.patch('/projects/:id/concepts/:catalogId/details', asyncHandler(async (req, res) => {
  const patch = validateRequest(editWorldItemSchema, req.body ?? {});
  const { editWorldItem } = await import('../../services/worldBuilder/itemEdits.js');
  await answer(res, await editWorldItem(req.params.id, req.params.catalogId, patch));
}));

router.patch('/projects/:id/concepts/:catalogId', asyncHandler(async (req, res) => {
  const input = validateRequest(patchWorldConceptSchema, req.body ?? {});
  await answer(res, await (await concepts()).updateWorldConcept(req.params.id, req.params.catalogId, input));
}));

router.put('/projects/:id/concepts/:catalogId/model', asyncHandler(async (req, res) => {
  const input = validateRequest(setWorldConceptModelSchema, req.body ?? {});
  await answer(res, await (await concepts()).setWorldConceptModel(req.params.id, req.params.catalogId, input));
}));

// Which worlds use each Blender model, for Create > 3D (#25624).
router.get('/model-uses', asyncHandler(async (_req, res) => {
  res.json(await (await concepts()).worldModelUses());
}));

router.delete('/projects/:id/concepts/:catalogId', asyncHandler(async (req, res) => {
  await answer(res, await (await concepts()).removeWorldConcept(req.params.id, req.params.catalogId));
}));

// Roles and runs (#25618): who does each job, and review / improve runs on a concept.
const orchestrator = () => import('../../services/worldBuilder/orchestrator.js');

router.put('/projects/:id/roles', asyncHandler(async (req, res) => {
  const patch = validateRequest(putWorldRolesSchema, req.body ?? {});
  const { setWorldRoles } = await import('../../services/worldBuilder/roles.js');
  await answer(res, await setWorldRoles(req.params.id, patch));
}));

router.post('/projects/:id/runs/compose', asyncHandler(async (req, res) => {
  const input = validateRequest(composeWorldRunSchema, req.body ?? {});
  res.json(await (await orchestrator()).composeWorldRun(req.params.id, input));
}));

router.post('/projects/:id/runs', asyncHandler(async (req, res) => {
  const input = validateRequest(startWorldRunSchema, req.body ?? {});
  await answer(res, await (await orchestrator()).startWorldRun(req.params.id, input));
}));

// Build every concept that has no up-to-date model and is not left out (#25620); over the concurrency cap they wait queued.
router.post('/projects/:id/runs/build-all', asyncHandler(async (req, res) => {
  const input = validateRequest(buildAllWorldConceptsSchema, req.body ?? {});
  const { project, started, skipped } = await (await orchestrator()).buildAllWorldConcepts(req.params.id, input);
  res.json({ ...await (await projects()).withTool(project), buildAll: { started, skipped } });
}));

router.post('/projects/:id/runs/:runId/cancel', asyncHandler(async (req, res) => {
  await answer(res, await (await orchestrator()).cancelWorldRun(req.params.id, req.params.runId));
}));

router.post('/projects/:id/runs/:runId/review', asyncHandler(async (req, res) => {
  const input = validateRequest(followUpWorldRunSchema, req.body ?? {});
  await answer(res, await (await orchestrator()).followUpWorldRun(req.params.id, req.params.runId, input));
}));

// Save a concept proposal (#25619) as a catalog item in this world; a retry resumes the same item.
router.post('/projects/:id/runs/:runId/proposals/:index/save', asyncHandler(async (req, res) => {
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0) throw new ServerError('Proposal not found', { status: 404, code: 'NOT_FOUND' });
  const { saveConceptProposal } = await import('../../services/worldBuilder/conceptDesign.js');
  await answer(res, await saveConceptProposal(req.params.id, req.params.runId, index));
}));

// The world's scene (#25621): a film made from the world starter, its assets, layout checks and model updates.
const scene = () => import('../../services/worldBuilder/sceneAssembly.js');

router.get('/projects/:id/scene', asyncHandler(async (req, res) => {
  res.json(await (await scene()).getWorldScene(req.params.id));
}));

router.post('/projects/:id/scene', asyncHandler(async (req, res) => {
  validateRequest(worldSceneActionSchema, req.body ?? {});
  await answer(res, await (await scene()).createWorldScene(req.params.id));
}));

router.post('/projects/:id/scene/models', asyncHandler(async (req, res) => {
  validateRequest(worldSceneActionSchema, req.body ?? {});
  res.json(await (await scene()).addNewWorldSceneModels(req.params.id));
}));

router.post('/projects/:id/scene/models/:slug/update', asyncHandler(async (req, res) => {
  validateRequest(worldSceneActionSchema, req.body ?? {});
  res.json(await (await scene()).updateWorldSceneModel(req.params.id, req.params.slug));
}));

router.patch('/projects/:id/scene/room', asyncHandler(async (req, res) => {
  const { outdoors } = validateRequest(patchWorldSceneRoomSchema, req.body ?? {});
  res.json(await (await scene()).setWorldSceneOutdoors(req.params.id, outdoors));
}));

// Where everything stands (#28677); answers `{ saved, findings, scene }`.
router.put('/projects/:id/scene/placements', asyncHandler(async (req, res) => {
  const { placements, revision } = validateRequest(putWorldPlacementsSchema, req.body ?? {});
  res.json(await (await scene()).editWorldPlacements(req.params.id, placements, { expectedRevision: revision }));
}));

// How the scene is shot and lit (#25623); answers `{ saved, findings, scene }`.
router.put('/projects/:id/scene/direction', asyncHandler(async (req, res) => {
  const { direction, revision } = validateRequest(putWorldDirectionSchema, req.body ?? {});
  res.json(await (await scene()).editWorldDirection(req.params.id, direction, { expectedRevision: revision }));
}));

// What happens in the scene (#25622); answers `{ saved, findings, scene }`.
router.put('/projects/:id/scene/beats', asyncHandler(async (req, res) => {
  const { beats, revision } = validateRequest(putWorldBeatsSchema, req.body ?? {});
  res.json(await (await scene()).editWorldBeats(req.params.id, beats, { expectedRevision: revision }));
}));

// The scene as a game / asset pack ZIP (#25624): world-manifest.json and the models it places.
router.get('/projects/:id/scene/asset-pack', asyncHandler(async (req, res) => {
  const abort = new AbortController();
  const onClose = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', onClose);
  try { await (await import('../../services/worldBuilder/assetPack.js')).streamWorldAssetPack(req.params.id, res, { signal: abort.signal }); }
  finally { res.off('close', onClose); }
}));

// Replaces the scene film's starter files with the current starter, edited ones included: the person's explicit refresh.
router.post('/projects/:id/scene/starter', asyncHandler(async (req, res) => {
  validateRequest(worldSceneActionSchema, req.body ?? {});
  res.json(await (await scene()).refreshWorldSceneStarter(req.params.id));
}));

router.delete('/projects/:id', asyncHandler(async (req, res) => {
  const { deleteWorldProject } = await store();
  const deleted = await deleteWorldProject(req.params.id);
  (await orchestrator()).stopWorldRuns(req.params.id);
  res.json(deleted);
}));

export default router;
