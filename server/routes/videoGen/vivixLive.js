/** Vivix live avatar studio: player setup, session start/close, voices, performance audio and recording saves. */

import { readFile } from 'node:fs/promises';
import { Router } from '../../lib/http/index.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { uploadFields } from '../../lib/multipart.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { vivixLiveRecordingSchema, vivixLiveSessionIdSchema, vivixLiveStartSchema } from '../../lib/video/vivixLiveValidation.js';
import { isOptionalNpmRuntimeReady, loadOptionalNpmRuntime } from '../../services/optionalRuntimes/npmRuntime.js';
import { cleanupMultipartTemp } from '../../services/videoGen/prepareParams.js';
import {
  closeVivixLiveSession, listVivixVoices, saveVivixLiveRecording, startVivixLiveSession, uploadVivixLiveAudio,
} from '../../services/videoGen/vivixLive.js';

const router = Router();
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_RECORDING_BYTES = 2 * 1024 * 1024 * 1024;

// Explicit setup: the studio calls this before its first session, so the player
// download happens on a user action and never from the GET below.
router.post('/player', asyncHandler(async (_req, res) => {
  await loadOptionalNpmRuntime('vivix-live');
  res.json({ ready: true });
}));

router.get('/player.js', asyncHandler(async (_req, res) => {
  if (!await isOptionalNpmRuntimeReady('vivix-live')) {
    throw new ServerError('The live avatar player is not set up yet', { status: 409, code: 'VIVIX_LIVE_PLAYER_MISSING' });
  }
  const { playerScript } = await loadOptionalNpmRuntime('vivix-live');
  res.set('Cache-Control', 'no-cache');
  res.type('application/javascript').send(await readFile(playerScript));
}));

router.get('/voices', asyncHandler(async (_req, res) => {
  res.json({ voices: await listVivixVoices() });
}));

router.post('/sessions', asyncHandler(async (req, res) => {
  res.json(await startVivixLiveSession(validateRequest(vivixLiveStartSchema, req.body ?? {})));
}));

router.post('/sessions/:id/close', asyncHandler(async (req, res) => {
  res.json(await closeVivixLiveSession(validateRequest(vivixLiveSessionIdSchema, req.params.id)));
}));

router.post('/audio', uploadFields(['file'], { limits: { fileSize: MAX_AUDIO_BYTES } }), asyncHandler(async (req, res) => {
  try {
    const file = req.files?.file;
    if (!file) throw new ServerError('Attach an audio file', { status: 400, code: 'VALIDATION_ERROR' });
    res.json(await uploadVivixLiveAudio(await readFile(file.path)));
  } finally {
    await cleanupMultipartTemp(req.files);
  }
}));

router.post('/recordings', uploadFields(['file'], { limits: { fileSize: MAX_RECORDING_BYTES } }), asyncHandler(async (req, res) => {
  try {
    const file = req.files?.file;
    if (!file) throw new ServerError('Attach the recording', { status: 400, code: 'VALIDATION_ERROR' });
    const fields = validateRequest(vivixLiveRecordingSchema, req.body ?? {});
    res.json(await saveVivixLiveRecording(file.path, fields));
  } finally {
    await cleanupMultipartTemp(req.files);
  }
}));

export default router;
