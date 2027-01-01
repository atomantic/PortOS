/**
 * Native Blender checks (#28156): PortOS imports a staged GLB or FBX in its own sandboxed Blender worker and returns measurements and renders.
 *
 *   POST /api/blender-checks                    {"source", "views"?, "expressions"?, "size"?} → 202, the queued check
 *   GET  /api/blender-checks/:id                progress, or the finished result
 *   GET  /api/blender-checks/:id/files/:file    one PNG the result lists
 *   POST /api/blender-checks/:id/cancel
 *
 * A request names a staged file and fixed operations. It cannot carry a path, a
 * script, a command or a Blender setting. Every route, reads included, needs
 * operator authority, which a PortOS-launched agent's session has.
 */
import { Router } from '../lib/http/index.js';
import { blenderCheckIdSchema, blenderCheckSchema } from '../lib/blenderCheckValidation.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';

const router = Router();
const checks = () => import('../services/blenderChecks/checks.js');
const idOf = (req) => validateRequest(blenderCheckIdSchema, req.params.id);

router.post('/', asyncHandler(async (req, res) => {
  const input = validateRequest(blenderCheckSchema, req.body ?? {});
  const { startBlenderCheck } = await checks();
  res.status(202).json(await startBlenderCheck(input));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const id = idOf(req);
  const { getBlenderCheck } = await checks();
  res.json(await getBlenderCheck(id));
}));

router.get('/:id/files/:file', asyncHandler(async (req, res) => {
  const id = idOf(req);
  const { resolveBlenderCheckPreview } = await checks();
  const path = await resolveBlenderCheckPreview(id, req.params.file);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-cache');
  res.type('image/png');
  res.sendFile(path, { dotfiles: 'deny' });
}));

router.post('/:id/cancel', asyncHandler(async (req, res) => {
  const id = idOf(req);
  const { cancelBlenderCheck } = await checks();
  res.json(assertCancelResult(await cancelBlenderCheck(id), { notFoundMessage: 'Blender check not found' }));
}));

export default router;
