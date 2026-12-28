/** The one refusal for a host without FFmpeg: its text, its typed error and the guard that raises it. The client matches the text. */

import { ServerError } from '../http/serverError.js';

export const FFMPEG_MISSING_MESSAGE = 'ffmpeg is not installed. Install it in Settings → Software, then try again.';

export const ffmpegMissingError = () => new ServerError(FFMPEG_MISSING_MESSAGE, { status: 503, code: 'FFMPEG_MISSING' });

/** Return the discovered binary path, or refuse when discovery found none. */
export function requireFfmpeg(binary) {
  if (!binary) throw ffmpegMissingError();
  return binary;
}

/** Normalize an ffmpeg discovery or encoder-probe error into a 503 ServerError. */
export const ffmpegPrerequisiteError = (err) => {
  if (err instanceof ServerError) return err;
  return new ServerError(err?.message || FFMPEG_MISSING_MESSAGE, {
    status: err?.status || 503,
    code: err?.code || 'FFMPEG_MISSING',
  });
};

/** Convert a failed transform result into a typed ServerError, preserving 503 prerequisite codes. */
export const ffmpegTransformError = (prefix, result) => {
  if (result?.status === 503) {
    return new ServerError(result.reason || FFMPEG_MISSING_MESSAGE, {
      status: 503,
      code: result.code || 'FFMPEG_MISSING',
    });
  }
  return new ServerError(`${prefix}: ${result?.reason || 'unknown error'}`, {
    status: 500,
    code: 'FFMPEG_FAILED',
  });
};
