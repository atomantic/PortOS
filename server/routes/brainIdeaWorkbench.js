import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { verifyRequestSessionIdentity } from '../services/auth.js';
import { ideaWorkbenchIdeaIdSchema, ideaWorkbenchQueueSchema } from '../lib/ideaWorkbenchValidation.js';
import { queueBrainIdeaDraft, listIdeaDraftProviders, getIdeaDraftHold } from '../services/brain/ideaWorkbench.js';

const router = Router();

// The central host gate covers all Workbench requests. With authentication on,
// only a signed-in operator may grant future provider access to saved notes or
// read the private draft; a delegated agent cannot use its run token here.
export async function assertWorkbenchOperator(req) {
  if (req.portosAuthContext?.enabled === false) return;
  const session = await verifyRequestSessionIdentity(req);
  if (session?.kind !== 'session' || session.label !== null) {
    throw new ServerError('Open Workbench from your signed-in PortOS session.', { status: 403, code: 'IDEA_DRAFT_OPERATOR_REQUIRED' });
  }
}
router.use('/workbench', asyncHandler(async (req, _res, next) => {
  await assertWorkbenchOperator(req);
  next();
}));

router.get('/workbench/providers', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await listIdeaDraftProviders());
}));
router.get('/workbench/waiting', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json({ waitingFor: await getIdeaDraftHold() });
}));
router.post('/workbench/ideas/:ideaId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { ideaId } = validateRequest(ideaWorkbenchIdeaIdSchema, req.params);
  res.status(201).json(await queueBrainIdeaDraft(ideaId, validateRequest(ideaWorkbenchQueueSchema, req.body)));
}));

export default router;
