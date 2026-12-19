/** Start frame-exact renders from trusted Code Animation presets. */
import { Router } from '../lib/http/index.js';
import { asciiImageLoopSchema } from '../lib/codeAnimation/codeAnimationValidation.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';

const router = Router();

router.post('/ascii-image-loop', asyncHandler(async (req, res) => {
  const input = validateRequest(asciiImageLoopSchema, req.body);
  const { startAsciiImageLoop } = await import('../services/codeAnimation/asciiImageLoop.js');
  res.status(202).json(await startAsciiImageLoop(input));
}));

export default router;
