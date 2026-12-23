/** The one refusal for a host without FFmpeg: its text, its typed error and the guard that raises it. The client matches the text. */

import { ServerError } from '../http/serverError.js';

export const FFMPEG_MISSING_MESSAGE = 'ffmpeg is not installed. Install it in Settings → Software, then try again.';

export const ffmpegMissingError = () => new ServerError(FFMPEG_MISSING_MESSAGE, { status: 503, code: 'FFMPEG_MISSING' });

/** Return the discovered binary path, or refuse when discovery found none. */
export function requireFfmpeg(binary) {
  if (!binary) throw ffmpegMissingError();
  return binary;
}
