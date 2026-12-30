/**
 * Routes that ask for, list, accept and dismiss the AI edit proposals of a Video Timeline project.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { abortSignalFromResponse } from '../lib/requestAbort.js';
import { validateRequest } from '../lib/validateRequest.js';
import { acceptProposalBodySchema, proposalBodySchema, proposalPromptBodySchema } from '../lib/video/timelineProposalValidation.js';

const router = Router();
const service = () => import('../services/videoTimeline/proposals.js');

router.get('/projects/:id/proposals', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await (await service()).listTimelineProposals(req.params.id));
}));

router.post('/projects/:id/proposals/prompt', asyncHandler(async (req, res) => {
  const input = validateRequest(proposalPromptBodySchema, req.body);
  res.json(await (await service()).previewTimelineProposal(req.params.id, input));
}));

router.post('/projects/:id/proposals', asyncHandler(async (req, res) => {
  const input = validateRequest(proposalBodySchema, req.body);
  const signal = abortSignalFromResponse(res);
  res.status(201).json(await (await service()).proposeTimelineEdits(req.params.id, input, { signal }));
}));

router.post('/projects/:id/proposals/:proposalId/accept', asyncHandler(async (req, res) => {
  const { expectedUpdatedAt } = validateRequest(acceptProposalBodySchema, req.body);
  res.json(await (await service()).acceptTimelineProposal(req.params.id, req.params.proposalId, expectedUpdatedAt));
}));

router.delete('/projects/:id/proposals/:proposalId', asyncHandler(async (req, res) => {
  res.json(await (await service()).dismissTimelineProposal(req.params.id, req.params.proposalId));
}));

export default router;
