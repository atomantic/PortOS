/** Imported Music Video source must not be converted to an executable preview or render until trusted. */
import { ServerError } from '../../lib/errorHandler.js';

export function requireTrustedMusicVideoSource(project) {
  if (project?.importedCodeInert === true) throw new ServerError('Imported Music Video source is inert on this installation. Trust it before previewing or rendering.', {
    status: 409, code: 'MUSIC_VIDEO_IMPORTED_SOURCE_INERT',
  });
}
