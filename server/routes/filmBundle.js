/** Portable Writers Room Film bundles. */
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { validateRequest } from '../lib/validateRequest.js';

const router = Router();
router.get('/works/:id/film-bundle', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { exportFilmBundle } = await import('../services/writersRoom/filmBundleExport.js');
  const zip = await exportFilmBundle(req.params.id);
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', 'attachment; filename="portos-film.zip"');
  res.send(zip);
}));
export default router;
