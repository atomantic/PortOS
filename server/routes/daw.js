/** Serve local DAW session edits, library imports and queued audio exports. */
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { LOCAL_MUSIC_SCHEMA_VERSIONS } from '../lib/schemaVersions/music.js';
import { dawIngredientPrepareSchema, dawSunoSubmitSchema } from '../lib/daw/dawSunoValidation.js';
import { trustImportedFilmSchema } from '../lib/codeAnimation/films.js';
import { dawBounceSchema, dawCreateSchema, dawEditsSchema, dawImportSchema, dawOpenTrackSchema, dawPatchSchema, dawSessionId } from '../lib/daw/dawValidation.js';
import { applyDawEdits, createDawSession, deleteDawSession, getDawSession, listDawSessions, patchDawSession, trustImportedDawSource } from '../services/dawSessions/index.js';
import { stripSessionMeta } from '../services/dawSessions/logic.js';
import { buildTrackLanes, importDawTrack } from '../services/dawSessions/importTrack.js';
import { dawSunoSources, prepareDawIngredient, submitDawSuno } from '../services/dawSessions/suno.js';
import { compileMissingSynthScores, resolveDawBounceLanes } from '../services/dawSessions/synthScores.js';
import { attachSseClient, cancelJob, enqueueJob, getJob } from '../services/mediaJobQueue/index.js';
import { readFile, unlink } from 'node:fs/promises';
import { bundleSpaceError, bundleUpload, isStoredZip64 } from '../lib/projectBundles/bundleUpload.js';
import { isFileBackend } from '../lib/pgFileFacade.js';
import { DAW_BUNDLE_MAX_BYTES } from '../lib/daw/dawLimits.js';

const router = Router();

router.post('/sessions/import-bundle', bundleUpload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('Upload a DAW bundle', { status: 400, code: 'VALIDATION_ERROR' });
  try {
    validateRequest(emptyQuerySchema, req.query);
    const { importDawBundle, importDawBundlePlan } = await import('../services/dawSessions/bundle.js');
    if (await isStoredZip64(req.file.path)) {
      if (isFileBackend()) throw new ServerError('Large DAW imports require PostgreSQL', { status: 422, code: 'DAW_BUNDLE_UNSUPPORTED' });
      const { withStagedDawBundleZip64 } = await import('../services/dawSessions/bundleZip64.js');
      const abort = new AbortController();
      const onClose = () => { if (!res.writableFinished) abort.abort(); };
      res.once('close', onClose);
      try {
        res.status(201).json(await withStagedDawBundleZip64(req.file.path, (plan, archiveHash) => importDawBundlePlan(plan, archiveHash), { signal: abort.signal }));
      } finally { res.off('close', onClose); }
    } else {
      if (req.file.size > DAW_BUNDLE_MAX_BYTES) throw new ServerError('Unsupported or oversized DAW ZIP', { status: 413, code: 'DAW_BUNDLE_INVALID' });
      res.status(201).json(await importDawBundle(await readFile(req.file.path)));
    }
  } catch (error) { throw bundleSpaceError(error); }
  finally { await unlink(req.file.path).catch(() => {}); }
}));

router.get('/sessions/:id/bundle', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { exportDawBundle } = await import('../services/dawSessions/bundle.js');
  const zip = await exportDawBundle(validateRequest(dawSessionId, req.params.id));
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', 'attachment; filename="portos-daw.zip"');
  res.send(zip);
}));

router.get('/sessions/:id/bundle-stream', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { streamDawBundle } = await import('../services/dawSessions/bundle.js');
  const abort = new AbortController();
  const onClose = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', onClose);
  try { await streamDawBundle(validateRequest(dawSessionId, req.params.id), res, { signal: abort.signal }); }
  catch (error) { throw bundleSpaceError(error); }
  finally { res.off('close', onClose); }
}));

router.get('/sessions', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await listDawSessions());
}));

router.post('/sessions', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { source, ...input } = validateRequest(dawCreateSchema, req.body);
  const initialAudio = source ?? (input.trackId ? { trackId: input.trackId } : null);
  if (initialAudio) input.lanes = [...input.lanes, ...await buildTrackLanes(initialAudio)];
  res.status(201).json(await createDawSession(input));
}));

router.get('/projects', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listDawProjects } = await import('../services/dawSessions/trackProject.js');
  res.json(await listDawProjects());
}));

router.post('/projects/open-track', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { trackId, renderId } = validateRequest(dawOpenTrackSchema, req.body);
  const { openTrackProject } = await import('../services/dawSessions/trackProject.js');
  res.json(await openTrackProject(trackId, { renderId }));
}));

router.get('/sessions/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await getDawSession(validateRequest(dawSessionId, req.params.id)));
}));

router.patch('/sessions/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { expectedRevision, client, ...patch } = validateRequest(dawPatchSchema, req.body);
  res.json(await patchDawSession(validateRequest(dawSessionId, req.params.id), patch, {
    expectedRevision, editClient: client, editOp: 'patch',
  }));
}));

router.post('/sessions/:id/edits', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const body = validateRequest(dawEditsSchema, req.body);
  res.json(await applyDawEdits(validateRequest(dawSessionId, req.params.id), body));
}));

router.post('/sessions/:id/trust-imported-source', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(trustImportedFilmSchema, req.body ?? {});
  res.json(await trustImportedDawSource(validateRequest(dawSessionId, req.params.id)));
}));

router.delete('/sessions/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await deleteDawSession(validateRequest(dawSessionId, req.params.id)));
}));

router.post('/sessions/:id/import-track', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(dawImportSchema, req.body);
  res.json(await importDawTrack(validateRequest(dawSessionId, req.params.id), input));
}));

router.post('/sessions/:id/bounce', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const requested = validateRequest(dawBounceSchema, req.body ?? {});
  const sessionId = validateRequest(dawSessionId, req.params.id);
  const { bounces: _bounces, ...arrangement } = stripSessionMeta(await getDawSession(sessionId));
  if ((_bounces?.length ?? 0) >= 512) throw new ServerError('This session has reached its bounce history limit', { status: 409, code: 'DAW_BOUNCE_HISTORY_FULL' });
  if (requested.laneIds?.some((id) => !arrangement.lanes.some((lane) => lane.id === id))) {
    throw new ServerError('Requested lane is missing from the session', { status: 400, code: 'VALIDATION_ERROR' });
  }
  // Compile or refuse a missing or unusable Synth score now rather than from the queue.
  const bounceOptions = await compileMissingSynthScores(arrangement, requested);
  resolveDawBounceLanes(arrangement, bounceOptions);
  const { jobId } = await enqueueJob({
    kind: 'daw-bounce', params: { arrangementVersion: LOCAL_MUSIC_SCHEMA_VERSIONS.dawSessions, arrangement, bounceOptions, sessionId },
  });
  res.status(202).json({ jobId });
}));

const bounceNotFound = () => new ServerError('DAW bounce not found', { status: 404, code: 'NOT_FOUND' });
const requireBounceJob = (id) => {
  if (getJob(id)?.kind !== 'daw-bounce') throw bounceNotFound();
};

router.get('/bounces/:jobId/events', (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { jobId } = req.params;
  if (!attachSseClient(jobId, res, { kind: 'daw-bounce' })) throw bounceNotFound();
});

router.post('/bounces/:jobId/cancel', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(emptyQuerySchema, req.body ?? {});
  const { jobId } = req.params;
  requireBounceJob(jobId);
  const result = await cancelJob(jobId);
  if (!result.ok) throw new ServerError(result.error, { status: result.code === 'NOT_FOUND' ? 404 : 409, code: result.code });
  res.json(result);
}));

// DAW-to-Suno: record a bounced ingredient, list linked Suno songs and send a private Suno request.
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
