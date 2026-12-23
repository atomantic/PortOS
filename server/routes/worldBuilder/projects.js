/**
 * World Builder projects (#25617): create, list, read, change and delete a World Project.
 *
 * Writes need operator authority through the default-deny host-control gate.
 */
import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { createWorldProjectSchema, patchWorldProjectSchema } from '../../lib/worldBuilder/worldBuilderValidation.js';

const router = Router();
const projects = () => import('../../services/worldBuilder/projects.js');
const store = () => import('../../services/worldBuilder/store.js');

router.get('/projects', asyncHandler(async (_req, res) => {
  const { listWorldProjects } = await store();
  res.json(await listWorldProjects());
}));

router.post('/projects', asyncHandler(async (req, res) => {
  const input = validateRequest(createWorldProjectSchema, req.body ?? {});
  const { createWorldProject } = await store();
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

router.delete('/projects/:id', asyncHandler(async (req, res) => {
  const { deleteWorldProject } = await store();
  res.json(await deleteWorldProject(req.params.id));
}));

export default router;
