/** Build a Synth arrangement brief from the active library audio or a selected saved take. */
import { ServerError } from '../../lib/errorHandler.js';
import { analyzeTrack } from '../trackAudioIntel/index.js';
import { arrangementBrief } from '../trackAudioIntel/referenceBrief.js';

export async function analyzeSynthReferenceTrack(trackId, renderId) {
  const intel = await analyzeTrack(trackId, { renderId });
  if (!intel.audible) {
    throw new ServerError('No usable audio to analyze. Check that the track plays, then try another reference.', { status: 422, code: 'SYNTH_REFERENCE_NO_AUDIO' });
  }
  return { summary: arrangementBrief(intel.audioAnalysis, intel.pitchClues), audioFilename: intel.audioFilename };
}
