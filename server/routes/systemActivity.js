import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { getGpuTelemetry, getSystemActivity } from '../services/activeProcessing.js';

const router = Router();

// Bounded activity snapshot: agents, media, 3D, LLM runs, mind, app operations,
// backup, and update state. No GPU shell-out. Clients read it once on subscribe
// and again when `system:activity` invalidates, including after a reconnect.
// Update ownership (supervisor PIDs and the credentialed runner `/agents` probe)
// is reserved for callers with host control.
router.get('/activity', asyncHandler(async (req, res) => {
  res.json(await getSystemActivity({
    includeOllama: true,
    includeUpdateOwnership: requestHasHostControl(req),
  }));
}));

// Hardware and GPU telemetry. No event source — the live-activity inspector polls this
// only while it is visible. Do not call it from the global shell.
router.get('/gpu-telemetry', asyncHandler(async (_req, res) => {
  res.json(await getGpuTelemetry());
}));

export default router;
