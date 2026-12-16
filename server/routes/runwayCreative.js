/** Runway Creative is operator-only; these routes never use a Runway Dev key. */
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { isLoopbackHostname, parseBrowserOrigin, requestOriginFrom } from '../lib/oauthOrigin.js';
import {
  runwayCreativeStartSchema, runwayCreativeCallbackSchema, runwayCreativeGenerateSchema, runwayCreativeTaskSchema, runwayCreativeImportSchema,
} from '../lib/runwayCreativeValidation.js';

const router = Router();

function checkOrigin(req, origin) {
  const parsed = parseBrowserOrigin(origin);
  const observed = req.headers.origin || requestOriginFrom(req);
  if (!parsed || observed !== parsed.origin || (parsed.protocol !== 'https:' && !isLoopbackHostname(parsed.hostname))) {
    throw new ServerError('Use this PortOS instance over HTTPS or from its own computer to connect Runway.', { status: 400, code: 'RUNWAY_CREATIVE_ORIGIN' });
  }
}

router.get('/status', asyncHandler(async (_req, res) => {
  const { runwayCreativeStatus } = await import('../services/runwayCreative/auth.js');
  res.json(await runwayCreativeStatus());
}));

router.post('/connect', asyncHandler(async (req, res) => {
  const { origin } = validateRequest(runwayCreativeStartSchema, req.body);
  checkOrigin(req, origin);
  const { startRunwayCreativeAuth } = await import('../services/runwayCreative/auth.js');
  res.json(await startRunwayCreativeAuth(origin));
}));

router.post('/callback', asyncHandler(async (req, res) => {
  const input = validateRequest(runwayCreativeCallbackSchema, req.body);
  checkOrigin(req, input.origin);
  const { completeRunwayCreativeAuth } = await import('../services/runwayCreative/auth.js');
  res.json(await completeRunwayCreativeAuth(input));
}));

router.post('/disconnect', asyncHandler(async (_req, res) => {
  const { disconnectRunwayCreativeAuth } = await import('../services/runwayCreative/auth.js');
  res.json(await disconnectRunwayCreativeAuth());
}));

router.post('/models', asyncHandler(async (_req, res) => {
  const { inspectRunwayCreative } = await import('../services/runwayCreative/media.js');
  res.json(await inspectRunwayCreative());
}));

router.post('/generate', asyncHandler(async (req, res) => {
  const input = validateRequest(runwayCreativeGenerateSchema, req.body);
  const { submitRunwayCreative } = await import('../services/runwayCreative/media.js');
  res.status(202).json(await submitRunwayCreative(input));
}));

router.post('/task', asyncHandler(async (req, res) => {
  const input = validateRequest(runwayCreativeTaskSchema, req.body);
  const { getRunwayCreativeTask } = await import('../services/runwayCreative/media.js');
  res.json(await getRunwayCreativeTask(input));
}));

router.post('/import', asyncHandler(async (req, res) => {
  const input = validateRequest(runwayCreativeImportSchema, req.body);
  const { importRunwayCreativeTask } = await import('../services/runwayCreative/media.js');
  res.json(await importRunwayCreativeTask(input));
}));

export default router;
