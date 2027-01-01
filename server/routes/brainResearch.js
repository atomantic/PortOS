/** Web research routes: ask a question, follow and cancel its run, and read the saved reports. */
import { Router } from '../lib/http/index.js';
import { researchListQuerySchema, researchPreviewSchema, researchReportIdSchema, researchStartSchema } from '../lib/brain/researchValidation.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { validateRequest } from '../lib/validateRequest.js';
import { buildResearchPrompt } from '../services/research/prompt.js';
import { assertResearchEnabled, cancelResearch, startResearch } from '../services/research/runs.js';
import { deleteReport, listReports, readReport } from '../services/research/store.js';

const router = Router();

router.use(asyncHandler(async (_req, _res, next) => {
  await assertResearchEnabled();
  next();
}));

const reportId = (req) => {
  validateRequest(emptyQuerySchema, req.query);
  return validateRequest(researchReportIdSchema, req.params).reportId;
};

router.get('/', asyncHandler(async (req, res) => {
  res.json(await listReports(validateRequest(researchListQuerySchema, req.query)));
}));

// The exact prompt a run with this question and depth sends. No provider is called.
router.post('/preview', asyncHandler(async (req, res) => {
  res.json(buildResearchPrompt(validateRequest(researchPreviewSchema, req.body)));
}));

router.post('/', asyncHandler(async (req, res) => {
  const input = validateRequest(researchStartSchema, req.body);
  res.status(202).json(await startResearch(input, { hasHostControl: requestHasHostControl(req) }));
}));

router.get('/:reportId', asyncHandler(async (req, res) => {
  res.json(await readReport(reportId(req)));
}));

router.post('/:reportId/cancel', asyncHandler(async (req, res) => {
  const id = reportId(req);
  res.status(202).json(assertCancelResult(await cancelResearch(id), { notFoundMessage: 'This question is not being researched.' }));
}));

router.delete('/:reportId', asyncHandler(async (req, res) => {
  res.json(await deleteReport(reportId(req)));
}));

export default router;
