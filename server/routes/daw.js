/** Serve local DAW session edits, library imports and queued audio exports. */
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { LOCAL_MUSIC_SCHEMA_VERSIONS } from '../lib/schemaVersions/music.js';
import { dawIngredientPrepareSchema, dawSunoSubmitSchema } from '../lib/daw/dawSunoValidation.js';
import { dawBounceSchema, dawCreateSchema, dawImportSchema, dawPatchSchema, dawSessionId, dawSynthRenderSchema } from '../lib/daw/dawValidation.js';
import { createDawSession, deleteDawSession, getDawSession, listDawSessions, patchDawSession } from '../services/dawSessions/index.js';
import { buildTrackLanes, importDawTrack } from '../services/dawSessions/importTrack.js';
import { renderDawSynthPreview } from '../services/dawSessions/synthPreview.js';
import { dawSunoSources, prepareDawIngredient, submitDawSuno } from '../services/dawSessions/suno.js';
import { attachSseClient, cancelJob, enqueueJob, getJob } from '../services/mediaJobQueue/index.js';

const router = Router();

router.get('/sessions', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await listDawSessions());
}));

router.post('/sessions', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(dawCreateSchema, req.body);
  if (input.trackId) input.lanes = [...input.lanes, ...await buildTrackLanes({ trackId: input.trackId })];
  res.status(201).json(await createDawSession(input));
}));

router.get('/sessions/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await getDawSession(validateRequest(dawSessionId, req.params.id)));
}));

router.patch('/sessions/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const patch = validateRequest(dawPatchSchema, req.body);
  res.json(await patchDawSession(validateRequest(dawSessionId, req.params.id), patch));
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
  const bounceOptions = validateRequest(dawBounceSchema, req.body ?? {});
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, deleted: _deleted, ...arrangement } =
    await getDawSession(validateRequest(dawSessionId, req.params.id));
  if (bounceOptions.laneIds?.some((id) => !arrangement.lanes.some((lane) => lane.id === id))) {
    throw new ServerError('Requested lane is missing from the session', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const { jobId } = await enqueueJob({
    kind: 'daw-bounce', params: { arrangementVersion: LOCAL_MUSIC_SCHEMA_VERSIONS.dawSessions, arrangement, bounceOptions },
  });
  res.status(202).json({ jobId });
}));

// A Synth lane's preview, rendered exactly as a bounce renders it, so what plays is what exports.
router.post('/synth-render', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { source } = validateRequest(dawSynthRenderSchema, req.body ?? {});
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const { wav, durationSeconds } = await renderDawSynthPreview(source, { signal: abort.signal });
  res.type('audio/wav').set({ 'Cache-Control': 'no-store', 'X-Duration-Seconds': String(durationSeconds) }).send(wav);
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
