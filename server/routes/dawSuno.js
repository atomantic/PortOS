/** DAW-to-Suno routes: record a bounced ingredient, list linked Suno songs and send a private Suno request. */
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { dawSessionId } from '../lib/daw/dawValidation.js';
import { dawIngredientPrepareSchema, dawSunoSubmitSchema } from '../lib/daw/dawSunoValidation.js';
import { dawSunoSources, prepareDawIngredient, submitDawSuno } from '../services/dawSessions/suno.js';

const router = Router();

router.post('/sessions/:id/ingredients/prepare', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(dawIngredientPrepareSchema, req.body ?? {});
  res.status(201).json(await prepareDawIngredient(validateRequest(dawSessionId, req.params.id), input));
}));

router.get('/sessions/:id/suno/sources', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await dawSunoSources(validateRequest(dawSessionId, req.params.id)));
}));

router.post('/sessions/:id/suno/submit', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(dawSunoSubmitSchema, req.body ?? {});
  res.status(202).json(await submitDawSuno(validateRequest(dawSessionId, req.params.id), input));
}));

export default router;
