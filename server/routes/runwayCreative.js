/** Runway Creative is operator-only; these routes never use a Runway Dev key. */
import { unlink } from 'node:fs/promises';
import { optionalUpload } from '../lib/multipart.js';
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { isLoopbackHostname, parseBrowserOrigin, requestOriginFrom } from '../lib/oauthOrigin.js';
import {
  runwayCreativeStartSchema, runwayCreativeCallbackSchema, runwayCreativeGenerateSchema, runwayCreativeTaskSchema, runwayCreativeImportSchema, runwayCreativePreviewSchema, runwayCreativeUploadGenerateSchema, RUNWAY_VIDEO_REFERENCE_MAX_BYTES,
} from '../lib/runwayCreativeValidation.js';

const router = Router();

async function withCredits(status) {
  const { runwayCreativeCreditUsage } = await import('../services/runwayCreative/credits.js');
  // An unreadable ledger hides the total; it never reads as a lost connection.
  const credits = await runwayCreativeCreditUsage().catch((err) => {
    console.error(`❌ Runway credit total unavailable: ${err.message}`);
    return null;
  });
  return { ...status, credits };
}

function checkOrigin(req, origin) {
  const parsed = parseBrowserOrigin(origin);
  const observed = req.headers.origin || requestOriginFrom(req);
  if (!parsed || observed !== parsed.origin || (parsed.protocol !== 'https:' && !isLoopbackHostname(parsed.hostname))) {
    throw new ServerError('Use this PortOS instance over HTTPS or from its own computer to connect Runway.', { status: 400, code: 'RUNWAY_CREATIVE_ORIGIN' });
  }
}

router.get('/status', asyncHandler(async (_req, res) => {
  const { runwayCreativeStatus } = await import('../services/runwayCreative/auth.js');
  res.json(await withCredits(await runwayCreativeStatus()));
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
  res.json(await withCredits(await completeRunwayCreativeAuth(input)));
}));

router.post('/disconnect', asyncHandler(async (_req, res) => {
  const { disconnectRunwayCreativeAuth } = await import('../services/runwayCreative/auth.js');
  res.json(await disconnectRunwayCreativeAuth());
}));

router.post('/models', asyncHandler(async (_req, res) => {
  const { inspectRunwayCreative } = await import('../services/runwayCreative/media.js');
  res.json(await inspectRunwayCreative());
}));

router.post('/generate', optionalUpload('video', { limits: { fileSize: RUNWAY_VIDEO_REFERENCE_MAX_BYTES, parts: 4 } }), asyncHandler(async (req, res) => {
  try {
    const multipart = req.headers['content-type']?.toLowerCase().startsWith('multipart/form-data');
    const input = multipart
      ? validateRequest(runwayCreativeUploadGenerateSchema, req.body)
      : validateRequest(runwayCreativeGenerateSchema, req.body);
    if (multipart && (!req.file?.size || !/\.mp4$/i.test(req.file.originalname))) {
      throw new ServerError('Choose an MP4 for the Runway soundtrack.', { status: 400, code: 'RUNWAY_CREATIVE_REFERENCE' });
    }
    const { submitRunwayCreative } = await import('../services/runwayCreative/media.js');
    res.status(202).json(await submitRunwayCreative(req.file ? { ...input, referenceFile: req.file } : input));
  } finally {
    if (req.file) await unlink(req.file.path).catch(() => {});
  }
}));

// Shows the exact prompt and settings a generation would send; makes no paid call and starts nothing.
router.post('/preview', asyncHandler(async (req, res) => {
  const input = validateRequest(runwayCreativePreviewSchema, req.body);
  const { previewRunwayCreative } = await import('../services/runwayCreative/media.js');
  res.json(await previewRunwayCreative(input));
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
