/**
 * Track audio → MIDI transcription (MuScriptor) endpoints, plus loading a track's transcribed `.mid` bytes.
 */

import { queryString, request } from './apiCore.js';
import { trackAudioUrl } from './apiTracks.js';

const enc = encodeURIComponent;

// Kickoff resolves { jobId, model } (503 MIDI_RUNTIME_MISSING without the runtime);
// the SSE `complete` frame carries the saved `midiTranscription`.
export const transcribeTrackMidi = (id, { model, renderId } = {}, options = {}) => request(`/tracks/${enc(id)}/transcribe-midi`, {
  method: 'POST', body: JSON.stringify({ ...(model && { model }), ...(renderId && { renderId }) }), ...options,
});
export const trackMidiEventsUrl = (jobId) => `/api/tracks/transcribe-midi/${enc(jobId)}/events`;
export const cancelTrackMidiTranscription = (jobId, options = {}) =>
  request(`/tracks/transcribe-midi/${enc(jobId)}/cancel`, { method: 'POST', ...options });
// { midiTranscription: { filename, model, beatGrid, bpm, createdAt } | null, jobId | null }
export const getTrackMidi = (id, renderId, options = {}) => request(`/tracks/${enc(id)}/midi${queryString({ renderId })}`, options);

/** The transcribed `.mid` bytes of a saved transcription, as an ArrayBuffer. */
export async function fetchTrackMidiBytes(midiTranscription) {
  const res = await fetch(trackAudioUrl(midiTranscription.filename));
  if (!res.ok) throw new Error(`Could not load the MIDI file (${res.status})`);
  return res.arrayBuffer();
}
