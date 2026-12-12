/**
 * Music Video — an editor-timeline audio layer's trim on its file (`inSec`, `outSec`) and how long the trimmed layer plays.
 *
 * Shared by the server's layer store and mix (services/musicVideo/audioLayers.js)
 * and the editor timeline and live preview, so a trim drags, previews and
 * renders the same. `inSec`/`outSec` are seconds of the layer's file; an
 * absent `outSec` is the file's end. A trim only cuts what is heard: the whole
 * file stays, so a trimmed edge can be dragged back out to the file's edge.
 */

import { round3 } from '../primitives/roundNumber.js';

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

// The shortest span a trim may leave, so a layer cannot be trimmed to nothing.
export const AUDIO_LAYER_MIN_SPAN_SEC = 0.1;

/**
 * A layer's trim on its file, `{ inSec, outSec }` with outSec null for the
 * file's end: in before out by at least AUDIO_LAYER_MIN_SPAN_SEC, both inside
 * the file when its length is known. An unusable trim falls back to the whole file.
 */
export function audioLayerTrim(raw, fileSec = raw?.durationSec) {
  const length = finite(fileSec) && fileSec > 0 ? fileSec : null;
  const top = length != null ? length - AUDIO_LAYER_MIN_SPAN_SEC : Infinity;
  const inSec = finite(raw?.inSec) && raw.inSec > 0 ? round3(Math.min(raw.inSec, Math.max(0, top))) : 0;
  let outSec = finite(raw?.outSec) && raw.outSec > 0 ? round3(raw.outSec) : null;
  if (outSec != null && length != null && outSec >= length) outSec = null;
  if (outSec != null && outSec < inSec + AUDIO_LAYER_MIN_SPAN_SEC) outSec = round3(inSec + AUDIO_LAYER_MIN_SPAN_SEC);
  if (outSec != null && length != null && outSec > length) outSec = null;
  return { inSec, outSec };
}

/** How long a layer plays, in seconds of its file (null when its length is unknown and it is not trimmed). */
export function audioLayerSpanSec(layer, fileSec = layer?.durationSec) {
  const { inSec, outSec } = audioLayerTrim(layer, fileSec);
  const end = outSec ?? (finite(fileSec) && fileSec > 0 ? fileSec : null);
  return end == null ? null : round3(end - inSec);
}
