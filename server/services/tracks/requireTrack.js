/** The track lookup the chiptune and wave-sketch services share: the stored track, or a 404 NOT_FOUND refusal. */
import { ServerError } from '../../lib/errorHandler.js';
import * as tracks from './index.js';

export const requireTrack = async (trackId) => {
  const track = await tracks.getTrack(trackId);
  if (!track) throw new ServerError('Track not found', { status: 404, code: 'NOT_FOUND' });
  return track;
};
