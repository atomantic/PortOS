/** The ffmpeg filter for a stacked photo sequence: overlapping and laid-out stills over a black ground. Music Video stills and Film loops share it. */

import { ServerError } from '../errorHandler.js';
import { photoSequenceArrivals } from '../musicVideo/musicVideoImageEffects.js';

// One overlay per photo arrival is the exact stacking order; past this many in
// one rendered section the graph is refused rather than thinned.
const PHOTO_STACK_RENDER_LIMIT = 240;

/**
 * #14277: every arrival of `sequence` (from `scenePhotoSequence`) visible in the section's `frames` is overlaid in
 * order at the cover size; `after` then acts on the composed picture as it does on one still.
 * A laid-out photo is fitted whole, scaled, faded and turned about its centre; a photo without a layout is
 * cover-cropped like an ordinary still. `inputs` are the ffmpeg inputs of the sequence's photos, `key` keeps the
 * labels apart in one graph, and `offset` is the section's first frame within the shot.
 */
export function photoStackFilter({ sequence, inputs, key, coverW, coverH, fps, frames, offset = 0, after, zoom = '', flip = '', context = {} }) {
  // A preroll (incoming cut effect) starts before the shot; its frames clamp to the
  // shot's first frame, so the first photo shows there as it does in a plain sequence.
  const arrivals = photoSequenceArrivals(sequence, Math.max(0, offset), Math.max(1, offset + frames));
  if (arrivals.length > PHOTO_STACK_RENDER_LIMIT) {
    throw new ServerError(`This photo sequence overlaps ${arrivals.length} photo arrivals in one shot; the render supports ${PHOTO_STACK_RENDER_LIMIT}. Shorten the overlap, lengthen the interval or split the shot.`, {
      status: 422, code: 'PHOTO_STACK_TOO_DEEP', context: { ...context, arrivals: arrivals.length, limit: PHOTO_STACK_RENDER_LIMIT },
    });
  }
  const frame = `max(0,t*${fps}+${offset}+0.000001)`;
  const copies = new Map();
  for (const arrival of arrivals) copies.set(arrival.index, (copies.get(arrival.index) || 0) + 1);
  const parts = [...copies].map(([index, count]) => {
    const layout = sequence.layouts[index];
    const labels = Array.from({ length: count }, (_, n) => `[stk${key}p${index}_${n}]`).join('');
    if (!layout) return `[${inputs[index]}:v]${flip}fps=${fps},${zoom}scale=${coverW}:${coverH}:force_original_aspect_ratio=increase,crop=${coverW}:${coverH},setsar=1,split=${count}${labels}`;
    const angle = Number((layout.rotation * Math.PI / 180).toFixed(6));
    return `[${inputs[index]}:v]${flip}fps=${fps},${zoom}scale=${Math.max(2, Math.round(coverW * layout.scale))}:${Math.max(2, Math.round(coverH * layout.scale))}:force_original_aspect_ratio=decrease,setsar=1,format=rgba`
      + (layout.opacity < 1 ? `,colorchannelmixer=aa=${layout.opacity}` : '')
      + (angle ? `,rotate=${angle}:c=none:ow=rotw(${angle}):oh=roth(${angle})` : '')
      + `,split=${count}${labels}`;
  });
  parts.push(`color=c=black:s=${coverW}x${coverH}:r=${fps},setsar=1[stk${key}_0]`);
  const used = new Map();
  arrivals.forEach((arrival, k) => {
    const n = used.get(arrival.index) || 0;
    used.set(arrival.index, n + 1);
    const layout = sequence.layouts[arrival.index];
    const at = layout ? `x='(W-w)/2+${Number((layout.x * coverW).toFixed(3))}':y='(H-h)/2+${Number((layout.y * coverH).toFixed(3))}'` : 'x=0:y=0';
    const end = Number.isFinite(arrival.end) ? `*lt(${frame},${arrival.end})` : '';
    parts.push(`[stk${key}_${k}][stk${key}p${arrival.index}_${n}]overlay=${at}:enable='gte(${frame},${arrival.start})${end}'[stk${key}_${k + 1}]`);
  });
  return `${parts.join(';')};[stk${key}_${arrivals.length}]${after}`;
}
