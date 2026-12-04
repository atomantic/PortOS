import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { verifyRequestSessionIdentity } from '../services/auth.js';
import { ideaWorkbenchDraftIdSchema, ideaWorkbenchIdeaIdSchema, ideaWorkbenchQueueSchema, ideaWorkbenchDecisionSchema } from '../lib/ideaWorkbenchValidation.js';
import { queueBrainIdeaDraft, listIdeaDraftProviders, signalIdeaDraftReview } from '../services/brain/ideaWorkbench.js';
import { decideDraft, listDrafts, readDraft } from '../services/brain/ideaWorkbenchStore.js';

const router = Router();

// The central host gate covers all Workbench requests. With authentication on,
// only a signed-in operator may grant future provider access to saved notes or
// read the private draft; a delegated agent cannot use its run token here.
router.use('/workbench', asyncHandler(async (req, _res, next) => {
  if (req.portosAuthContext?.enabled !== false) {
    const session = await verifyRequestSessionIdentity(req);
    if (session?.kind !== 'session' || session.label !== null) {
      throw new ServerError('Open Workbench from your signed-in PortOS session.', { status: 403, code: 'IDEA_DRAFT_OPERATOR_REQUIRED' });
    }
  }
  next();
}));

router.get('/workbench/providers', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await listIdeaDraftProviders());
}));
router.get('/workbench/drafts', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await listDrafts());
}));
router.get('/workbench/drafts/:draftId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { draftId } = validateRequest(ideaWorkbenchDraftIdSchema, req.params);
  res.json(await readDraft(draftId));
}));
router.post('/workbench/ideas/:ideaId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { ideaId } = validateRequest(ideaWorkbenchIdeaIdSchema, req.params);
  res.status(201).json(await queueBrainIdeaDraft(ideaId, validateRequest(ideaWorkbenchQueueSchema, req.body)));
}));
router.post('/workbench/drafts/:draftId/decision', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { draftId } = validateRequest(ideaWorkbenchDraftIdSchema, req.params);
  const draft = await decideDraft(draftId, validateRequest(ideaWorkbenchDecisionSchema, req.body));
  await signalIdeaDraftReview();
  res.json(draft);
}));

export default router;
