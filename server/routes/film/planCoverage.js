/**
 * Plan coverage (#25122): the shared, read-only preview and check API Film and Music Video use to suggest and validate camera cuts.
 *
 * Preview and check are pure functions of the request body: they read no project, write nothing, queue no
 * job and call no provider, so a preview can never spend credits or change the screenplay, authored
 * cuts, approved media or pending work. Applying a plan happens in each editor through its own actions.
 * Transcribe and contact-sheet measure one gallery take on the director's click, with the local Whisper
 * server and ffmpeg only; they too leave every project untouched.
 */
import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { emptyQuerySchema } from '../../lib/queryValidation.js';
import { coverageContactSheetSchema, coveragePlanCheckSchema, coveragePlanInputSchema, coverageTranscribeSchema } from '../../lib/video/coveragePlanValidation.js';
import { planCoverage } from '../../lib/video/coveragePlan.js';
import { checkCoveragePlan } from '../../lib/video/coveragePlanCheck.js';
import { coverageContactSheet, transcribeCoverageTake } from '../../services/videoInspection/coverageMedia.js';

const router = Router();

router.post('/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(coveragePlanInputSchema, req.body);
  const plan = planCoverage(input);
  res.json({ plan, check: checkCoveragePlan(input, plan) });
}));

router.post('/check', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { input, plan } = validateRequest(coveragePlanCheckSchema, req.body);
  res.json(checkCoveragePlan(input, plan));
}));

router.post('/transcribe', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await transcribeCoverageTake(validateRequest(coverageTranscribeSchema, req.body)));
}));

router.post('/contact-sheet', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await coverageContactSheet(validateRequest(coverageContactSheetSchema, req.body)));
}));

export default router;
