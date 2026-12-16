/** Render a DAW Synth lane for browser playback with the same renderer the bounce uses. */
import { ServerError } from '../../lib/errorHandler.js';
import { renderLocalSongSynth } from '../../lib/songSynth/songSynthLocalRenderer.js';

const BUSY = /already rendering/i;

export async function renderDawSynthPreview(source, { signal } = {}) {
  return renderLocalSongSynth(source, { signal }).catch((error) => {
    if (signal?.aborted) throw error;
    // The renderer reports compile, limit and busy failures as plain errors; give them request statuses.
    throw new ServerError(error.message, BUSY.test(error.message)
      ? { status: 409, code: 'DAW_SYNTH_BUSY' }
      : { status: 422, code: 'DAW_SYNTH_RENDER_FAILED' });
  });
}
