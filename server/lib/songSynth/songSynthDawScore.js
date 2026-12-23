/** Check a DAW lane's compiled Synth score, from the browser or the server's own compiler, before a bounce renders it. */
import { DAW_MAX_SECONDS } from '../daw/dawLimits.js';
import { validateStudioScore } from './songSynthStudio.js';

/**
 * The browser's own validation of a compile result (`validateSynthScore` on
 * the page runs `validateStudioScore` with the lane source, whose last line
 * holds the studio edits), then the two things only a server render needs: a
 * length within the session limit and samples the server can load. Returns
 * `{ ok: true, score }` or `{ ok: false, error }`.
 */
export function checkDawSynthScore(raw, source) {
  const checked = validateStudioScore(raw, source);
  if (!checked.ok) return checked;
  if (checked.score.seconds > DAW_MAX_SECONDS) {
    return { ok: false, error: `The song lasts ${Math.round(checked.score.seconds)} seconds. A Synth lane can last at most the session limit of ${DAW_MAX_SECONDS / 3600} hours.` };
  }
  const layers = checked.score.tracks.flatMap((track) => track.layers);
  if (layers.some((layer) => layer.sample && layer.sample.origin !== 'library')) {
    return { ok: false, error: 'It plays a sample stored only in this browser. A bounce can render Music library samples only.' };
  }
  return checked;
}
