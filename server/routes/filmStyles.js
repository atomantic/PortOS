import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { filmStyleParamsSchema } from '../lib/film/filmStyleGrammarValidation.js';
import { lookDevelopmentPreviewSchema } from '../lib/film/look/lookDevelopmentValidation.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import {
  FILM_STYLE_GRAMMARS, getFilmStyleGrammar, summarizeFilmStyleGrammar,
} from '../lib/film/filmStyleGrammars.js';

// Read-only film style grammar catalog (#10252). The list is the picker
// projection; `/:id` returns the full record; `/:id/prompt` previews the
// rendered prompt section an authoring stage would receive.
const router = Router();

router.get('/', asyncHandler(async (req, res) => {
  res.json(FILM_STYLE_GRAMMARS.map(summarizeFilmStyleGrammar));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(filmStyleParamsSchema, req.params);
  const grammar = getFilmStyleGrammar(id);
  if (!grammar) throw new ServerError('Film style grammar not found', { status: 404, code: 'NOT_FOUND' });
  res.json(grammar);
}));

// Look development (#25119): a stateless reference-to-shot lighting and color plan. It reads frames and
// may run the chosen vision model, but saves nothing and queues no render; editors adopt checked fields
// through their own versioned saves.
router.post('/look-development/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const body = validateRequest(lookDevelopmentPreviewSchema, req.body ?? {});
  const { previewLookDevelopment } = await import('../services/filmLook/lookDevelopment.js');
  res.json(await previewLookDevelopment(body));
}));

export default router;
