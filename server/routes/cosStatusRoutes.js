/**
 * CoS Status, Config, and Lifecycle Routes
 */

import { Router } from '../lib/http/index.js';
import { getConfig } from '../services/cos/cosState.js';
import { getStatus, pause, resume, start, stop, updateConfig } from '../services/cos/cos.js';
import { getAllDomainUsageToday } from '../services/domainUsage.js';
import { reinitialize as reinitializeEmbeddings } from '../services/memory/memoryEmbeddings.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { validateRequest } from '../lib/validateRequest.js';
import { cosPauseSchema, cosConfigSchema } from '../lib/cos/cosConfigValidation.js';

const router = Router();

// The Persistent Mind's instructions, notes and grants need an operator, as in GET /api/cos/mind/context (#26188).
// Matched by prefix, so a new Mind setting starts private.
const readableConfig = (req, config) => (requestHasHostControl(req) ? config
  : Object.fromEntries(Object.entries(config).filter(([key]) => !key.startsWith('persistentMind'))));

// GET /api/cos - Get CoS status
router.get('/', asyncHandler(async (req, res) => {
  const status = await getStatus();
  res.json({ ...status, config: readableConfig(req, status.config) });
}));

// POST /api/cos/start - Start CoS daemon
router.post('/start', asyncHandler(async (req, res) => {
  const result = await start();
  res.json(result);
}));

// POST /api/cos/stop - Stop CoS daemon
router.post('/stop', asyncHandler(async (req, res) => {
  const result = await stop();
  res.json(result);
}));

// POST /api/cos/pause - Pause CoS daemon (stays running but skips evaluations)
router.post('/pause', asyncHandler(async (req, res) => {
  const { reason } = validateRequest(cosPauseSchema, req.body);
  const result = await pause(reason);
  res.json(result);
}));

// POST /api/cos/resume - Resume CoS daemon from pause
router.post('/resume', asyncHandler(async (req, res) => {
  const result = await resume();
  res.json(result);
}));

// GET /api/cos/config - Get configuration
router.get('/config', asyncHandler(async (req, res) => {
  res.json(readableConfig(req, await getConfig()));
}));

// GET /api/cos/budget-usage - Today's per-domain autonomy usage (for the
// Domain Budgets panel). Reflects the rolling daily ledger that budgets gate on.
router.get('/budget-usage', asyncHandler(async (req, res) => {
  const usage = await getAllDomainUsageToday();
  res.json(usage);
}));

// PUT /api/cos/config - Update configuration
router.put('/config', asyncHandler(async (req, res) => {
  const validated = validateRequest(cosConfigSchema, req.body);
  const config = await updateConfig(validated);
  if (validated.embeddingProviderId !== undefined || validated.embeddingModel !== undefined) {
    reinitializeEmbeddings();
  }
  res.json(config);
}));

export default router;
