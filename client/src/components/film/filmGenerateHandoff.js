// The Generate handoff from a Film shot: Image Gen / Video Gen open at the film's frame size, and Video Gen also learns how long the shot runs.

import { frameSize } from '../../../../server/lib/film/filmFrame.js';

/** The `/media/<kind>` URL for a shot's Generate action. Image Gen reads width/height; Video Gen reads w/h plus the shot's length. */
export function filmGenerateHandoff(kind, frame, shot) {
  const { width, height } = frameSize(frame);
  const params = new URLSearchParams();
  if (kind === 'image') {
    params.set('width', String(width));
    params.set('height', String(height));
  } else {
    params.set('w', String(width));
    params.set('h', String(height));
    const sec = Number(shot?.endSec) - Number(shot?.startSec);
    if (Number.isFinite(sec) && sec > 0) {
      params.set('shotSec', String(Math.round(sec * 100) / 100));
      if (shot?.sceneId) params.set('shot', shot.sceneId);
    }
  }
  return `/media/${kind}?${params}`;
}
