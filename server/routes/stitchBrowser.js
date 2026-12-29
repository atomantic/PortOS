/** Operator-only configuration and execution for the local Stitch browser loop automation. */
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { stitchBrowserAppSchema, stitchBrowserConfigSchema, stitchBrowserRunSchema, stitchBrowserTargetSchema } from '../lib/stitchBrowserValidation.js';
import { discoverStitchBrowserApp, discoverStitchBrowserRoster, getStitchBrowserStatus, saveStitchBrowserLoop, runStitchBrowserLoop } from '../services/stitchBrowser/automation.js';

const router = Router();
router.get('/', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await getStitchBrowserStatus());
}));
router.post('/discover', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(stitchBrowserRunSchema.pick({}).strict(), req.body ?? {});
  res.json(await discoverStitchBrowserRoster());
}));
router.post('/apps/:appId/discover', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(stitchBrowserRunSchema.pick({}).strict(), req.body ?? {});
  res.json(await discoverStitchBrowserApp(validateRequest(stitchBrowserAppSchema, req.params)));
}));
router.put('/apps/:appId/loops/:loopId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await saveStitchBrowserLoop(validateRequest(stitchBrowserTargetSchema, req.params), validateRequest(stitchBrowserConfigSchema, req.body)));
}));
router.post('/apps/:appId/loops/:loopId/run', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.status(202).json(await runStitchBrowserLoop(validateRequest(stitchBrowserTargetSchema, req.params), validateRequest(stitchBrowserRunSchema, req.body ?? {})));
}));
export default router;
