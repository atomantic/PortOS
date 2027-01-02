/** Music Video keeps its finishing and Board projections around the shared routes. */
import { createFilmRoutes } from './filmRenderEngine.js';
import { Router } from '../lib/http/index.js';
import { musicVideoFilmOwner } from '../services/musicVideo/blender/owner.js';
import { trustImportedFilmSchema } from '../lib/codeAnimation/films.js';
import { validateRequest } from '../lib/validateRequest.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';

const sharedRoutes = createFilmRoutes({
  async resolveOwner(id) {
    const owner = musicVideoFilmOwner(id);
    await owner.readRecord();
    return owner;
  },
  async readState(owner) {
    const { getBlenderState } = await import('../services/musicVideo/blender/state.js');
    return getBlenderState(owner.id);
  },
  async startCut(owner, input) {
    const { startBlenderCut } = await import('../services/musicVideo/blender/cuts.js');
    return startBlenderCut(owner.id, input);
  },
});

const router = Router();
router.use('/', sharedRoutes);

// Explicitly trusts only this installation's copied Blender workspace; starts no job.
router.post('/:id/blender/trust-imported-source', asyncHandler(async (req, res) => {
  validateRequest(trustImportedFilmSchema, req.body ?? {});
  const owner = musicVideoFilmOwner(req.params.id);
  await owner.writeRecord(record => {
    if (record.importedCodeInert !== true) throw new ServerError('This project has no inert imported Blender source to trust', { status: 409, code: 'FILM_SOURCE_NOT_INERT' });
    return { importedCodeInert: false };
  });
  const { announceBlenderState } = await import('../services/film/record.js');
  const { getBlenderState } = await import('../services/musicVideo/blender/state.js');
  announceBlenderState(owner);
  res.json(await getBlenderState(owner.id));
}));

export default router;
