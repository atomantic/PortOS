/** Standalone films in Code Animation Production. */
import { Router } from '../lib/http/index.js';
import { unlink } from 'node:fs/promises';
import { bundleSpaceError, bundleUpload, isStoredZip64 } from '../lib/projectBundles/bundleUpload.js';
import { ServerError } from '../lib/errorHandler.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { createFilmSchema, patchFilmSchema, filmAudioSchema, promoteFilmSchema, createShowcaseFilmSchema, trustImportedFilmSchema } from '../lib/codeAnimation/films.js';
import { createFilmRoutes } from './filmRenderEngine.js';
import { attachFilmAudio, codeAnimationFilmOwner, createFilmProject, patchFilmProject, getFilmState, trustImportedFilmSource, listFilmVideoHistory } from '../services/codeAnimation/films.js';

const router = Router();
// Native bundles restore source inertly; no rendering or provider work starts.
router.post('/import-bundle', bundleUpload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('Upload a Production Film bundle', { status: 400, code: 'VALIDATION_ERROR' });
  const abort = new AbortController();
  const onClose = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', onClose);
  try {
    if (!await isStoredZip64(req.file.path)) throw new ServerError('Unsupported Film bundle format', { status: 400, code: 'PRODUCTION_FILM_BUNDLE_INVALID' });
    const { importProductionFilmBundle } = await import('../services/codeAnimation/filmBundle.js');
    res.status(201).json(await importProductionFilmBundle(req.file.path, { signal: abort.signal }));
  } catch (error) { throw bundleSpaceError(error); }
  finally { res.off('close', onClose); await unlink(req.file.path).catch(() => {}); }
}));
router.get('/:id/bundle-stream', asyncHandler(async (req, res) => {
  const abort = new AbortController();
  const onClose = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', onClose);
  try { await (await import('../services/codeAnimation/filmBundle.js')).streamProductionFilmBundle(req.params.id, res, { signal: abort.signal }); }
  catch (error) { throw bundleSpaceError(error); }
  finally { res.off('close', onClose); }
}));
// Declared before '/:id' routes: starts no job; the client opens the film it returns.
router.post('/showcase', asyncHandler(async (req, res) => {
  const { modelId, title } = validateRequest(createShowcaseFilmSchema, req.body ?? {});
  const { createShowcaseFilm } = await import('../services/codeAnimation/showcase.js');
  res.status(201).json(await createShowcaseFilm(modelId, { title }));
}));
router.post('/', asyncHandler(async (req, res) => {
  res.status(201).json(await createFilmProject(validateRequest(createFilmSchema, req.body ?? {})));
}));
router.patch('/:id', asyncHandler(async (req, res) => {
  res.json(await patchFilmProject(req.params.id, validateRequest(patchFilmSchema, req.body ?? {})));
}));
router.get('/:id/video-history', asyncHandler(async (req, res) => {
  res.json(await listFilmVideoHistory(req.params.id));
}));
router.post('/:id/trust-imported-source', asyncHandler(async (req, res) => {
  validateRequest(trustImportedFilmSchema, req.body ?? {});
  res.json(await trustImportedFilmSource(req.params.id));
}));
router.post('/:id/audio', asyncHandler(async (req, res) => {
  res.json(await attachFilmAudio(req.params.id, validateRequest(filmAudioSchema, req.body ?? {})));
}));
router.post('/:id/promote', asyncHandler(async (req, res) => {
  const { promoteFilm } = await import('../services/codeAnimation/promoteFilm.js');
  res.status(201).json(await promoteFilm(req.params.id, validateRequest(promoteFilmSchema, req.body ?? {})));
}));
// Saves one shot's current final to Media History → its history row. The same render saved again answers the same row.
router.post('/:id/shots/:shotId/publish', asyncHandler(async (req, res) => {
  const { publishFilmShot } = await import('../services/codeAnimation/publishShot.js');
  res.json(await publishFilmShot(await codeAnimationFilmOwner(req.params.id), req.params.shotId));
}));
const filmRouter = createFilmRoutes({
  resolveOwner: codeAnimationFilmOwner,
  readState: getFilmState,
  async startCut(owner, input) {
    const { startFilmCut } = await import('../services/codeAnimation/filmCut.js');
    return startFilmCut(owner, input);
  },
});
router.use(filmRouter);
export default router;
