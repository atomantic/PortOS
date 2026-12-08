/**
 * Music Designer Walzer permissive sample cache routes (#22108).
 *
 *   GET  /api/music/walzer/status       → cache readiness (read-only; never downloads)
 *   POST /api/music/walzer/setup        → SSE: download pinned permissive samples into local cache
 *   GET  /api/music/walzer/audio/:file  → serve a manifest-validated cached FLAC sample
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { openSseStream } from '../lib/sseDownload.js';
import {
  getWalzerStatus,
  resolveWalzerSamplePath,
  setupWalzerSamples,
} from '../services/walzerSamples.js';

const router = Router();

router.get('/status', asyncHandler(async (_req, res) => {
  res.json(await getWalzerStatus());
}));

router.post('/setup', asyncHandler(async (_req, res) => {
  const { send, safeEnd } = openSseStream(res);
  send({ type: 'log', message: 'Preparing Walzer permissive sound cache' });
  const result = await setupWalzerSamples({ onLine: (message) => send({ type: 'log', message }) })
    .catch((err) => ({ outcome: 'error', error: err.message, status: null }));
  send(result.outcome === 'ready'
    ? { type: 'complete', status: result.status, downloaded: result.downloaded }
    : { type: 'error', outcome: result.outcome, message: result.error || result.status?.message || 'Walzer setup failed', status: result.status });
  safeEnd();
}));

router.get('/audio/:file', asyncHandler(async (req, res) => {
  const filePath = await resolveWalzerSamplePath(req.params.file);
  if (!filePath) {
    throw new ServerError('Walzer sound sample is not installed in the local cache', {
      status: 404,
      code: 'WALZER_SAMPLE_NOT_FOUND',
    });
  }
  res.type('audio/flac');
  res.sendFile(filePath, {
    dotfiles: 'deny',
    headers: { 'Cache-Control': 'private, max-age=31536000, immutable' },
  });
}));

export default router;
