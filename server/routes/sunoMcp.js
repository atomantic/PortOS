/** Operator-only Suno MCP for songwriting; there is no audio export or import API. */
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { isLoopbackHostname, parseBrowserOrigin, requestOriginFrom } from '../lib/beeperOAuthOrigin.js';
import { sunoStartSchema, sunoCallbackSchema, sunoLibrarySchema, sunoSongSchema, sunoGenerateSchema } from '../lib/sunoMcpValidation.js';
import { validateRequest } from '../lib/validateRequest.js';

const router = Router();

function checkOrigin(req, origin) {
  const parsed = parseBrowserOrigin(origin);
  const observed = req.headers.origin || requestOriginFrom(req);
  if (!parsed || observed !== parsed.origin || (parsed.protocol !== 'https:' && !isLoopbackHostname(parsed.hostname))) {
    throw new ServerError('Use PortOS over HTTPS or from its own computer to connect Suno.', { status: 400, code: 'SUNO_MCP_ORIGIN' });
  }
}
router.get('/status', asyncHandler(async (_req, res) => {
  const { sunoStatus } = await import('../services/sunoMcp/auth.js');
  res.json(await sunoStatus());
}));
router.post('/connect', asyncHandler(async (req, res) => {
  const { origin } = validateRequest(sunoStartSchema, req.body);
  checkOrigin(req, origin);
  const { startSunoAuth } = await import('../services/sunoMcp/auth.js');
  res.json(await startSunoAuth(origin));
}));
router.post('/callback', asyncHandler(async (req, res) => {
  const input = validateRequest(sunoCallbackSchema, req.body);
  checkOrigin(req, input.origin);
  const { completeSunoAuth } = await import('../services/sunoMcp/auth.js');
  res.json(await completeSunoAuth(input));
}));
router.post('/disconnect', asyncHandler(async (_req, res) => {
  const { disconnectSunoAuth } = await import('../services/sunoMcp/auth.js');
  res.json(await disconnectSunoAuth());
}));
router.post('/capabilities', asyncHandler(async (_req, res) => {
  const { inspectSunoTools } = await import('../services/sunoMcp/music.js');
  res.json(await inspectSunoTools());
}));
router.post('/library', asyncHandler(async (req, res) => {
  const input = validateRequest(sunoLibrarySchema, req.body);
  const { listSunoSongs } = await import('../services/sunoMcp/music.js');
  res.json(await listSunoSongs(input));
}));
router.post('/song', asyncHandler(async (req, res) => {
  const input = validateRequest(sunoSongSchema, req.body);
  const { getSunoSong } = await import('../services/sunoMcp/music.js');
  res.json(await getSunoSong(input));
}));
router.post('/generate', asyncHandler(async (req, res) => {
  const input = validateRequest(sunoGenerateSchema, req.body);
  const { submitSunoSong } = await import('../services/sunoMcp/music.js');
  res.status(202).json(await submitSunoSong(input));
}));
export default router;
