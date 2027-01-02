import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { emptyQuerySchema } from '../../lib/queryValidation.js';
import { validateRequest } from '../../lib/validateRequest.js';
import {
  applyFindingsWithAgentSchema, decideFindingSchema, directorReviewParamsSchema, directorReviewIdSchema, findingIdSchema, directorReviewReportSchemas,
  sessionReviewSchemas, startDirectorReviewSchema,
} from '../../lib/projectReview/projectReviewValidation.js';
import {
  applyFindingsWithAgent, cancelDirectorReview, decideFinding, fileSuggestions, listDirectorReviews, startDirectorReview, submitDirectorReviewReport,
} from '../../services/projectReview/projectReviewService.js';

// Director reviews of a Film (`film`, a Writers Room work id) or Music Video
// (`music-video`, a project id). Writes need host control like every /api write;
// the agent's report arrives with its PORTOS_API_TOKEN.
const router = Router();

const target = (params) => validateRequest(directorReviewParamsSchema, { kind: params.kind, targetId: params.targetId });
const reviewId = (params) => validateRequest(directorReviewIdSchema, params.reviewId);

router.get('/:kind/:targetId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { kind, targetId } = target(req.params);
  res.set('Cache-Control', 'no-store').json(await listDirectorReviews(kind, targetId));
}));

router.post('/:kind/:targetId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { kind, targetId } = target(req.params);
  const input = validateRequest(startDirectorReviewSchema, req.body ?? {});
  res.status(202).json({ review: await startDirectorReview(kind, targetId, input) });
}));

// Findings from a session the director is already in. Starts no agent.
router.post('/:kind/:targetId/suggestions', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { kind, targetId } = target(req.params);
  const report = validateRequest(sessionReviewSchemas[kind], req.body ?? {});
  res.status(201).json({ review: await fileSuggestions(kind, targetId, report) });
}));

router.post('/:kind/:targetId/:reviewId/report', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { kind, targetId } = target(req.params);
  const report = validateRequest(directorReviewReportSchemas[kind], req.body ?? {});
  res.json({ review: await submitDirectorReviewReport(kind, targetId, reviewId(req.params), report) });
}));

router.post('/:kind/:targetId/:reviewId/apply', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { kind, targetId } = target(req.params);
  const input = validateRequest(applyFindingsWithAgentSchema, req.body ?? {});
  res.status(202).json({ review: await applyFindingsWithAgent(kind, targetId, reviewId(req.params), input) });
}));

router.post('/:kind/:targetId/:reviewId/findings/:findingId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { kind, targetId } = target(req.params);
  const { decision } = validateRequest(decideFindingSchema, req.body ?? {});
  const findingId = validateRequest(findingIdSchema, req.params.findingId);
  res.json(await decideFinding(kind, targetId, reviewId(req.params), findingId, decision));
}));

router.post('/:kind/:targetId/:reviewId/cancel', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { kind, targetId } = target(req.params);
  res.json(await cancelDirectorReview(kind, targetId, reviewId(req.params)));
}));

export default router;
