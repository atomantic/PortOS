/**
 * Track audio → MIDI transcription (MuScriptor), mounted inside routes/tracks.js.
 *
 *   POST /api/tracks/:id/transcribe-midi              → 202 { jobId, model }  (body { model?, renderId? })
 *   GET  /api/tracks/transcribe-midi/:jobId/events    → SSE progress; `complete` carries { filename, model, midiTranscription }
 *   POST /api/tracks/transcribe-midi/:jobId/cancel    → { ok }
 *   GET  /api/tracks/:id/midi                         → { midiTranscription | null, jobId | null }  (?renderId=)
 *
 * The `.mid` lands in the shared music library (served at /data/music/) and
 * its pointer lives on the take's audio intelligence row. Kickoff answers 503
 * MIDI_RUNTIME_MISSING when the MuScriptor venv is not installed.
 */
import { Router } from '../lib/http/index.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { trackRenderQuerySchema, trackTranscribeMidiSchema } from '../lib/trackValidation.js';

const router = Router();
// Deferred: the transcription service loads the Python runtime resolver, which
// the tracks route surface should not pay for (or require) at mount time.
const trackMidi = () => import('../services/trackAudioIntel/midi.js');
const transcription = () => import('../services/audioMidiTranscription.js');

router.post('/:id/transcribe-midi', asyncHandler(async (req, res) => {
  const { model, renderId } = validateRequest(trackTranscribeMidiSchema, req.body ?? {});
  const { startTrackMidiTranscription } = await trackMidi();
  res.status(202).json(await startTrackMidiTranscription(req.params.id, { model, renderId }));
}));

router.get('/transcribe-midi/:jobId/events', asyncHandler(async (req, res) => {
  const { attachMidiTranscriptionSseClient } = await transcription();
  if (!attachMidiTranscriptionSseClient(req.params.jobId, res)) {
    throw new ServerError('Transcription job not found or expired', { status: 404, code: 'NOT_FOUND' });
  }
}));

router.post('/transcribe-midi/:jobId/cancel', asyncHandler(async (req, res) => {
  const { cancelMidiTranscription } = await transcription();
  res.json(assertCancelResult(cancelMidiTranscription(req.params.jobId), { notFoundMessage: 'MIDI transcription job not found' }));
}));

router.get('/:id/midi', asyncHandler(async (req, res) => {
  const { renderId } = validateRequest(trackRenderQuerySchema, req.query);
  const { getTrackMidi } = await trackMidi();
  res.json(await getTrackMidi(req.params.id, renderId));
}));

export default router;
