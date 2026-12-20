// Picks the clean current Blender shot frame at a song time for the publishing kit, falling back to the master.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { blenderShotFrameRange } from '../../lib/musicVideo/musicVideoBlender.js';
import { readBlenderFilm } from './blender/film.js';
import { blenderFramesDir } from './blender/renderIndex.js';
import { blenderFrameName } from '../film/renderIndex.js';
import { blenderLeadSec } from '../film/manifest.js';

/** Deliberately use the current clean shot before final-video cards/overlays and encode loss.
 * Fall back to the master when the current lossless song frame was cleared. */
export async function publishKitBlenderFrame(project, atSec) {
  const { settings, shots, renders } = await readBlenderFilm(project);
  const frame = Math.floor(atSec * settings.fps) - Math.round(blenderLeadSec(shots) * settings.fps);
  const shot = shots.find(shot => {
    const range = blenderShotFrameRange(shot, settings.fps);
    return frame >= range.startFrame && frame < range.endFrame;
  });
  const render = renders[shot?.id]?.final;
  if (!shot || !render?.complete || render.stale) return null;
  const path = join(blenderFramesDir(project.id, shot.id, 'final'), blenderFrameName(frame, 'final'));
  return existsSync(path) ? path : null;
}
